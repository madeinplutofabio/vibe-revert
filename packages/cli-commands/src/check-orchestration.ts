// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// CLI check orchestration -- pure helpers consumed by `viberevert check`
// (Phase D). Per D29 this module owns NONE of:
//   - terminal output (no console/stderr/stdout)
//   - filesystem writes (the CLI command does atomic writes)
//   - git invocation (delegated to @viberevert/git)
// It only orchestrates: translates git's raw diff into the checks
// engine's input shape, composes the persisted ReportFile, computes
// the report-level aggregates, and derives `rollback_available` per
// D72.
//
// Policy resolution (mergeChecksConfig + ResolvedChecksConfig + the
// 4 DEFAULT_* constants) lived here through M G1a Slice 3.5 and was
// promoted to @viberevert/core/src/policy-resolve.ts in Slice 3.5a
// so the MCP server's get_policy tool can call the resolver as a
// direct-core dependency (without importing from cli-commands).
// `viberevert check` now imports `mergeChecksConfig` from
// @viberevert/core.
//
// Locked design rules:
//
//   - **buildReportFile validates before returning.** Calls
//     `ReportFileSchema.parse(file)` so noise-budget violations, the
//     identity-consistency refine (report.session_id === report_id),
//     and the since_kind <-> kind / staged_only <-> kind refines all
//     surface as a single typed failure at the orchestrator boundary.
//
//   - **buildReportFile drift-guards task input.** `sinceMeta.task`
//     and `ctx.task` are both honored (caller may set either), but if
//     BOTH are set and they DISAGREE, the function throws. Avoids
//     silent drift between the session/ad-hoc task carried in
//     sinceMeta and the CheckContext task the engine consumed.
//
//   - **Env-aware time + SHA resolvers.** `buildReportFile` accepts an
//     optional `env` parameter that flows into `resolveNowForCliTimestamp`
//     and `resolveSinceResolvedShaForReport` from C.1, so the golden-
//     fixture harness (Step 10) can pin all wall-clock + audit values
//     to deterministic sentinels via env-var overrides.
//
//   - **Picomatch options identical to git/checks.** `applyDiffPathExcludes`
//     uses the SAME `{ dot: true, nocase: false, posixSlashes: true,
//     nonegate: true }` options as `@viberevert/git`'s candidate-filter
//     in `getDiffSinceCheckpoint` and `@viberevert/checks`'s
//     path-classifier matcher. Single source of truth for glob
//     semantics across the codebase.

import { join } from "node:path";
import type {
  ChangedFileInput,
  CheckContext,
  LineChunk,
  RunChecksResult,
} from "@viberevert/checks";
import {
  BUILTIN_CHECKS,
  detectorIdForRule,
  isClusterRuleId,
  ruleVersion,
  type SummaryDerivation,
} from "@viberevert/checks";
import {
  CheckpointNotFoundError,
  loadCheckpoint,
  type RawDiff,
  type RawDiffEntry,
  type RawDiffHunk,
} from "@viberevert/git";
import type { IntegrityEvent } from "@viberevert/session-format";
import {
  type AuthorityEvaluationBinding,
  type ChangedFile,
  type CheckResult,
  compareLevel,
  REPORT_FILE_SCHEMA_VERSION,
  type ReportFile,
  type ReportFileKind,
  ReportFileSchema,
  type RiskLevel,
  type RuleProvenance,
  SCHEMA_VERSION,
  type SessionContributionFile,
  type SessionReport,
  type SinceKind,
  type TaskProvenance,
} from "@viberevert/session-format";
import picomatch from "picomatch";

import { resolveSinceResolvedShaForReport } from "./runtime-env.js";

// =============================================================================
// Picomatch options (LOCKED -- identical across git/checks/cli)
// =============================================================================
//
// Exported so selection-resolver.ts shares this exact object rather than
// declaring a fourth copy. A selector deciding which change groups get
// restored and applyDiffPathExcludes deciding which paths get checked must not
// silently disagree about what a glob means.
export const PICOMATCH_OPTIONS = {
  dot: true,
  nocase: false,
  posixSlashes: true,
  nonegate: true,
} as const;

