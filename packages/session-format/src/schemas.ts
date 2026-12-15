// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// All persisted-artifact object schemas are STRICT (z.strictObject): unknown
// fields are rejected, not silently stripped. This prevents schema drift.
//
// The shared validation atoms and producer-side normalizers live in
// ./atoms.js, and the risk level with its total ordering lives in
// ./risk-level.js (both extracted in M 0.8.0 step 0). See those modules for the
// trimming rules and the severity-comparison contract. The public helpers are
// re-exported from here so the package barrel keeps sourcing them from this
// module.
//
// Naming convention: <Thing>Schema is the runtime zod value; <Thing> is the
// inferred TypeScript type. This avoids value/type same-name ambiguity at the
// public-API barrel and at every call site.

import { z } from "zod";
import {
  CHECKPOINT_ID_REGEX,
  isSortedUniqueStringArray,
  nonBlankString,
  REPORT_ID_REGEX,
  ROLLBACK_ID_REGEX,
  SESSION_ID_REGEX,
  safeStoredRelativePath,
  sortedUniquePathArray,
  sortedUniqueStringArray,
} from "./atoms.js";
import { AuthorityEvaluationBindingSchema, IntegrityEventsSchema } from "./authority-decision.js";
import { AuthoritySnapshotSchema } from "./authority-snapshot.js";
import { EvaluationSnapshotSchema } from "./evaluation-snapshot.js";
import { deriveFindingId, FindingIdSchema } from "./finding-identity.js";
import { RiskLevelSchema } from "./risk-level.js";
import { liftLegacyTaskToIntent, SessionIntentSchema } from "./session-intent.js";
import { SCHEMA_VERSION } from "./version.js";

// Re-exported so `src/index.ts` keeps sourcing the public helpers from this
// module. The atoms and the risk-level ordering moved to sibling modules; the
// package barrel is the stable surface and is deliberately left unchanged by
// those moves.
export {
  isSafeStoredRelativePath,
  isSortedUniqueStringArray,
  normalizePathArray,
  normalizeRelativePath,
  normalizeStringArray,
} from "./atoms.js";
export type { RiskLevel } from "./risk-level.js";
export { compareLevel, RiskLevelSchema, riskLevelAtOrAbove } from "./risk-level.js";

// =============================================================================
// Enum atoms
// =============================================================================

export const ConfidenceSchema = z.enum(["low", "medium", "high"]);
export type Confidence = z.infer<typeof ConfidenceSchema>;

export const ChangedFileStatusSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "type_changed",
]);
export type ChangedFileStatus = z.infer<typeof ChangedFileStatusSchema>;

/**
 * Discriminator for how a SessionReport's diff base was resolved. Carried on
 * the file-level `ReportFile` wrapper (NOT on the inner `SessionReport`) so
 * downstream consumers can disambiguate the meaning of `since_ref` without
 * re-parsing it. Per D56 in the M C plan.
 *
 *   - "git_ref"          → `--since main`, `--since HEAD~1`, `--since <SHA>`,
 *                          `--since <tag>`, or `--since HEAD` under `--staged`.
 *   - "checkpoint_id"    → `--since cp_<ULID>`.
 *   - "checkpoint_name"  → `--since <name>` matched against a manifest.
 *   - "session_id"       → `--since sess_<ULID>`.
 *   - "active_session"   → `--since` omitted with an active session present.
 */
export const SinceKindSchema = z.enum([
  "git_ref",
  "checkpoint_id",
  "checkpoint_name",
  "session_id",
  "active_session",
]);
export type SinceKind = z.infer<typeof SinceKindSchema>;

/**
 * Discriminator for the storage location of a written report. Per D26 in the
 * M C plan: session-bound reports live at
 * `.viberevert/sessions/<sess>/report.json` (file-level atomic);
 * ad-hoc reports live at `.viberevert/reports/<rpt_ULID>/report.json`
 * (dir-level atomic).
 */
export const ReportFileKindSchema = z.enum(["session_bound", "ad_hoc"]);
export type ReportFileKind = z.infer<typeof ReportFileKindSchema>;

// =============================================================================
// Evidence (strict)
//
// Refinement: if `line` is present, `file` must also be present.
// =============================================================================

export const EvidenceSchema = z
  .strictObject({
    detail: nonBlankString,
    file: safeStoredRelativePath.optional(),
    line: z.int().positive().optional(),
    command: nonBlankString.optional(),
  })
  .refine((e) => e.line === undefined || typeof e.file === "string", {
    message: "file is required when line is present",
    path: ["file"],
  });
export type Evidence = z.infer<typeof EvidenceSchema>;

// =============================================================================
// ChangedFile (strict)
//
// Refinements:
//   - status === "renamed" => previous_path required
//   - status !== "renamed" => previous_path must be absent
//   - previous_path (when present) must differ from path
// =============================================================================

export const ChangedFileSchema = z
  .strictObject({
    path: safeStoredRelativePath,
    previous_path: safeStoredRelativePath.optional(),
    status: ChangedFileStatusSchema,
    risk_tags: sortedUniqueStringArray,
    risk_level: RiskLevelSchema,
  })
  .refine((f) => f.status !== "renamed" || typeof f.previous_path === "string", {
    message: "previous_path is required when status is 'renamed'",
    path: ["previous_path"],
  })
  .refine((f) => f.status === "renamed" || f.previous_path === undefined, {
    message: "previous_path must be absent when status is not 'renamed'",
    path: ["previous_path"],
  })
  .refine((f) => f.previous_path === undefined || f.previous_path !== f.path, {
    message: "previous_path must differ from path",
    path: ["previous_path"],
  });
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

// =============================================================================
// CheckResult (strict)
//
// Noise-budget rules:
//   - evidence array must be non-empty
//   - high/critical findings must include a recommendation
//
// M 0.8.0 additions: `finding_id` and `affected_paths`.
//
// `evidence` is PRESENTATION and is deliberately capped by detectors and by
// cluster summarization; `affected_paths` is the MACHINE path set and is
// complete. Selection reads the latter, never the former. The two answer
// different questions and neither replaces the other.
//
// `affected_paths` holds changed-file identities, not arbitrary evidence paths:
// for a rename matched on its old alias, the entry is the NEW path, because
// that is the identity a contribution group is addressed by. It never contains
// advisory non-changed paths such as a suggested location for a missing test.
// An empty set is legal and means the finding is real but non-selectable.
// `SessionReportSchema` enforces both that domain rule and the normative
// derivation of `finding_id`, since only the report knows the changed-file set
// and the report identity.
//
// `CheckResultSchema` keeps both fields optional so pre-0.8.0 reports stay
// valid, but they are COUPLED: a half-populated persisted finding cannot
// exist. An empty `affected_paths` still counts as present.
//
// =============================================================================
// Two lifecycle stages, one structural definition (M 0.8.0 step 6)
// =============================================================================
//
// A finding exists in two stages, and they validate differently:
//
//   DetectorResultSchema   what a detector emits, and what the severity
//                          pipeline operates on. `affected_paths` REQUIRED
//                          (possibly empty); `finding_id` structurally absent,
//                          so a detector cannot mint one.
//   CheckResultSchema      the persisted report finding. Both fields optional
//                          and coupled, exactly as before.
//
// The order is forced rather than stylistic: `affected_paths` participates in
// the normative `finding_id` derivation, so an id minted before dedup and
// clustering have finished would identify a path set that no longer exists.
// Identity is therefore assigned only after every operation capable of
// combining or synthesizing findings has run.
//
// `CheckResultBaseSchema` is a plain `strictObject` for the same reason
// `SessionStateBaseSchema` is: `.omit()` and `.extend()` are unavailable on the
// `ZodEffects` that `.refine()` produces.
//
// **CheckResultSchema's accepted data is UNCHANGED by this split.** It is the
// same fields with the same two refinements; pre-0.8.0 reports that validated
// before still validate. The new strictness lives only in the sibling.
// =============================================================================

/**
 * Structural base for both lifecycle stages. NOT exported: on its own it
 * validates neither stage correctly, since it would accept a half-populated
 * 0.8.0 finding that both real schemas reject.
 */
const CheckResultBaseSchema = z.strictObject({
  id: nonBlankString,
  finding_id: FindingIdSchema.optional(),
  title: nonBlankString,
  level: RiskLevelSchema,
  confidence: ConfidenceSchema,
  category: nonBlankString,
  message: nonBlankString,
  evidence: z.array(EvidenceSchema).min(1),
  affected_paths: sortedUniquePathArray.optional(),
  recommendation: nonBlankString.optional(),
});

/**
 * Shared by both stages so the high/critical recommendation requirement
 * cannot drift between detector output and persisted findings. Typed
 * structurally (`level: string`) so it needs no import of the RiskLevel union
 * and applies to either inferred shape.
 */
function severeFindingHasRecommendation(r: {
  readonly level: string;
  readonly recommendation?: string | undefined;
}): boolean {
  return (r.level !== "high" && r.level !== "critical") || typeof r.recommendation === "string";
}

export const CheckResultSchema = CheckResultBaseSchema.refine(severeFindingHasRecommendation, {
  message: "recommendation is required when level is 'high' or 'critical'",
  path: ["recommendation"],
}).refine((r) => (r.finding_id === undefined) === (r.affected_paths === undefined), {
  message:
    "finding_id and affected_paths must both be present (0.8.0+ finding) or both absent (legacy finding)",
  path: ["finding_id"],
});
export type CheckResult = z.infer<typeof CheckResultSchema>;