// =============================================================================
// parseRawDiffToInputs
// =============================================================================

/**
 * Translate git's `RawDiff` (with `{kind, text}` line records) into the
 * checks engine's `ChangedFileInput[]` shape (with `{line, text}`
 * records split into `addedLines` + `removedLines`).
 *
 * Line-number tracking per D28's locked contract:
 *   - addedLines: only `+` lines, numbered in the NEW file
 *     (counter starts at hunk.newStart, increments on `+` and ` `).
 *   - removedLines: only `-` lines, numbered in the OLD file
 *     (counter starts at hunk.oldStart, increments on `-` and ` `).
 *   - context lines do NOT enter either array.
 *
 * Binary entries (isBinary=true) produce empty addedLines/removedLines --
 * content scanning is suppressed for binaries per D28's contract.
 */
export function parseRawDiffToInputs(raw: RawDiff): readonly ChangedFileInput[] {
  return raw.entries.map(entryToInput);
}

function entryToInput(entry: RawDiffEntry): ChangedFileInput {
  const addedLines: LineChunk[] = [];
  const removedLines: LineChunk[] = [];
  if (!entry.isBinary) {
    for (const hunk of entry.hunks) {
      let newLine = hunk.newStart;
      let oldLine = hunk.oldStart;
      for (const l of hunk.lines) {
        if (l.kind === "add") {
          addedLines.push({ line: newLine, text: l.text });
          newLine += 1;
        } else if (l.kind === "remove") {
          removedLines.push({ line: oldLine, text: l.text });
          oldLine += 1;
        } else {
          // context -- advance both counters but emit neither.
          newLine += 1;
          oldLine += 1;
        }
      }
    }
  }
  return {
    path: entry.path,
    ...(entry.previous_path !== undefined ? { previous_path: entry.previous_path } : {}),
    status: entry.status,
    addedLines,
    removedLines,
    isBinary: entry.isBinary,
  };
}

// =============================================================================
// applyDiffPathExcludes (D3 symmetry at check time per D56)
// =============================================================================

/**
 * Filter `raw.entries` whose `path` matches any of `excludePatterns`.
 * Used by the CLI to enforce D3 symmetry on git-ref-mode diffs (the
 * `getDiffSinceCheckpoint` path filters internally before mirror
 * construction; this is the explicit filter for `getDiffSinceRef`-mode
 * AND a defense-in-depth pass for checkpoint mode).
 *
 * Uses the LOCKED picomatch options -- identical to the matchers in
 * `@viberevert/git`'s candidate-filter and `@viberevert/checks`'s
 * path-classifier -- so glob semantics agree across the codebase.
 * Empty `excludePatterns` is a no-op (returns the same RawDiff
 * reference; no allocation).
 */
export function applyDiffPathExcludes(raw: RawDiff, excludePatterns: readonly string[]): RawDiff {
  if (excludePatterns.length === 0) return raw;
  const matchers = excludePatterns.map((p) => picomatch(p, PICOMATCH_OPTIONS));
  const filtered = raw.entries.filter((e) => {
    for (const m of matchers) {
      if (m(e.path)) return false;
    }
    return true;
  });
  return { entries: filtered };
}