/**
 * A finding BEFORE report identity exists: what detectors emit and what the
 * severity pipeline dedups, caps, and clusters.
 *
 * `finding_id` is omitted from a `strictObject`, so supplying one is rejected
 * as an unknown key rather than merely ignored. That is the point: detectors
 * must not mint identities, and the engine assigns them only once the final
 * path set is settled.
 *
 * `affected_paths` is REQUIRED here while optional on the persisted side. A
 * detector that has no path subject says so with `[]`; it cannot stay silent.
 * That is what makes "machine-complete" checkable rather than aspirational.
 *
 * The coupling refinement is deliberately NOT applied: with `finding_id`
 * structurally absent and `affected_paths` required, it would be vacuous.
 */
export const DetectorResultSchema = CheckResultBaseSchema.omit({ finding_id: true })
  .extend({ affected_paths: sortedUniquePathArray })
  .refine(severeFindingHasRecommendation, {
    message: "recommendation is required when level is 'high' or 'critical'",
    path: ["recommendation"],
  });
export type DetectorResult = z.infer<typeof DetectorResultSchema>;

// =============================================================================
// Manifest (strict; rollback contract)
//
// All path values are relative to the session directory root
// (.viberevert/sessions/<id>/). All hash values are SHA-256 (64-char hex).
// All timestamps are ISO 8601 with second precision and explicit offset.
// `git.porcelain_v1` may legitimately be the empty string (clean tree).
//
// `name` is an optional human-supplied label from `viberevert checkpoint --name`
// (D15 in the M B plan). Storage paths are always ID-based (cp_<ULID>) per D6;
// `name` is metadata only, looked up by scanning manifests, never used as a
// filesystem path component.
//
// `session_id` semantics (D6): the parent record's ID. For checkpoints
// belonging to a session, this is the owning session's `sess_<ULID>`. For
// standalone checkpoints, it is the checkpoint's own `cp_<ULID>`.
//
// `snapshots.tracked_dirty_paths` vs `snapshots.file_hashes` (load-bearing):
//   - `tracked_dirty_paths` is the FULL set of tracked paths that were dirty
//     at checkpoint time — the verbatim output of `git diff --name-only` +
//     `git diff --cached --name-only` (sorted, deduped). It INCLUDES tracked
//     deletions, tracked-symlink changes, mode-only changes, and any other
//     dirty tracked entry, regardless of whether the path currently exists
//     on disk as a regular file. Restore uses this for exact set-parity
//     verification of the tracked-dirty surface.
//   - `file_hashes` records the ARCHIVED set: every PRESENT tracked regular
//     file's bytes (dirty AND clean) captured into `tracked_dirty_archive_path`
//     (snapshots.ts's `filterRegularFiles` skips deletions, symlinks, and other
//     non-regular entries). Restore uses this for raw-byte restoration +
//     content-level SHA-256 verification. It is INDEPENDENT of
//     `tracked_dirty_paths` — NOT a subset or superset: a clean tracked file is
//     in `file_hashes` but not `tracked_dirty_paths`; a tracked deletion is in
//     `tracked_dirty_paths` but not `file_hashes`.
//   - Both fields are required because they answer different questions and
//     verify different things. Removing `tracked_dirty_paths` would re-open
//     the soundness hole where a tampered patch could smuggle an
//     unauthorized tracked deletion or mode/symlink change past restore
//     verification (the path wouldn't be in `file_hashes`, and there'd be
//     no other set to compare against).
//
// `untracked.exclude_patterns` (load-bearing for restore drift detection):
// the `rollback.exclude` glob list in effect at checkpoint creation time,
// persisted after normalization via `normalizeStringArray` (trimmed,
// deduped, sorted ASCII-ascending). NOT verbatim — what readers see in
// the manifest is the normalized form, not the raw line order from
// `.viberevert.yml`.
//
// **Why sort + dedup is safe (load-bearing assumption):** M B treats
// `rollback.exclude` as an UNORDERED DENY-LIST per D3 — `nonegate: true`
// disables `!pattern` re-include semantics, and there is no "earlier
// patterns take precedence" rule. Under those constraints, two pattern
// lists are semantically equivalent iff they represent the same SET of
// patterns, so sorting + dedup are lossless transformations and
// pattern-set comparison is a sound drift signal. If a future milestone
// introduces order-sensitive glob semantics (negation, precedence
// rules, anchored-vs-unanchored ordering, etc.), this normalization
// stops being valid and `RestoreExcludeDriftError`'s pattern-set
// comparison would miss order-sensitive policy changes — both this
// docstring and the producer-side normalization call must be revisited
// at that point.
//
// Required field because restore needs both ends of the exclude policy
// on hand to detect drift bidirectionally:
//   - **Tightening drift** (current patterns are a SUPERSET of captured):
//     the new patterns may match captured manifest paths, which would
//     mean restore is being asked to extract files into paths the policy
//     now says are off-limits. Pre-mutation refusal via
//     `RestoreExcludeDriftError` (in `@viberevert/git`).
//   - **Loosening drift** (current patterns are a SUBSET of captured):
//     the working tree may contain pre-existing files that capture-time
//     exclusion preserved but restore-time would now consider deletable
//     by `deleteUncapturedUntracked`. Same pre-mutation refusal.
// Without this field persisted, only the tightening direction is
// detectable (by intersecting current-matcher against manifest paths);
// loosening requires comparing pattern sets directly, which needs the
// captured set on hand.
//
// Glob-string semantics, not path-string semantics — producers use
// `normalizeStringArray` (trims whitespace), NOT `normalizePathArray`
// (which preserves whitespace because pathnames legitimately may
// contain it).
// =============================================================================

const FileHashMap = z.record(safeStoredRelativePath, z.hash("sha256"));

export const ManifestSchema = z.strictObject({
  schema_version: z.literal(SCHEMA_VERSION),
  session_id: nonBlankString,
  captured_at: z.iso.datetime({ offset: true, precision: 0 }),
  name: nonBlankString.optional(),
  git: z.strictObject({
    head_sha: nonBlankString,
    branch: nonBlankString,
    porcelain_v1: z.string(),
  }),
  diffs: z.strictObject({
    unstaged_patch_path: safeStoredRelativePath,
    staged_patch_path: safeStoredRelativePath,
  }),
  snapshots: z.strictObject({
    tracked_dirty_archive_path: safeStoredRelativePath,
    tracked_dirty_paths: sortedUniquePathArray,
    file_hashes: FileHashMap,
  }),
  untracked: z.strictObject({
    archive_path: safeStoredRelativePath,
    exclude_patterns: sortedUniqueStringArray,
    file_hashes: FileHashMap,
  }),
  rollback_target_description: nonBlankString,
});
export type Manifest = z.infer<typeof ManifestSchema>;

// =============================================================================
// SessionReport (strict; M C `viberevert check` output artifact)
//
// Noise-budget caps (per D31 in the M C plan): a report MUST NOT exceed
// these limits when persisted. These are the LAST line of defense — the
// checks engine's D40 clustering pre-shrinks output before persistence so
// a non-buggy engine never trips them. Exceeding any cap signals an engine
// bug and the schema rejects the file.
//
// The low-cap matches the engine's own low-cap EXACTLY (per D40's locked
// "Headroom" table). The total and per-category caps leave a small (10)
// headroom over the engine's caps so a slightly-off engine still produces
// a schema-valid file with a clear "clustering should have been tighter"
// signal in code review rather than a hard parse failure in CI.
// =============================================================================

/** Per D31. Locked for v0.7.0-beta. Bumps require a new locked decision. */
export const NOISE_BUDGET_MAX_TOTAL = 100 as const;
/** Per D31. Matches the engine's D40 low-cap exactly (no headroom). */
export const NOISE_BUDGET_MAX_LOW = 20 as const;
/** Per D31. */
export const NOISE_BUDGET_MAX_PER_CATEGORY = 40 as const;