/**
 * Project a verified `SessionContributionFile` into the in-memory `RawDiff`
 * the checks pipeline already consumes (M 0.8.0 step 8 B3).
 *
 * This is what makes an ENDED session's check read its frozen contribution
 * instead of diffing the checkpoint against a live tree that has moved on
 * since the session ended.
 *
 * Pure and total. Reads no objects: `content_delta` carries hunks INLINE, and
 * a PathState's `content_ref` blobs matter for restoring state, not for
 * describing a change. Nothing here touches the object store.
 *
 * Three correspondences make this cast-free:
 *
 *   1. `operation` and `ChangedFileStatus` are the same five-member vocabulary
 *      ("added" | "modified" | "deleted" | "renamed" | "type_changed"), which
 *      the contribution schema states is deliberate rather than parallel. They
 *      infer to the same union, so `status: entry.operation` needs no cast --
 *      and if either enum ever gains a member alone, this line becomes a type
 *      error rather than silently narrowing.
 *
 *   2. `content_delta`'s three arms map exactly, per the schema's own table:
 *        text   -> isBinary false, the hunks
 *        binary -> isBinary true,  no hunks
 *        none   -> isBinary false, no hunks
 *      `none` is a change with no TEXTUAL delta (a mode-only change, say), not
 *      an absent change. `text` requires at least one hunk precisely so that
 *      `none` and "text with zero hunks" cannot both encode one fact in a
 *      digest-bearing artifact.
 *
 *   3. Hunks need an explicit field conversion, NOT structural reuse:
 *      persisted hunks are snake_case (`old_start`) like every other persisted
 *      field, while git's in-memory `RawDiffHunk` is camelCase (`oldStart`).
 *      The contribution schema documents this boundary and expects producers
 *      to convert at it; this is the read-side counterpart. Line elements need
 *      no conversion: `DiffLine` and `LineChunk` are both
 *      `{ kind: "add" | "remove" | "context"; text: string }`.
 *
 * ORDER IS PRESERVED, never recomputed. Contribution entries are sorted by
 * path ascending and duplicate-free by schema refine, and `RawDiff` entries
 * carry the same invariant, so a plain `map` already satisfies it. Re-sorting
 * would be churn against report ordering for no gain.
 */
export function contributionToRawDiff(contribution: SessionContributionFile): RawDiff {
  return {
    entries: contribution.entries.map((entry): RawDiffEntry => {
      const delta = entry.content_delta;
      const hunks: readonly RawDiffHunk[] =
        delta.kind === "text"
          ? delta.hunks.map((h) => ({
              oldStart: h.old_start,
              oldLines: h.old_lines,
              newStart: h.new_start,
              newLines: h.new_lines,
              lines: h.lines,
            }))
          : [];
      return {
        path: entry.path,
        // Conditional spread: `previous_path` is optional on RawDiffEntry and
        // exactOptionalPropertyTypes makes an explicit `undefined` a different
        // thing from absence.
        ...(entry.previous_path !== undefined ? { previous_path: entry.previous_path } : {}),
        status: entry.operation,
        isBinary: delta.kind === "binary",
        hunks,
      };
    }),
  };
}

// =============================================================================
// Risk-level + summary aggregates
// =============================================================================

/**
 * Build the wrapper's rule provenance from the findings it will carry.
 *
 * Derived rather than declared, so the two can never disagree. One entry per
 * UNIQUE rule id, sorted, which is exactly what the schema's coverage refine
 * requires: several findings citing one rule share a single entry, because the
 * provenance describes the rule rather than the occurrence.
 *
 * The detector is resolved against the live registry, so a rule id whose
 * detector is not registered throws rather than being attributed to a guess.
 * That cannot happen with the registry invariant in place, and throwing is the
 * right answer if it ever does.
 *
 * M 0.9.0 step 13 correction. A clustered report cites SYNTHETIC rule ids that
 * belong to no detector, so the flat shape was not merely incomplete, it
 * CRASHED: `cluster.low-tail` is mandatory above 20 low findings, and
 * `detectorIdForRule` threw on it. Two things were therefore wrong to do:
 * registering a fake detector, which would have put a detector in the registry
 * that detects nothing, and emitting one row per source, which would have
 * broken the schema's one-row-per-rule-id coverage rule.
 *
 * So an entry is a DISCRIMINATED UNION. A detector rule keeps the old three
 * fields. A derived summary carries its derivation version, its member count
 * and its sources, each source attributed to a real detector and rule version.
 * A reader can tell the two apart without pattern-matching id strings, which
 * matters because the synthetic namespace is an implementation detail of
 * clustering and the provenance is a published artifact shape.
 */
function deriveRuleProvenance(
  results: readonly CheckResult[],
  derivations: readonly SummaryDerivation[],
): RuleProvenance {
  const detectorIds = BUILTIN_CHECKS.map((c) => c.id);
  const citedIds = [...new Set(results.map((r) => r.id))].sort();
  const citedSet = new Set(citedIds);
  const byId = new Map(derivations.map((d) => [d.summary_rule_id, d]));

  // --- the five coverage rules, enforced before any row is built -----------
  if (byId.size !== derivations.length) {
    throw new Error("clustering returned two derivations for one summary rule id");
  }
  for (const d of derivations) {
    // Every derivation names an existing cluster result.
    if (!citedSet.has(d.summary_rule_id)) {
      throw new Error(
        `derivation names ${JSON.stringify(d.summary_rule_id)}, which no report finding cites`,
      );
    }
    // Non-cluster results cannot have derivations.
    if (!isClusterRuleId(d.summary_rule_id)) {
      throw new Error(
        `derivation names ${JSON.stringify(d.summary_rule_id)}, which is not in the reserved synthetic namespace`,
      );
    }
  }
  for (const id of citedIds) {
    // Every cluster result has exactly one derivation.
    if (isClusterRuleId(id) && !byId.has(id)) {
      throw new Error(`report cites summary ${JSON.stringify(id)} with no derivation`);
    }
  }

  return citedIds.map((ruleId) => {
    const derivation = byId.get(ruleId);
    if (derivation === undefined) {
      // A detector's own rule. `detectorIdForRule` throws when a rule maps to
      // no registered detector, and that is correct here: the synthetic
      // namespace was already excluded above, so an unmappable id is a real
      // registry gap rather than a cluster summary.
      return {
        kind: "detector_rule" as const,
        rule_id: ruleId,
        detector_id: detectorIdForRule(ruleId, detectorIds),
        rule_version: ruleVersion(ruleId),
      };
    }
    // A derived summary. Every NESTED source maps through the same
    // `detectorIdForRule` a detector rule would, so a source that is itself
    // synthetic or unmappable throws instead of being recorded.
    const sources = derivation.sources.map((src) => {
      if (isClusterRuleId(src.rule_id)) {
        throw new Error(
          `derivation for ${JSON.stringify(ruleId)} names a synthetic source ${JSON.stringify(src.rule_id)}: summaries are never nested`,
        );
      }
      return {
        rule_id: src.rule_id,
        detector_id: detectorIdForRule(src.rule_id, detectorIds),
        rule_version: ruleVersion(src.rule_id),
        finding_count: src.finding_count,
      };
    });
    return {
      kind: "derived_summary" as const,
      rule_id: ruleId,
      derivation_version: derivation.derivation_version,
      member_count: derivation.member_count,
      sources,
    };
  });
}

/**
 * `SessionReport.risk_level` per D52: `max(...results.level, "low")`
 * using `compareLevel`. Empty results -> `"low"`.
 */
export function computeRiskLevel(results: readonly CheckResult[]): RiskLevel {
  let max: RiskLevel = "low";
  for (const r of results) {
    if (compareLevel(r.level, max) > 0) {
      max = r.level;
    }
  }
  return max;
}

/**
 * `SessionReport.summary` per D53: a deterministic one-line breakdown
 * by category (sorted ASC). Empty results -> `undefined` (the schema
 * marks the field optional; omit rather than emit an empty string).
 *
 * Format: `"<N> findings: <cat> (<n>), <cat> (<n>), ..."`.
 */