export const SessionReportSchema = z
  .strictObject({
    schema_version: z.literal(SCHEMA_VERSION),
    session_id: nonBlankString,
    started_at: z.iso.datetime({ offset: true, precision: 0 }),
    ended_at: z.iso.datetime({ offset: true, precision: 0 }).optional(),
    agent_command: nonBlankString.optional(),
    detected_frameworks: sortedUniqueStringArray,
    task: nonBlankString.optional(),
    checkpoint_id: nonBlankString.optional(),
    risk_level: RiskLevelSchema,
    changed_files: z.array(ChangedFileSchema),
    results: z.array(CheckResultSchema),
    rollback_available: z.boolean(),
    summary: nonBlankString.optional(),
  })
  .refine((r) => r.results.length <= NOISE_BUDGET_MAX_TOTAL, {
    message: `results must contain at most ${NOISE_BUDGET_MAX_TOTAL} findings total (engine should cluster)`,
    path: ["results"],
  })
  .refine((r) => r.results.filter((f) => f.level === "low").length <= NOISE_BUDGET_MAX_LOW, {
    message: `results must contain at most ${NOISE_BUDGET_MAX_LOW} findings of level 'low' (engine should cluster low-tail)`,
    path: ["results"],
  })
  .refine(
    (r) => {
      const counts = new Map<string, number>();
      for (const f of r.results) {
        counts.set(f.category, (counts.get(f.category) ?? 0) + 1);
      }
      for (const count of counts.values()) {
        if (count > NOISE_BUDGET_MAX_PER_CATEGORY) return false;
      }
      return true;
    },
    {
      message: `results must contain at most ${NOISE_BUDGET_MAX_PER_CATEGORY} findings per category (engine should cluster category-tail)`,
      path: ["results"],
    },
  )
  // M 0.8.0: affected_paths is a subset of the CURRENT changed-file identities.
  //
  // Only `changed_files[].path` counts, never `previous_path`. That preserves
  // the locked rename rule: a payments classifier matching an old alias still
  // produces a finding whose machine identity is the NEW path, because that is
  // what a contribution group is addressed by. Without this rule the field's
  // stated meaning would be documentary, and a selector could resolve to a path
  // the report never claimed had changed.
  .refine(
    (r) => {
      const changedPaths = new Set(r.changed_files.map((f) => f.path));
      return r.results.every(
        (finding) =>
          finding.affected_paths === undefined ||
          finding.affected_paths.every((path) => changedPaths.has(path)),
      );
    },
    {
      message:
        "affected_paths may contain only current changed-file identities from changed_files[].path",
      path: ["results"],
    },
  )
  // M 0.8.0: finding_id must equal its normative derivation.
  //
  // Format validation alone would leave `deriveFindingId` normative only by
  // convention, letting a producer bug attach a syntactically valid id to a
  // different rule or path set — and selection acts on that id. `session_id` is
  // the report identity in both modes, because `ReportFileSchema` enforces
  // `report.session_id === report_id`.
  //
  // Legacy findings pass untouched: both fields are absent together.
  //
  // Cost is one SHA-256 per 0.8.0 finding at validation time, bounded by the
  // noise-budget cap above.
  .refine(
    (r) =>
      r.results.every(
        (f) =>
          f.finding_id === undefined ||
          (f.affected_paths !== undefined &&
            f.finding_id === deriveFindingId(r.session_id, f.id, f.affected_paths)),
      ),
    {
      message:
        "finding_id must equal the normative derivation from report identity, CheckResult.id, and affected_paths",
      path: ["results"],
    },
  )
  // M 0.8.0: finding ids must be unique within a report.
  //
  // `--finding` is ambiguous the moment two findings share an id, so a
  // derivation collision has to fail loudly here rather than silently make a
  // selector resolve to the wrong change groups. Since identity is
  // (report_id, rule id, affected paths), a collision means two findings the
  // engine should have clustered into one survived separately: an engine bug,
  // treated exactly as the noise-budget caps above treat one.
  .refine(
    (r) => {
      const ids = r.results.map((f) => f.finding_id).filter((id): id is string => id !== undefined);
      return new Set(ids).size === ids.length;
    },
    {
      message: "finding_id values must be unique within a report",
      path: ["results"],
    },
  );
export type SessionReport = z.infer<typeof SessionReportSchema>;

// =============================================================================
// SessionState (strict; M B `session.json` artifact) and ActiveSessionLock
// (strict; M B `active-session.json` artifact).
//
// SessionState describes a single session's lifecycle metadata + paths to its
// associated status files. ActiveSessionLock is the in-flight subset persisted
// to `.viberevert/active-session.json` by `viberevert start` and removed by
// `viberevert end` — it represents "exactly one session is active in this repo
// right now" (per D11).
//
// Versioned independently of Manifest/SessionReport (see SESSION_STATE_SCHEMA_VERSION
// below) so SessionState can evolve without breaking Manifest readers and vice
// versa. They share the value "1.0" today; future migrations of either are
// independent.
//
// Path fields (`before_status_path`, `after_status_path`, `commands_log_path`)
// are repo-relative POSIX paths (forward slashes only, no '.' or '..' segments)
// per the canonical-path rule already used by Manifest.
//
// Refinement: `ended_at` and `after_status_path` are tied — both present iff
// the session has been ended. Validated below via `.refine()`.
// =============================================================================

/**
 * Independent schema version for the session.json artifact. Distinct from
 * SCHEMA_VERSION (which versions Manifest + SessionReport): SessionState may
 * evolve independently. Bumping this requires a documented migration in
 * MIGRATIONS.md (when that file exists) and corresponding zod schema changes
 * here.
 */
export const SESSION_STATE_SCHEMA_VERSION = "1.1" as const;

export type SessionStateSchemaVersion = typeof SESSION_STATE_SCHEMA_VERSION;

/**
 * The 1.0 session record, kept private so only the any-version readers below
 * can reach it.
 *
 * M 0.9.0 step 5 moved this axis from `1.0` to `1.1` for `authority_snapshot`.
 * The bump is required rather than cosmetic: `SessionStateBaseSchema` is
 * `z.strictObject`, so a 0.8 reader handed a record carrying an unknown
 * `authority_snapshot` key refuses it either way, and the version makes that
 * refusal name its cause instead of naming a field.
 *
 * ONE constant, TWO artifacts. `ActiveSessionLockSchema` is a `.pick()` of the
 * same base, so this bump moves `session.json` AND `active-session.json`
 * together, and an in-flight 0.8 session still active at upgrade carries a 1.0
 * lock. Both get an any-version reader below.
 */
const SESSION_STATE_SCHEMA_VERSION_1_0 = "1.0" as const;

/**
 * Internal base object for SessionStateSchema and ActiveSessionLockSchema.
 *
 * Defined as a plain `strictObject` (not yet wrapped in `.refine()`) so that
 * `ActiveSessionLockSchema` can use `.pick()` to derive its subset — which is
 * not available on the `ZodEffects` wrapper produced by `.refine()`.
 */
const SessionStateBaseSchema = z.strictObject({
  schema_version: z.literal(SESSION_STATE_SCHEMA_VERSION),
  session_id: nonBlankString,
  checkpoint_id: nonBlankString,
  started_at: z.iso.datetime({ offset: true, precision: 0 }),
  ended_at: z.iso.datetime({ offset: true, precision: 0 }).optional(),
  // M 0.9.0 step 5b: replaces the bare optional `task`, which recorded the text
  // and nothing about where it came from.
  //
  // CONTEXT, never authority. It lives here and NOT inside
  // `authority_snapshot`, and `initialAuthorityDigest` does not cover it, so
  // changing the intent text cannot change what the session is judged against.
  //
  // The channel is CALLER-DECLARED and unverified. See `session-intent.ts`.
  intent: SessionIntentSchema.optional(),
  agent_command: nonBlankString.optional(),
  before_status_path: safeStoredRelativePath,
  after_status_path: safeStoredRelativePath.optional(),
  // M D Option A (D79): machine-readable end-of-session snapshot path.
  // Written by `endSession` alongside `after-status.txt` (which remains
  // audit-only per D8). Optional in the schema so legacy M B/M C sessions
  // ending without this field stay schema-valid; M D's
  // `loadEndOfSessionChangedPaths` treats undefined as `{ kind: "missing" }`
  // and routes through D61b's --force escape hatch.
  after_status_z_path: safeStoredRelativePath.optional(),
  commands_log_path: safeStoredRelativePath,
  // M 0.8.0: the durable session contribution, written by the end-of-session
  // capture transaction. Optional so pre-0.8.0 sessions stay valid; their
  // after-state is physically gone and cannot be back-filled.
  contribution_path: safeStoredRelativePath.optional(),
  // SHA-256 of the EXACT on-disk bytes of contribution.json. Not a
  // re-serialization: a consumer verifies by hashing the bytes it just read,
  // with no dependence on serializer settings. This is the root of the evidence
  // chain that every mutating consumer must walk before acting.
  contribution_sha256: z.hash("sha256").optional(),
  // M 0.8.0: the resolved evaluation rules captured at `viberevert start`.
  // Session-bound checks and selective rollback read THIS, never live config,
  // because `.viberevert.yml` is a file the agent can rewrite mid-session.
  // Written at start, so it is legitimately present on an in-flight session.
  evaluation_snapshot: EvaluationSnapshotSchema.optional(),
  // M 0.9.0 step 5: the scope this session was authorized to change and the
  // project policy it is judged against, recorded once at `viberevert start`.
  //
  // A SIBLING of `evaluation_snapshot`, never inside it: that module's own
  // header states it carries no policy decisions, no reason codes and no
  // digest, so putting authority there would falsify its stated contract rather
  // than extend it.
  //
  // Optional, and its absence is a legitimate, supported state: the
  // zero-configuration path records no authority, and gate 2's two-sided rule
  // says that with no recorded authority NO authoritative scope or
  // project-policy decision may be manufactured from live configuration. A
  // session that predates 0.9 and a 1.1 session with no authority are
  // behaviourally identical, which is why the lift below does not need to
  // distinguish them.
  authority_snapshot: AuthoritySnapshotSchema.optional(),
});

// =============================================================================
// The four cross-field couplings, as shared predicates
//
// M 0.9.0 step 5 extracted these from inline arrows so the 1.1 chain and the
// 1.0 chain below cannot diverge. The CHAINING is written twice because zod's
// refined wrapper is not an object schema and cannot be re-derived; the LOGIC
// and the messages are defined once here, which is the half that would
// otherwise rot.
// =============================================================================