export function computeSummary(results: readonly CheckResult[]): string | undefined {
  if (results.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const r of results) {
    counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const breakdown = sorted.map(([c, n]) => `${c} (${n})`).join(", ");
  return `${results.length} findings: ${breakdown}`;
}

// =============================================================================
// computeRollbackAvailable (M D -- D72)
// =============================================================================

// TODO(M D follow-up): SESSION_ID_RE is duplicated here from
// @viberevert/git/src/git-cli.ts's `loadEndOfSessionChangedPaths`
// (same shape, same purpose: fail-closed validation of session ids
// used as path segments before any filesystem I/O). The long-term
// home for this regex is @viberevert/session-format (exported,
// consumed by every helper that reads session-owned paths). See the
// matching TODO in git-cli.ts for the full deduplication list
// (`.viberevert/sessions`, `after-status.{txt,z}`, sess_<ULID>
// shape). Until that lift happens, keep the two copies BYTE-
// IDENTICAL -- a drift between readers would surface as
// inconsistent "valid session id" decisions across the codebase.
const SESSION_ID_RE = /^sess_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Compute the `rollback_available` boolean for a report's `sinceMeta`,
 * per D72's strict rule:
 *
 *   - `kind === "ad_hoc"` -> false (M D's rollback engine is
 *     session-only per D59; ad-hoc reports -- including
 *     checkpoint-name, checkpoint-id, and git-ref bases -- are not
 *     rollback-targetable in M D regardless of artifact presence).
 *   - `kind === "session_bound"` -> fail-closed validate that
 *     `sinceMeta.reportId` matches `SESSION_ID_RE` (throws plain
 *     Error otherwise), then probe the SESSION-OWNED INNER
 *     checkpoint dir at `.viberevert/sessions/<sess>/checkpoint/`
 *     and return `true` iff `loadCheckpoint` succeeds.
 *     `CheckpointNotFoundError` -> false; ANY other error
 *     propagates (no swallowing of I/O / corruption failures --
 *     those should surface to the CLI, not silently degrade the
 *     report).
 *
 * Three architectural locks:
 *
 *   1. **`sinceMeta.reportId` is used because, for `session_bound`,
 *      it IS the originating session's id** (per the dual-meaning
 *      JSDoc on `BuildReportSinceMeta.reportId`). If that contract
 *      ever changes -- e.g., reportId becomes a fresh id for both
 *      kinds -- this helper MUST be updated to source the session
 *      id elsewhere. The coupling is intentional and grep-
 *      discoverable via this comment.
 *
 *   2. **`reportId` must validate against `SESSION_ID_RE` before
 *      any path interpolation.** Without this fail-closed check,
 *      a malformed reportId from a buggy upstream caller (e.g.,
 *      a future code path that skips
 *      `check-since-resolution.ts`'s validation, or a corrupted
 *      `active-session.json` smuggling a bad id) could make this
 *      helper read outside the intended session checkpoint dir
 *      via traversal-like segments. Same defense pattern as
 *      `loadEndOfSessionChangedPaths` in @viberevert/git -- see
 *      that helper's R1 hardening for the matching rationale.
 *
 *   3. **Probes the same checkpoint directory rollback will restore
 *      from**, NOT the globally-named checkpoint id (`cp_<ULID>`
 *      under `.viberevert/checkpoints/`). Rollback restores from the
 *      session's INNER checkpoint per M B's locked storage layout;
 *      using the global store here could return `true` for a
 *      report whose actual rollback target is missing/corrupt.
 *      A future "let me reuse this for non-session contexts"
 *      refactor must confront this comment first.
 *
 * Called by the CLI's `check.ts` orchestrator when constructing
 * `BuildReportSinceMeta`; the boolean result is threaded through
 * `sinceMeta.rollbackAvailable` so `buildReportFile` stays pure/sync.
 */
export async function computeRollbackAvailable(
  sinceMeta: BuildReportSinceMeta,
  repoRoot: string,
): Promise<boolean> {
  if (sinceMeta.kind !== "session_bound") return false;

  if (!SESSION_ID_RE.test(sinceMeta.reportId)) {
    throw new Error(
      `Cannot compute rollback availability: session_bound reportId is not a valid session id: ${JSON.stringify(
        sinceMeta.reportId,
      )}`,
    );
  }

  const checkpointDir = join(repoRoot, ".viberevert", "sessions", sinceMeta.reportId, "checkpoint");

  try {
    await loadCheckpoint(checkpointDir);
    return true;
  } catch (err) {
    if (err instanceof CheckpointNotFoundError) return false;
    throw err;
  }
}

// =============================================================================
// buildReportFile
// =============================================================================