interface SessionStateCouplings {
  readonly ended_at?: string | undefined;
  readonly after_status_path?: string | undefined;
  readonly after_status_z_path?: string | undefined;
  readonly contribution_path?: string | undefined;
  readonly contribution_sha256?: string | undefined;
}

const endedAtPairedWithAfterStatus = (s: SessionStateCouplings): boolean =>
  (s.ended_at === undefined) === (s.after_status_path === undefined);
const ENDED_AT_PAIRING = {
  message:
    "ended_at and after_status_path must both be present (session ended) or both absent (session in-flight)",
  path: ["after_status_path"],
};

// M D Option A one-way coupling: presence of after_status_z_path implies
// the session has ended (ended_at + after_status_path also present). The
// reverse is NOT required: legacy sessions ended without the z-snapshot
// still validate. Prevents corrupt session.json from carrying a z-snapshot
// path on an in-flight session, which would be incoherent (the snapshot
// is written exclusively by endSession).
const zSnapshotOnlyOnEndedSession = (s: SessionStateCouplings): boolean =>
  s.after_status_z_path === undefined ||
  (s.ended_at !== undefined && s.after_status_path !== undefined);
const Z_SNAPSHOT_COUPLING = {
  message: "after_status_z_path is valid only on ended sessions with after_status_path",
  path: ["after_status_z_path"],
};

// M 0.8.0: the contribution path and its digest are a matched pair. A path
// without a digest is unverifiable evidence; a digest without a path names
// nothing. Neither half is useful alone, so neither may appear alone.
const contributionPathPairedWithDigest = (s: SessionStateCouplings): boolean =>
  (s.contribution_path === undefined) === (s.contribution_sha256 === undefined);
const CONTRIBUTION_PAIRING = {
  message: "contribution_path and contribution_sha256 must both be present or both absent",
  path: ["contribution_sha256"],
};

// M 0.8.0: a contribution exists only for an ENDED session, because the
// end-of-session capture transaction is what writes it. Same one-way coupling
// as after_status_z_path: an in-flight session carrying a contribution is
// incoherent, while an ended session without one is the legitimate legacy
// case.
const contributionOnlyOnEndedSession = (s: SessionStateCouplings): boolean =>
  s.contribution_path === undefined || s.ended_at !== undefined;
const CONTRIBUTION_ENDED_COUPLING = {
  message: "contribution_path is valid only on ended sessions",
  path: ["contribution_path"],
};

export const SessionStateSchema = SessionStateBaseSchema.refine(
  endedAtPairedWithAfterStatus,
  ENDED_AT_PAIRING,
)
  .refine(zSnapshotOnlyOnEndedSession, Z_SNAPSHOT_COUPLING)
  .refine(contributionPathPairedWithDigest, CONTRIBUTION_PAIRING)
  .refine(contributionOnlyOnEndedSession, CONTRIBUTION_ENDED_COUPLING);
export type SessionState = z.infer<typeof SessionStateSchema>;

/**
 * The 1.0 session record: no `authority_snapshot`, no `intent`, a bare
 * optional `task` instead, and the older version literal.
 *
 * Strict, and both omissions are load-bearing. A file claiming `1.0` while
 * carrying an `authority_snapshot` or an `intent` is REJECTED by both branches
 * of the reader below: this one refuses the unknown key, and the 1.1 branch
 * refuses the version. A mislabeled artifact is never quietly accepted as
 * legacy.
 *
 * `task` keeps `nonBlankString`, the validator that shipped. It accepts a NUL,
 * so tightening it here would make a schema-valid 1.0 artifact unreadable.
 */
const SessionStateSchema1_0 = SessionStateBaseSchema.omit({
  authority_snapshot: true,
  intent: true,
})
  .extend({
    schema_version: z.literal(SESSION_STATE_SCHEMA_VERSION_1_0),
    task: nonBlankString.optional(),
  })
  .refine(endedAtPairedWithAfterStatus, ENDED_AT_PAIRING)
  .refine(zSnapshotOnlyOnEndedSession, Z_SNAPSHOT_COUPLING)
  .refine(contributionPathPairedWithDigest, CONTRIBUTION_PAIRING)
  .refine(contributionOnlyOnEndedSession, CONTRIBUTION_ENDED_COUPLING);

/**
 * Read a session record written by ANY version this package has shipped.
 *
 * For HISTORICAL DISK READERS ONLY. Fresh-write verification uses the strict
 * `SessionStateSchema`, and that separation is a rule rather than a
 * preference: this reader LIFTS a `1.0` record to `1.1`, so a buggy writer
 * that emitted `1.0` would be silently normalized and pass a version check it
 * should have failed.
 *
 * The lift sets the version and relabels `task` as an intent on the
 * `legacy_unattributed` channel, carrying the text through unchanged. It does
 * nothing else. Unlike the report wrapper's normalization, the result is an
 * ordinary `SessionState` with no separate read model, because a `1.1` session
 * with no authority is a legitimate persistable state while a report's legacy
 * `rule_provenance: null` was not.
 *
 * The channel is `legacy_unattributed` rather than `cli` because a 1.0 record
 * cannot say which route it came through: the published 0.8 MCP
 * `start_session` tool wrote `task` as well. Guessing would fabricate
 * attribution.
 *
 * That choice is forced by keeping writers strict: `endSession` rebuilds the
 * record and parses it with `SessionStateSchema`, so a lift that preserved
 * `1.0` would fail that parse, and making the WRITER version-tolerant would be
 * exactly backwards. The visible consequence is recorded in MIGRATIONS.md:
 * ending a session started before 0.9 rewrites its record at `1.1`, with the
 * data unchanged.
 *
 * Version tolerance is NOT general leniency. A malformed legacy record is
 * refused, not repaired.
 */
export const SessionStateAnyVersionSchema = z.union([
  SessionStateSchema,
  SessionStateSchema1_0.transform((legacy): SessionState => {
    const { task, ...rest } = legacy;
    return {
      ...rest,
      schema_version: SESSION_STATE_SCHEMA_VERSION,
      ...(task !== undefined ? { intent: liftLegacyTaskToIntent(task) } : {}),
    };
  }),
]);

/**
 * In-flight subset of SessionState persisted to .viberevert/active-session.json.
 * Strict subset (`.pick()` on a `strictObject` returns a `strictObject`), so
 * unknown fields are rejected here too. No `ended_at` (an active session has
 * not ended), no path fields (those live in `session.json`).
 *
 * The evaluation snapshot is deliberately NOT picked: it lives in session.json,
 * and duplicating it into the lock would create two copies of a
 * safety-critical record that could drift. The lock carries the session id,
 * which is all a reader needs to load the authoritative record.
 *
 * M 0.9.0 step 5b: `task` is now declared HERE rather than picked from the
 * base, because the base carries a structured `intent` instead. The lock keeps
 * the flat text because it is a DISPLAY PROJECTION, read only for refusal copy
 * such as "a session is already active", where the channel is noise. A test
 * asserts a freshly written lock's `task` equals `SessionState.intent.text`, so
 * the projection cannot drift from the record it mirrors.
 *
 * `nonBlankString`, not `persistedFreeText`: this schema also reads 1.0 locks
 * through the any-version reader below, and tightening it would reject a
 * schema-valid shipped artifact.
 */
export const ActiveSessionLockSchema = SessionStateBaseSchema.pick({
  schema_version: true,
  session_id: true,
  checkpoint_id: true,
  started_at: true,
}).extend({ task: nonBlankString.optional() });
export type ActiveSessionLock = z.infer<typeof ActiveSessionLockSchema>;

/** The 1.0 lock: identical fields, older version literal. */
const ActiveSessionLockSchema1_0 = ActiveSessionLockSchema.extend({
  schema_version: z.literal(SESSION_STATE_SCHEMA_VERSION_1_0),
});

/**
 * Read an active-session lock written by ANY version this package has shipped.
 *
 * The lock is the SECOND artifact this one constant moves, so it needs its own
 * reader: a session started under 0.8 and still active when the user upgrades
 * has a `1.0` lock on disk, and refusing it would make an in-flight session
 * unreadable at exactly the moment the user is working in it.
 *
 * HISTORICAL DISK READER ONLY, for the same reason as the session reader
 * above. `startSession`'s own verification of the lock it just wrote uses the
 * strict `ActiveSessionLockSchema`.
 */
export const ActiveSessionLockAnyVersionSchema = z.union([
  ActiveSessionLockSchema,
  ActiveSessionLockSchema1_0.transform(
    (legacy): ActiveSessionLock => ({
      ...legacy,
      schema_version: SESSION_STATE_SCHEMA_VERSION,
    }),
  ),
]);

// =============================================================================
// ReportFile (strict; M C on-disk wrapper for a written report)
//
// Per D31 in the M C plan. `SessionReportSchema` requires `session_id`, and
// an ad-hoc report (no owning session) has no real session id. Rather than
// breaking the locked v1.0 `SessionReportSchema`, we wrap it here with a
// small file-level header that distinguishes session-bound vs ad-hoc reports.
// Two persistence locations per D26 share ONE schema:
//
//   - session_bound  →  .viberevert/sessions/<sess>/report.json  (file-level atomic)
//   - ad_hoc         →  .viberevert/reports/<rpt_ULID>/report.json (dir-level atomic)
//
// `report_id` semantics:
//   - session_bound: equals the owning session's `sess_<ULID>`.
//   - ad_hoc:        equals a fresh `rpt_<ULID>` generated by the CLI for
//                    this report (see `generateReportId()` in @viberevert/core).
//   The file is self-identifying without inspecting its on-disk path.
//
//   **Important:** the embedded `report.session_id` MUST equal `report_id`
//   in BOTH cases — see the identity-invariant refine below. For ad-hoc
//   reports this means `report.session_id` deliberately carries the
//   `rpt_<ULID>` value, NOT a `sess_<ULID>` value (the underlying
//   `SessionReportSchema.session_id` is `nonBlankString`, not
//   `sess_`-prefix-constrained, so this is legal at the inner schema and
//   tightened here at the wrapper). Anything reading `report.session_id`
//   on an ad-hoc report should treat it as the report's own id, not as a
//   session reference; the `kind` discriminator on the wrapper makes the
//   distinction explicit. That equality is also what lets
//   `SessionReportSchema` verify `finding_id` derivations without seeing the
//   wrapper.
//
// `since_kind` + `since_ref` + `since_resolved_sha` together fully describe
// the diff base (per D56):
//   - since_kind         → discriminator: how the user expressed the base.
//   - since_ref          → verbatim user input, post-resolution
//                          (e.g. "baseline" for checkpoint-name,
//                          "sess_01..." for session-id, "main" for git-ref).
//   - since_resolved_sha → audit field. For git-ref → the resolved SHA.
//                          For checkpoint/session → the checkpoint's
//                          captured `manifest.git.head_sha`.
//
// `staged_only` per D39: present-iff-true (literal `true`, never `false`).
// Omitted when `--staged` was not used. Combined with `kind: "ad_hoc"` only
// — checkpoint/session bases are mutually exclusive with `--staged` (D58).
//
// `written_at` is the wall-clock time the CLI persisted this report.
// Second-precision ISO 8601 (matches all other M B / M C timestamps);
// producers MUST route through `toIsoSecondString` from `./time.js`
// because `Date.prototype.toISOString()` always emits millisecond
// precision which `z.iso.datetime({ precision: 0 })` rejects.
// =============================================================================

/**
 * Independent schema version for the ReportFile wrapper artifact. Distinct
 * from SCHEMA_VERSION (which versions Manifest + SessionReport) AND from
 * SESSION_STATE_SCHEMA_VERSION (which versions session.json). Mirrors the
 * M B precedent of versioning each persisted-artifact family independently
 * so a bump in one wrapper does not force a bump in the others.
 */
export const REPORT_FILE_SCHEMA_VERSION = "1.1" as const;

export type ReportFileSchemaVersion = typeof REPORT_FILE_SCHEMA_VERSION;

/**
 * The superseded 1.0 wrapper version, retained ONLY so the any-version reader
 * can recognize a report already on disk. Nothing writes it.
 */
const REPORT_FILE_SCHEMA_VERSION_1_0 = "1.0" as const;

// The locked `since_kind ↔ kind` consistency rule per D56:
//   - session_bound  ↔ since_kind ∈ { session_id, active_session }
//   - ad_hoc         ↔ since_kind ∈ { checkpoint_id, checkpoint_name, git_ref }
// These constant sets are checked at refine time so the rule is easy to audit
// and trivially extensible if a future SinceKind value lands.
const SESSION_BOUND_SINCE_KINDS: ReadonlySet<SinceKind> = new Set(["session_id", "active_session"]);
const AD_HOC_SINCE_KINDS: ReadonlySet<SinceKind> = new Set([
  "checkpoint_id",
  "checkpoint_name",
  "git_ref",
]);

// =============================================================================
// Rule provenance (M 0.9.0 step 13)
// =============================================================================
//
// Which detector owns each cited rule, and which version of it ran.
//
// It lives on the WRAPPER rather than on each finding, and the reason is
// structural: `SessionReportSchema` shares its version constant with
// `ManifestSchema`, so adding fields to findings would declare every existing
// checkpoint manifest stale for a change about detectors.
//
// `rule_version` is deliberately NOT part of `rule_id`. `deriveFindingId`
// hashes the rule id, so folding a version in would change every finding id on
// every increment, breaking `--finding` values recorded in existing receipts.

/**
 * One rule that contributed members to a derived summary.
 *
 * `finding_count` counts POST-DEDUPLICATION candidates, because candidates are
 * what the noise budget operates on. It is bounded completeness evidence: the
 * counts prove the derivation covered every member without persisting every
 * omitted finding.
 */
export const DerivationSourceSchema = z.strictObject({
  rule_id: nonBlankString,
  detector_id: nonBlankString,
  rule_version: z.int().positive(),
  finding_count: z.int().positive(),
});
export type DerivationSource = z.infer<typeof DerivationSourceSchema>;

/**
 * Provenance for one rule id in `report.results`.
 *
 * ## Why this is a union (M 0.9.0 step 13 correction)
 *
 * The flat shape could describe only a detector's own rule. A CLUSTER SUMMARY
 * is not a detector's rule: it is a presentation artifact the noise budget
 * synthesizes, and its id (`cluster.low-tail`, `cluster.<category>-tail`,
 * `cluster.tail`) maps to NO registered detector. The previous shape forced
 * `detectorIdForRule` to be called on it, which THREW, so a report with enough
 * findings to cluster could not be written at all. That is the defect this
 * union fixes.
 *
 * Registering a fake `cluster` detector was rejected: it would put a
 * non-detector in the detector registry and make every consumer that reasons
 * about detectors wrong. Emitting several top-level rows sharing the cluster
 * rule id was rejected too: the array is refined one entry per unique rule id,
 * and duplicating the id would make "which row describes this finding"
 * ambiguous.
 *
 * So a summary gets ONE row that names its sources as NESTED rows, built
 * structurally from the member candidates rather than parsed out of the
 * summary's message or evidence prose.
 */
export const RuleProvenanceEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("detector_rule"),
    rule_id: nonBlankString,
    detector_id: nonBlankString,
    rule_version: z.int().positive(),
  }),
  z
    .strictObject({
      kind: z.literal("derived_summary"),
      rule_id: nonBlankString,
      /**
       * The CLUSTERING derivation's version, separate from any rule version.
       * Without it a change to clustering semantics would be invisible: the
       * cited members' rule versions would be unchanged while the meaning of
       * the summary citing them had moved.
       */
      derivation_version: z.int().positive(),
      /** Post-dedup candidates absorbed. */
      member_count: z.int().positive(),
      sources: z
        .array(DerivationSourceSchema)
        .refine((rows) => rows.length > 0, { message: "sources must not be empty" })
        .refine((rows) => isSortedUniqueStringArray(rows.map((r) => r.rule_id)), {
          message: "sources must be sorted by rule_id and contain no duplicates",
        }),
    })
    .refine(
      (entry) =>
        entry.sources.reduce((sum, row) => sum + row.finding_count, 0) === entry.member_count,
      {
        message:
          "source finding_count values must sum EXACTLY to member_count: a mismatch means the derivation is incomplete or double-counts",
        path: ["member_count"],
      },
    ),
]);
export type RuleProvenanceEntry = z.infer<typeof RuleProvenanceEntrySchema>;

/**
 * Exactly one entry per unique rule id in `report.results`, sorted by rule id.
 *
 * An array rather than a record, because a record's key order is unstable and
 * this is a persisted artifact; sorted-and-unique is the convention every other
 * set in these schemas follows.
 *
 * REQUIRED on a 1.1 report, and never nullable here. `null` exists only in the
 * NORMALIZED READ MODEL produced from a legacy 1.0 report, so a 1.1 writer has
 * no way to emit legacy provenance. An empty array is therefore unambiguous: it
 * means the report has no findings, never that provenance is unknown.
 */
export const RuleProvenanceSchema = z.array(RuleProvenanceEntrySchema).refine(
  (entries) => {
    const ids = entries.map((e) => e.rule_id);
    return isSortedUniqueStringArray(ids);
  },
  { message: "rule_provenance must be sorted by rule_id and contain no duplicates" },
);
export type RuleProvenance = z.infer<typeof RuleProvenanceSchema>;

// =============================================================================
// Task provenance (M 0.9.0 step 12)
// =============================================================================
//
// Where `report.task` came from. The obligation was recorded in
// `docs/project-policy-contract.md` as owed before 0.9.0 ships, and in a source
// comment at the one resolution site: a report's task field can hold EITHER the
// stored session intent OR an explicit `check --task` override, and nothing in
// the artifact distinguished them.
//
// Three things have to be tellable apart: the STORED session intent, the
// evaluation task INHERITED from it, and an explicit CHECK-TIME task. Without
// this field a report presents the third as if it were the first, which is a
// report asserting session intent the session never recorded.
//
// REQUIRED on a 1.1 report, not optional. An optional field would let a new
// writer reproduce the exact ambiguity it exists to remove, and `null` on the
// normalized read model is what distinguishes a legacy artifact from a report
// whose provenance is somehow unknown. Same discipline, and the same shape, as
// `rule_provenance`.