export interface BuildReportSinceMeta {
  /** session_bound (--since sess_X or active session) | ad_hoc (everything else). */
  readonly kind: ReportFileKind;
  /** D56 since-kind discriminator. */
  readonly sinceKind: SinceKind;
  /** Verbatim user-input form, post-resolution. */
  readonly sinceRef: string;
  /** REAL sha (from git rev-parse or manifest.git.head_sha); resolver applies env override. */
  readonly sinceResolvedSha: string;
  /**
   * For session_bound: the originating session's id (sess_<ULID>).
   * For ad_hoc: a freshly-generated rpt_<ULID>.
   * Per D31's identity-consistency refine, this value is used for BOTH
   * `wrapper.report_id` AND `wrapper.report.session_id`.
   */
  readonly reportId: string;
  /** Only for session_bound: the originating session's checkpoint_id. */
  readonly checkpointId?: string;
  /**
   * Whether rollback can actually run on this report's underlying
   * artifact, per D72. Derived UPSTREAM in the CLI orchestrator via
   * `computeRollbackAvailable` (see helper below) and threaded
   * through verbatim so `buildReportFile` stays pure/sync -- no I/O
   * inside report composition. The strict rule (locked):
   *   - `kind === "ad_hoc"` -> false (M D doesn't roll back ad-hoc).
   *   - `kind === "session_bound"` AND the session's INNER
   *     checkpoint manifest loads -> true.
   *   - `kind === "session_bound"` AND the inner checkpoint is
   *     missing -> false. Non-CheckpointNotFoundError load failures
   *     (corruption, I/O, malformed reportId rejecting the path
   *     guard) propagate from `computeRollbackAvailable` rather than
   *     silently degrading the report to false.
   */
  readonly rollbackAvailable: boolean;
  /**
   * report.started_at: for session_bound, mirrors session.json's
   * started_at; for ad_hoc with checkpoint base, the manifest's
   * captured_at; for ad_hoc with git-ref base, the commit's `%cI`
   * timestamp (from git.getCommitTimestamp).
   */
  readonly startedAt: string;
  /**
   * Present-iff-true per D31's `z.literal(true).optional()`. Implies
   * `kind === "ad_hoc"` (the schema refine enforces this).
   */
  readonly stagedOnly?: true;
  /**
   * Optional task string. Per D28's task-precedence rule, the CLI
   * caller may resolve task either upstream (and pass via CheckContext)
   * or carry it on sinceMeta. buildReportFile honors EITHER but throws
   * if both are set and disagree.
   */
  readonly task?: string;
  /** Optional agent_command (reserved for M G2). */
  readonly agentCommand?: string;
}

/**
 * Where the findings in a report came from.
 *
 * REQUIRED on `BuildReportFileParams`, and discriminated rather than an
 * optional digest, because an optional digest is exactly how
 * `source_contribution_sha256` came to be written nowhere at all in
 * 0.8.0-beta.0 and 0.8.0-beta.1: `ReportFileSchema` declared it,
 * `prepareBoundSelectiveRestore` required it for `--risk` and `--finding`, and
 * no producer ever supplied it. Both selectors therefore refused on every
 * normally generated report.
 *
 * Making the source required and explicit means a future caller cannot omit
 * the binding by forgetting an argument. Omitting it is a type error, and
 * stating `live_diff` is a deliberate claim rather than a default.
 *
 * `buildReportFile` derives the persisted digest itself, only from the
 * `verified_contribution` arm. The `live_diff` arm writes no digest, which is
 * correct and not a degradation: an ad-hoc report, an active session, a legacy
 * session with no evaluation snapshot, and an ended session evaluated through a
 * live checkpoint diff are all legitimately unbound, because their findings did
 * not come from a persisted contribution.
 */
export type ReportEvaluationSource =
  | { readonly kind: "verified_contribution"; readonly sha256: string }
  | { readonly kind: "live_diff" };