/**
 * What produced `report.task`, and what the session itself recorded.
 *
 * `source` names the TASK's origin; `session_intent` carries the stored record
 * when there is one, so a reader holding only the report can show the
 * three-way contrast without opening `session.json`.
 *
 * `explicit_check_task` rather than `check_override`, deliberately: `--task` on
 * an ad-hoc run overrides nothing, and on a session with no stored intent there
 * is nothing to override either. The honest statement is that the task was
 * given explicitly at check time.
 *
 * The intent is the FULL `SessionIntentSchema`, not a bare channel string, so
 * the capture channel keeps its one spelling and its one validator per channel.
 * It is CONTEXT and never authority, which `session-intent.ts` states and the
 * authority digest enforces by not covering it.
 */
export const TaskProvenanceSchema = z
  .strictObject({
    source: z.enum(["session_intent", "explicit_check_task", "none"]),
    session_intent: SessionIntentSchema.optional(),
  })
  // The three couplings, each a separate refine so a failure names the fact it
  // broke. Together they are the resolver's own truth table: the one resolution
  // site computes `this.task ?? base.task` with `base.task = session.intent.text`,
  // so every state these reject is a state the resolver cannot produce.
  .refine((p) => p.source !== "session_intent" || p.session_intent !== undefined, {
    message: "source 'session_intent' requires session_intent to be present",
    path: ["session_intent"],
  });
export type TaskProvenance = z.infer<typeof TaskProvenanceSchema>;

export const ReportFileSchema = z
  .strictObject({
    schema_version: z.literal(REPORT_FILE_SCHEMA_VERSION),
    kind: ReportFileKindSchema,
    report_id: nonBlankString,
    since_kind: SinceKindSchema,
    since_ref: nonBlankString,
    since_resolved_sha: nonBlankString,
    // M 0.8.0: SHA-256 of the exact bytes of the contribution this report was
    // computed from. Present only when evaluation actually consumed a persisted
    // contribution, which in practice means an ENDED 0.8.0 session.
    //
    // Orthogonal to `since_resolved_sha`, not a replacement: that field records
    // which GIT base the comparison used, this one records which persisted
    // EVIDENCE was analyzed.
    source_contribution_sha256: z.hash("sha256").optional(),
    staged_only: z.literal(true).optional(),
    written_at: z.iso.datetime({ offset: true, precision: 0 }),
    report: SessionReportSchema,
    // M 0.9.0 step 13. Required, and exact-coverage against the rule ids in
    // `report.results` is enforced by the refine below rather than by the
    // producer alone: a report whose provenance omits a rule its own findings
    // cite is the defect this field exists to prevent.
    rule_provenance: RuleProvenanceSchema,
    // M 0.9.0 step 12. Required, and refined against `report.task` in both
    // directions below: a report must not be able to present an explicit
    // check-time task as the session's own intent.
    task_provenance: TaskProvenanceSchema,
    // M 0.9.0 step 9. ABSENT means no bound authority or no evaluation; `[]`
    // means authority was evaluated and had no subjects. Both are load-bearing,
    // and neither may stand for a failure: an evaluator or producer refusal
    // aborts the report rather than being encoded here.
    integrity_events: IntegrityEventsSchema.optional(),
    // M 0.9.0 step 10b. Present IFF `integrity_events` is, so the zero-subject
    // report keeps a complete account of the authority it was evaluated under.
    // See `AuthorityEvaluationBindingSchema`.
    authority_evaluation_binding: AuthorityEvaluationBindingSchema.optional(),
  })
  .refine(
    (f) => {
      const cited = [...new Set(f.report.results.map((r) => r.id))].sort();
      const declared = f.rule_provenance.map((p) => p.rule_id);
      return cited.length === declared.length && cited.every((id, i) => id === declared[i]);
    },
    {
      message:
        "rule_provenance must contain exactly one entry per unique rule id in report.results",
      path: ["rule_provenance"],
    },
  )
  // (1) session_bound report_id must be a real sess_<26-char Crockford ULID>.
  .refine((f) => f.kind !== "session_bound" || SESSION_ID_REGEX.test(f.report_id), {
    message: "session_bound report_id must be a sess_<26-char Crockford ULID>",
    path: ["report_id"],
  })
  // (2) ad_hoc report_id must be a real rpt_<26-char Crockford ULID>.
  .refine((f) => f.kind !== "ad_hoc" || REPORT_ID_REGEX.test(f.report_id), {
    message: "ad_hoc report_id must be a rpt_<26-char Crockford ULID>",
    path: ["report_id"],
  })
  // (3) staged_only=true implies kind: "ad_hoc" (D39: --staged is mutually
  //     exclusive with session/checkpoint bases per D58, so any session_bound
  //     report carrying staged_only is a producer bug).
  .refine((f) => f.staged_only !== true || f.kind === "ad_hoc", {
    message: "staged_only=true requires kind='ad_hoc'",
    path: ["staged_only"],
  })
  // (4) since_kind ↔ kind consistency per D56.
  .refine(
    (f) =>
      f.kind === "session_bound"
        ? SESSION_BOUND_SINCE_KINDS.has(f.since_kind)
        : AD_HOC_SINCE_KINDS.has(f.since_kind),
    {
      message: "since_kind is inconsistent with kind",
      path: ["since_kind"],
    },
  )
  // (5) Identity invariant: report_id mirrors the embedded SessionReport's
  //     session_id exactly. Guarantees a consumer reading either field gets
  //     the same identity, and prevents a class of producer bugs where the
  //     wrapper-id and embedded-id drift.
  .refine((f) => f.report.session_id === f.report_id, {
    message: "report.session_id must equal report_id",
    path: ["report", "session_id"],
  })
  // (6) M 0.8.0: a contribution binding is meaningful only for a session-bound
  //     report. An ad-hoc report is computed from a git-ref or checkpoint base
  //     against the live tree, with no contribution behind it.
  //
  //     Only the structural half is enforceable here. The producer invariant
  //     "present iff evaluation consumed a persisted contribution" depends on
  //     session state the schema cannot see: note that `since_kind: "session_id"`
  //     also covers naming an ACTIVE session explicitly, which still takes the
  //     live-diff path and therefore carries no binding.
  .refine((f) => f.source_contribution_sha256 === undefined || f.kind === "session_bound", {
    message: "source_contribution_sha256 requires kind='session_bound'",
    path: ["source_contribution_sha256"],
  })
  // ---- M 0.9.0 step 12: task provenance against the task itself --------------
  //
  // Three refines, because they are three different claims about the same pair
  // of fields and a single combined predicate would report whichever one broke
  // as the same failure.
  .refine(
    (f) =>
      f.task_provenance.source !== "session_intent" ||
      (f.report.task !== undefined && f.report.task === f.task_provenance.session_intent?.text),
    {
      // Claiming the task IS the stored intent, while the two strings differ,
      // is the precise falsehood this field exists to prevent.
      message:
        "source 'session_intent' requires report.task to be present and exactly equal to session_intent.text",
      path: ["task_provenance"],
    },
  )
  .refine(
    (f) => f.task_provenance.source !== "explicit_check_task" || f.report.task !== undefined,
    {
      message: "source 'explicit_check_task' requires report.task to be present",
      path: ["task_provenance"],
    },
  )
  .refine(
    (f) =>
      (f.task_provenance.source === "none") ===
      (f.report.task === undefined && f.task_provenance.session_intent === undefined),
    {
      // A BICONDITIONAL, not the one-directional form. The weaker version
      // admitted a report with source `none` carrying a stored intent, which
      // would say "no task came from anywhere" while showing where one came
      // from. The resolver defaults the evaluation task to the stored intent
      // text, so a stored intent with no task is unreachable, and this is that
      // truth table rather than an extra rule.
      message: "source 'none' holds exactly when report.task and session_intent are both absent",
      path: ["task_provenance"],
    },
  )
  // ---- M 0.9.0 step 9: the integrity-event bindings --------------------------
  //
  // Six separate refines rather than one, so a failure names the fact it broke.
  // Each is a different claim, and four of them exist because an event is
  // designed to be EXTRACTED and consumed on its own by a later adapter: it
  // carries copies of the report's identity and binding, and these are what make
  // a copy that cannot disagree.
  .refine((f) => f.integrity_events === undefined || f.source_contribution_sha256 !== undefined, {
    // Presence of the FIELD, not merely a non-empty array. `[]` is reachable on
    // a contribution-backed run with no change groups, and it still needs the
    // binding: a decision about change groups is meaningless without the
    // contribution those groups came from.
    message: "integrity_events requires source_contribution_sha256",
    path: ["integrity_events"],
  })
  .refine((f) => (f.integrity_events ?? []).every((e) => e.report_id === f.report_id), {
    message: "every integrity event's report_id must equal the enclosing report's",
    path: ["integrity_events"],
  })
  .refine(
    (f) =>
      (f.integrity_events ?? []).every(
        (e) => e.source_contribution_sha256 === f.source_contribution_sha256,
      ),
    {
      message:
        "every integrity event's source_contribution_sha256 must equal the enclosing report's",
      path: ["integrity_events"],
    },
  )
  .refine((f) => (f.integrity_events ?? []).every((e) => e.evaluated_at === f.written_at), {
    // One resolved timestamp per run. Two clock reads at second precision can
    // straddle a boundary, and this is what catches that rather than leaving it
    // to be noticed as a confusing timeline.
    message: "every integrity event's evaluated_at must equal the report's written_at",
    path: ["integrity_events"],
  })
  .refine(
    (f) => (f.integrity_events === undefined) === (f.authority_evaluation_binding === undefined),
    {
      // M 0.9.0 step 10b. The biconditional is what makes the three states of
      // `AuthorityEvaluationBindingSchema` exhaustive. `[]` events with a binding
      // is "evaluated, no subjects"; both absent is "no bound authority"; either
      // one alone is neither.
      message:
        "authority_evaluation_binding and integrity_events must both be present or both absent",
      path: ["authority_evaluation_binding"],
    },
  )
  .refine(
    (f) =>
      (f.integrity_events ?? []).every(
        (e) =>
          e.initial_authority_digest === f.authority_evaluation_binding?.initial_authority_digest,
      ),
    {
      // M 0.9.0 step 10b REPLACED the weaker form of this, which only asserted
      // the events agreed with EACH OTHER (`size <= 1`) because there was no
      // wrapper value to compare against. Comparing against the binding is
      // strictly stronger and also covers the zero-event case, which the old
      // form could not reach at all.
      message: "every integrity event's initial_authority_digest must equal the report's binding",
      path: ["integrity_events"],
    },
  )
  .refine(
    (f) =>
      (f.integrity_events ?? []).every(
        (e) => e.governing_scope_digest === f.authority_evaluation_binding?.governing_scope_digest,
      ),
    {
      // Presence included: a scope-less authority must leave it absent on both,
      // because an event claiming a governing scope the binding does not have
      // would describe an evaluation that did not happen.
      message:
        "every integrity event's governing_scope_digest must equal the report's binding, presence included",
      path: ["integrity_events"],
    },
  )
  .refine(
    (f) => {
      const waiverSequences = new Set(
        (f.authority_evaluation_binding?.applied_authority_events ?? [])
          .filter((e) => e.application === "ALLOW_ONCE")
          .map((e) => e.sequence),
      );
      return (f.integrity_events ?? []).every(
        (event) =>
          event.subject.kind !== "change_groups" ||
          event.subject.groups.every(
            (group) =>
              group.waived_by_sequence === undefined ||
              waiverSequences.has(group.waived_by_sequence),
          ),
      );
    },
    {
      // A waiver citing a sequence the report does not list as applied is
      // evidence pointing at nothing. The event cannot check this itself,
      // because the applied list lives here.
      //
      // M 0.9.0 step 12 STRENGTHENED this from "names an applied event" to
      // "names an applied ALLOW_ONCE". The weaker form was all the schema could
      // express while the applied list held no mode, and it accepted a group
      // citing an EXPAND_SESSION_SCOPE sequence as the record that waived it.
      // An expansion waives nothing, so that was evidence pointing at the wrong
      // record rather than at none.
      message: "every waived_by_sequence must name an applied ALLOW_ONCE event",
      path: ["integrity_events"],
    },
  )
  .refine(
    (f) => {
      const seen = new Set<string>();
      for (const event of f.integrity_events ?? []) {
        if (event.subject.kind !== "change_groups") continue;
        for (const group of event.subject.groups) {
          if (seen.has(group.change_group_id)) return false;
          seen.add(group.change_group_id);
        }
      }
      return true;
    },
    {
      // The partition, enforced by the SCHEMA and not only by the producer. A
      // group with two outcomes in one report is two contradictory statements
      // about one change. Budget events are additional and outside this rule,
      // because they decide nothing about the groups they name.
      message: "a change group id may appear in at most one change_groups integrity event",
      path: ["integrity_events"],
    },
  );
export type ReportFile = z.infer<typeof ReportFileSchema>;

// =============================================================================
// Any-version report reader (M 0.9.0 step 13)
// =============================================================================

/**
 * A report as a READER sees it, which may predate provenance.
 *
 * The only shape in which `rule_provenance` can be `null`, and it is reachable
 * exclusively through `ReportFileAnyVersionSchema`. The writer schema requires
 * an array, so no 1.1 producer can emit legacy provenance, and a consumer that
 * sees `null` knows it is holding a pre-0.9.0 artifact rather than a report
 * whose rules were somehow unknown.
 */
export type NormalizedReportFile = Omit<ReportFile, "rule_provenance" | "task_provenance"> & {
  readonly rule_provenance: RuleProvenance | null;
  /**
   * `null` on a legacy 1.0 report, and ONLY there (M 0.9.0 step 12).
   *
   * A 1.0 report may well carry a `report.task`, and nothing in it records
   * whether that string was the session's intent or a `check --task` argument.
   * That is precisely the ambiguity the field removes, so the legacy branch
   * must say "unknown" rather than guess. `{ source: "none" }` would be a
   * fabrication on exactly the reports that have a task.
   */
  readonly task_provenance: TaskProvenance | null;
};

/** The 1.0 wrapper: identical but for the version literal and no provenance. */
const ReportFileSchema1_0 = z
  .strictObject({
    schema_version: z.literal(REPORT_FILE_SCHEMA_VERSION_1_0),
    kind: ReportFileKindSchema,
    report_id: nonBlankString,
    since_kind: SinceKindSchema,
    since_ref: nonBlankString,
    since_resolved_sha: nonBlankString,
    source_contribution_sha256: z.hash("sha256").optional(),
    staged_only: z.literal(true).optional(),
    written_at: z.iso.datetime({ offset: true, precision: 0 }),
    report: SessionReportSchema,
  })
  .refine((f) => f.kind !== "session_bound" || SESSION_ID_REGEX.test(f.report_id), {
    message: "session_bound report_id must be a sess_<26-char Crockford ULID>",
    path: ["report_id"],
  });

/**
 * Reader for a report of ANY supported wrapper version, normalized to the
 * current one.
 *
 * Use this wherever the artifact may predate the running VibeRevert, which in
 * practice means anything loaded from disk. A PRODUCER, and any read-back of our
 * own fresh write, must use `ReportFileSchema` and stay strict on 1.1: accepting
 * 1.0 there would let a writer silently emit a report with no provenance.
 *
 * 1.1 is tried first, so the common case does not pay for the legacy branch and
 * a valid 1.1 report can never be reported as a malformed 1.0 one.
 *
 * The 1.0 branch deliberately does NOT restate the 1.1 cross-field refinements
 * beyond the one that guards `report_id`. A 1.0 report on disk already satisfied
 * them when it was written, and a second copy of those rules could drift from
 * the first.
 */
export const ReportFileAnyVersionSchema = z.union([
  ReportFileSchema,
  ReportFileSchema1_0.transform(
    (f): NormalizedReportFile => ({
      ...f,
      schema_version: REPORT_FILE_SCHEMA_VERSION,
      // Not `[]`. An empty array means "this report has no findings", and
      // conflating the two would make a legacy report indistinguishable from a
      // clean one.
      rule_provenance: null,
      // Not `{ source: "none" }`, for the same class of reason: a 1.0 report
      // carrying a task would then claim no task came from anywhere.
      task_provenance: null,
    }),
  ),
]);

// =============================================================================
// ReceiptFile (strict; M D on-disk wrapper for a rollback receipt artifact)
//
// Per D69 in the M D plan. One schema covers BOTH `mode: "dry_run"` and
// `mode: "apply"`; the storage path differs per D68:
//   - apply    →  .viberevert/sessions/<sess>/rollback-receipt.json
//   - dry_run  →  .viberevert/sessions/<sess>/rollback-dry-run-receipt.json
// The split prevents dry-run from overwriting the apply audit record
// (which would break D70's re-apply refusal).
//
// **M 0.8.0 note:** this artifact describes WHOLE-TREE rollback and is
// deliberately untouched by selective rollback, which has its own artifact in
// ./selective-rollback-receipt.js with its own version axis. The two share no
// outcome vocabulary because they share no algorithm.
//
// 10 refines enforced:
//   1-3. ULID format (rb_/sess_/cp_<26-char Crockford>)
//   4.   mode ↔ pre_rollback_checkpoint_id coupling
//   5.   active_session_warning only valid in dry_run mode
//   6.   D61b: un_ended_session_warning ↔ dirty_tree_check coupling;
//        forced=true required only for apply mode (decoupled from dry-run)
//   7.   forced_unrelated_dirty_paths is non-empty only when --apply --force
//        overrode unrelated dirt AND the dirty-tree check actually ran
//   8.   skipped_unrelated_dirt results valid only in dry_run mode
//   9.   pre_rollback_checkpoint_id, when non-null, is a real cp_<ULID>
//  10.   forced=true valid only in apply mode (keeps `forced: true`
//        semantically clean: always means "destructive operation
//        acknowledged real safety risk")
//
// `out_of_scope_notice` is a locked LITERAL — every receipt carries the
// exact same text. Code referencing it (renderer, this schema,
// docs/rollback-contract.md) MUST stay in sync.
// =============================================================================

export const RECEIPT_FILE_SCHEMA_VERSION = "1.0" as const;
export type ReceiptFileSchemaVersion = typeof RECEIPT_FILE_SCHEMA_VERSION;