export interface BuildReportFileParams {
  readonly ctx: CheckContext;
  readonly raw: RawDiff;
  readonly runResult: RunChecksResult;
  readonly sinceMeta: BuildReportSinceMeta;
  /**
   * Whether these findings came from verified contribution evidence or from a
   * live diff. Required; see `ReportEvaluationSource`.
   */
  readonly evaluationSource: ReportEvaluationSource;
  /**
   * The run's SINGLE resolved timestamp, used as `written_at` and `ended_at`.
   *
   * Required rather than resolved internally (M 0.9.0 step 9). An integrity
   * event carries `evaluated_at` and the wrapper refines it equal to
   * `written_at`, so two clock reads at second precision could straddle a
   * boundary and produce an artifact that fails its own schema in production
   * while passing under a fixed test clock. One read, passed to both producers.
   */
  readonly writtenAt: string;
  /**
   * The integrity events to publish, already built and already schema-shaped
   * (M 0.9.0 step 9).
   *
   * ABSENT means no bound authority or no evaluation. `[]` means authority was
   * evaluated and had no subjects. Neither may stand for a FAILURE: a refusal
   * from the evaluator or the producer aborts the report instead, because
   * encoding it here would overwrite a meaning a reader depends on.
   */
  readonly integrityEvents?: readonly IntegrityEvent[];
  /**
   * The report-level authority binding (M 0.9.0 step 10b).
   *
   * Comes from the SAME producer as the events, and the schema refines the two
   * against each other in both directions, including the biconditional that
   * makes "evaluated with no subjects" representable: binding present with
   * `integrity_events: []`.
   */
  readonly authorityEvaluationBinding?: AuthorityEvaluationBinding;
  /**
   * Where `report.task` came from (M 0.9.0 step 12).
   *
   * REQUIRED, like the field it populates. Deriving it here was rejected: this
   * function sees the already-merged `task` and cannot tell which of its two
   * sources won, which is the whole ambiguity. Only the caller holds both
   * halves, so only the caller can state the provenance.
   *
   * The schema then refines it against `report.task` in both directions, so a
   * caller that derives it wrongly fails at composition rather than writing a
   * report that misattributes its own task.
   */
  readonly taskProvenance: TaskProvenance;
  /** Optional env override for runtime-env resolvers (C.1). */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Compose the full `ReportFile` for the CLI's persist + render step.
 *
 * Key-order is schema-declaration order per D54 so a downstream
 * `JSON.stringify(file, null, 2)` produces byte-stable output for
 * byte-stable inputs (golden-fixture guarantee).
 *
 * Returns the value AFTER `ReportFileSchema.parse(file)` -- catches
 * noise-budget violations (engine bug), the identity-consistency
 * refine (report.session_id === report_id), and the
 * since_kind <-> kind / staged_only <-> kind refines at the orchestrator
 * boundary instead of letting them surface later during persistence.
 *
 * Task handling: `sinceMeta.task` and `ctx.task` are both honored, but
 * if both are set AND disagree, the function throws (drift guard).
 * This catches a CLI bug where the orchestrator wires different task
 * values into the two slots.
 *
 * `rollback_available` is derived per D72 by `computeRollbackAvailable`
 * (the helper above this function) and threaded through via
 * `sinceMeta.rollbackAvailable`. The derivation runs UPSTREAM of
 * `buildReportFile` so this function stays pure/sync -- no I/O inside
 * report composition. Session-bound reports whose inner checkpoint
 * loads -> true; ad-hoc reports OR session-bound reports whose inner
 * checkpoint is missing -> false. Non-CheckpointNotFoundError load
 * failures (corruption, I/O, fail-closed reportId-validation throws)
 * propagate from `computeRollbackAvailable` rather than being
 * downgraded to `false`.
 */
export function buildReportFile(params: BuildReportFileParams): ReportFile {
  const { ctx, raw, runResult, sinceMeta, evaluationSource, env, writtenAt } = params;

  const endedAt = writtenAt;
  const sinceResolvedSha = resolveSinceResolvedShaForReport(sinceMeta.sinceResolvedSha, env);

  // Task drift guard -- see method doc. Resolved task is non-undefined
  // iff at least one source provided it.
  if (sinceMeta.task !== undefined && ctx.task !== undefined && sinceMeta.task !== ctx.task) {
    throw new Error("buildReportFile: sinceMeta.task and ctx.task disagree");
  }
  const task = sinceMeta.task ?? ctx.task;

  // changed_files: zip raw.entries with runResult's per-path maps.
  const changedFiles: ChangedFile[] = raw.entries.map((entry) => {
    const tagsRaw = runResult.riskTagsByPath.get(entry.path) ?? [];
    // ChangedFileSchema requires sortedUniqueStringArray; dedupe + sort
    // defensively (the engine map's value shape isn't a guaranteed contract).
    const tags = [...new Set(tagsRaw)].sort();
    const level = runResult.riskLevelByPath.get(entry.path) ?? "low";
    return {
      path: entry.path,
      ...(entry.previous_path !== undefined ? { previous_path: entry.previous_path } : {}),
      status: entry.status,
      risk_tags: tags,
      risk_level: level,
    };
  });

  const reportFindings = runResult.report_results.findings;
  const riskLevel = computeRiskLevel(reportFindings);
  const summary = computeSummary(reportFindings);

  // SessionReport in schema-declaration order (D54).
  const report: SessionReport = {
    schema_version: SCHEMA_VERSION,
    session_id: sinceMeta.reportId,
    started_at: sinceMeta.startedAt,
    ended_at: endedAt,
    ...(sinceMeta.agentCommand !== undefined ? { agent_command: sinceMeta.agentCommand } : {}),
    detected_frameworks: [...new Set(ctx.detectedFrameworks)].sort(),
    ...(task !== undefined ? { task } : {}),
    ...(sinceMeta.checkpointId !== undefined ? { checkpoint_id: sinceMeta.checkpointId } : {}),
    risk_level: riskLevel,
    changed_files: changedFiles,
    results: [...reportFindings],
    rollback_available: sinceMeta.rollbackAvailable,
    ...(summary !== undefined ? { summary } : {}),
  };

  // ReportFile in schema-declaration order (D54).
  const file: ReportFile = {
    schema_version: REPORT_FILE_SCHEMA_VERSION,
    kind: sinceMeta.kind,
    report_id: sinceMeta.reportId,
    since_kind: sinceMeta.sinceKind,
    since_ref: sinceMeta.sinceRef,
    since_resolved_sha: sinceResolvedSha,
    // Derived here from the required evaluation source, never taken as a
    // caller-supplied optional. The schema's `kind === "session_bound"` refine
    // is a backstop, not the guard: the guard is that findings computed from a
    // live diff cannot reach the `verified_contribution` arm.
    ...(evaluationSource.kind === "verified_contribution"
      ? { source_contribution_sha256: evaluationSource.sha256 }
      : {}),
    ...(sinceMeta.stagedOnly === true ? { staged_only: true as const } : {}),
    written_at: writtenAt,
    report,
    // M 0.9.0 step 13. Derived from the findings actually present, so the
    // declared provenance cannot omit a rule the report itself cites. The
    // schema enforces that correspondence too; deriving it here means the
    // producer never has to be trusted to keep two lists in step.
    rule_provenance: deriveRuleProvenance(report.results, runResult.derivations),
    // M 0.9.0 step 12. Supplied, never derived here: see the field's doc on
    // `BuildReportFileParams`.
    task_provenance: params.taskProvenance,
    // M 0.9.0 step 9. Passed in rather than derived here: the producer is the
    // single authority over what an event says, and this function must stay
    // free of the authority snapshot entirely.
    ...(params.integrityEvents !== undefined
      ? { integrity_events: [...params.integrityEvents] }
      : {}),
    // M 0.9.0 step 10b. Present iff `integrity_events` is, which the schema
    // enforces: a report that was evaluated must be able to say what it was
    // evaluated against even when it has nothing to report.
    ...(params.authorityEvaluationBinding !== undefined
      ? { authority_evaluation_binding: params.authorityEvaluationBinding }
      : {}),
  };

  // STRICT on purpose. This validates a report we just built, so accepting a
  // legacy version here would let a writer silently emit one. Disk reads use
  // ReportFileAnyVersionSchema instead.
  return ReportFileSchema.parse(file);
}