/**
 * Locked literal text per D62. The exact string the receipt's
 * `out_of_scope_notice` field MUST contain. Reproduced verbatim in
 * `docs/rollback-contract.md` (in the "Out-of-scope boundary" section)
 * and in `@viberevert/reporters`'s human renderer. All three locations
 * MUST stay byte-identical.
 *
 * Also carried by the M 0.8.0 selective rollback receipt: selective restore
 * does not suddenly reverse database migrations, deployments, or published
 * packages, so omitting the warning from the newer artifact would be a
 * regression in candor.
 */
export const ROLLBACK_OUT_OF_SCOPE_NOTICE =
  "Vibe-revert restores tracked file content, untracked file content, and the git index. It does NOT restore: database schemas/data, deployed artifacts, package registry publishes (npm/pypi/etc.), external API state, environment variable mutations in the parent shell, OS-level state outside the repo, or any process-side effects. Recover those manually." as const;

export const RollbackModeSchema = z.enum(["dry_run", "apply"]);
export type RollbackMode = z.infer<typeof RollbackModeSchema>;

/**
 * Outcome of the D61 dirty-tree check.
 *   - "performed"               : the comparison ran (snapshot was present)
 *   - "skipped_no_after_state"  : snapshot was missing; check was skipped per D61b
 */
export const DirtyTreeCheckOutcomeSchema = z.enum(["performed", "skipped_no_after_state"]);
export type DirtyTreeCheckOutcome = z.infer<typeof DirtyTreeCheckOutcomeSchema>;

/**
 * Per-file outcome classifier for receipt `results[]` entries.
 *
 * `skipped_unrelated_dirt` is DRY-RUN ONLY — surfaces paths that `--apply`
 * would refuse on (per D61). In apply mode, unrelated dirt is either
 * refused (no receipt written) or accepted via `--force` and recorded in
 * the receipt's `forced_unrelated_dirty_paths` field instead.
 */
export const RollbackFileOutcomeSchema = z.enum([
  "tracked_restored",
  "untracked_restored",
  "untracked_deleted",
  "skipped_excluded",
  "skipped_unchanged",
  "skipped_unrelated_dirt",
  "failed",
]);
export type RollbackFileOutcome = z.infer<typeof RollbackFileOutcomeSchema>;

export const RollbackFileResultSchema = z.strictObject({
  path: nonBlankString,
  outcome: RollbackFileOutcomeSchema,
  reason: nonBlankString.optional(),
});
export type RollbackFileResult = z.infer<typeof RollbackFileResultSchema>;

/**
 * Per-failure record for receipt `failures[]` entries. `error_code` maps
 * each of `restoreCheckpoint`'s typed errors (M B) to a stable string:
 *   - head_mismatch          : RestoreHeadMismatchError
 *   - exclude_drift          : RestoreExcludeDriftError
 *   - extraction_conflict    : RestoreExtractionConflictError
 *   - tracked_dirty_parity   : RestoreTrackedDirtyParityError
 *   - verification           : RestoreVerificationError
 *   - internal               : anything else (unmapped error)
 */
export const RollbackFailureSchema = z.strictObject({
  error_code: z.enum([
    "head_mismatch",
    "exclude_drift",
    "extraction_conflict",
    "tracked_dirty_parity",
    "verification",
    "internal",
  ]),
  message: nonBlankString,
  // sortedUniquePathArray (from ./atoms.js) enforces both sorted-unique
  // ordering AND safeStoredRelativePath canonicality (forward slashes, no
  // leading/trailing slash, no '.'/'..'). Protects A9 byte stability of the
  // persisted receipt AND catches producer bugs that pass non-canonical path
  // strings.
  affected_paths: sortedUniquePathArray.default([]),
});
export type RollbackFailure = z.infer<typeof RollbackFailureSchema>;

export const ReceiptFileSchema = z
  .strictObject({
    schema_version: z.literal(RECEIPT_FILE_SCHEMA_VERSION),
    rollback_id: nonBlankString,
    session_id: nonBlankString,
    checkpoint_id: nonBlankString,
    mode: RollbackModeSchema,
    forced: z.boolean(),
    written_at: z.iso.datetime({ offset: true, precision: 0 }),
    pre_rollback_checkpoint_id: nonBlankString.nullable(),
    results: z.array(RollbackFileResultSchema).default([]),
    failures: z.array(RollbackFailureSchema).default([]),
    // sortedUniquePathArray: sorted-unique + path-canonical (see RollbackFailureSchema for rationale).
    forced_unrelated_dirty_paths: sortedUniquePathArray.default([]),
    dirty_tree_check: DirtyTreeCheckOutcomeSchema,
    out_of_scope_notice: z.literal(ROLLBACK_OUT_OF_SCOPE_NOTICE),
    active_session_warning: z.literal(true).optional(),
    un_ended_session_warning: z.literal(true).optional(),
  })
  // (1) rollback_id must be a real rb_<26-char Crockford ULID>.
  .refine((r) => ROLLBACK_ID_REGEX.test(r.rollback_id), {
    message: "rollback_id must be a rb_<26-char Crockford ULID>",
    path: ["rollback_id"],
  })
  // (2) session_id must be a real sess_<26-char Crockford ULID>.
  .refine((r) => SESSION_ID_REGEX.test(r.session_id), {
    message: "session_id must be a sess_<26-char Crockford ULID>",
    path: ["session_id"],
  })
  // (3) checkpoint_id must be a real cp_<26-char Crockford ULID>.
  .refine((r) => CHECKPOINT_ID_REGEX.test(r.checkpoint_id), {
    message: "checkpoint_id must be a cp_<26-char Crockford ULID>",
    path: ["checkpoint_id"],
  })
  // (4) apply mode requires a pre-rollback checkpoint (D65); dry-run
  //     requires null. Schema enforces what D68's storage-path split
  //     assumes about presence-vs-absence.
  .refine((r) => (r.mode === "apply") === (r.pre_rollback_checkpoint_id !== null), {
    message: "pre_rollback_checkpoint_id must be set iff mode === 'apply'",
    path: ["pre_rollback_checkpoint_id"],
  })
  // (9) pre_rollback_checkpoint_id, when non-null, must be a real
  //     cp_<26-char Crockford ULID>. Prevents producer bugs from writing
  //     "lol" or similar into a field meant to be a recovery handle.
  .refine(
    (r) =>
      r.pre_rollback_checkpoint_id === null ||
      CHECKPOINT_ID_REGEX.test(r.pre_rollback_checkpoint_id),
    {
      message: "pre_rollback_checkpoint_id must be null or a cp_<26-char Crockford ULID>",
      path: ["pre_rollback_checkpoint_id"],
    },
  )
  // (5) active_session_warning is informational; only valid in dry-run.
  //     Apply refuses on active session (D63), so an apply receipt with
  //     this flag set is a producer bug.
  .refine((r) => r.active_session_warning !== true || r.mode === "dry_run", {
    message: "active_session_warning is valid only in dry_run mode",
    path: ["active_session_warning"],
  })
  // (6) D61b coupling: un_ended_session_warning ↔ dirty_tree_check.
  //     forced=true required ONLY for apply mode (the escape-hatch case);
  //     dry-run on un-ended session has forced=false but still records
  //     the warning + skipped marker (informational).
  .refine(
    (r) => {
      if (r.dirty_tree_check === "skipped_no_after_state") {
        if (r.un_ended_session_warning !== true) return false;
        if (r.mode === "apply" && r.forced !== true) return false;
      }
      if (r.un_ended_session_warning === true) {
        return r.dirty_tree_check === "skipped_no_after_state";
      }
      return true;
    },
    {
      message:
        "un_ended_session_warning ↔ dirty_tree_check='skipped_no_after_state' must be coupled; forced=true required only for apply mode (D61b)",
      path: ["un_ended_session_warning"],
    },
  )
  // (7) forced_unrelated_dirty_paths audit field: non-empty only when
  //     --apply --force overrode unrelated dirt AND the dirty-tree check
  //     actually ran. D61b's skipped branch never populates this field.
  .refine(
    (r) => {
      if (r.forced_unrelated_dirty_paths.length === 0) return true;
      if (r.mode !== "apply") return false;
      if (r.forced !== true) return false;
      if (r.dirty_tree_check !== "performed") return false;
      return true;
    },
    {
      message:
        "forced_unrelated_dirty_paths is non-empty only when mode='apply' AND forced=true AND dirty_tree_check='performed'",
      path: ["forced_unrelated_dirty_paths"],
    },
  )
  // (8) skipped_unrelated_dirt outcome is dry-run-only. In apply mode,
  //     unrelated dirt is recorded in forced_unrelated_dirty_paths (the
  //     audit field), NOT in results[].
  .refine(
    (r) =>
      r.mode === "dry_run" ||
      r.results.every((result) => result.outcome !== "skipped_unrelated_dirt"),
    {
      message: "skipped_unrelated_dirt results are valid only in dry_run mode",
      path: ["results"],
    },
  )
  // (10) forced=true is valid only in apply mode. The CLI rejects --force
  //      without --apply (D61b), and the persisted artifact schema rejects
  //      the same impossible state so `forced: true` stays semantically
  //      clean across all readers (always means "destructive operation
  //      acknowledged real safety risk").
  .refine((r) => r.mode === "apply" || r.forced === false, {
    message: "forced=true is valid only in apply mode",
    path: ["forced"],
  });
export type ReceiptFile = z.infer<typeof ReceiptFileSchema>;
