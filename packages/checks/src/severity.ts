// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Severity-ordering + finding post-processing helpers.
//
// Re-exports `compareLevel` from @viberevert/session-format as the single
// source of truth for `low < medium < high < critical` ordering (D25). Adds
// the engine's D40 post-process pipeline: `clusterFindings` (deduplicate into
// candidates, PLAN every cap and reservation over those candidates, then
// materialize) and `sortFindings` (deterministic byte-stable ordering).
//
// M 0.9.0 step 13 correction: the four sequential passes are GONE. Each one
// used to consume the previous pass's output, which let a synthetic summary
// become an input to a later cap. See the planning section below for the
// defect that produced, and for why summaries are now outputs only.
//
// All functions are PURE and SYNCHRONOUS per D29. NO schema validation
// here — clustering is pure transformation; the engine (engine.ts)
// validates raw check outputs AND final clustered summaries before
// returning, keeping clustering decoupled from zod.
//
// D40 LOCKED COUNTS (mirrored from the M C plan, NOT reverse-engineered):
//   - Per-category: ≤30 (29 individual + 1 summary). Schema cap = 40 (10 headroom).
//   - Low: ≤20 (19 individual + 1 summary). Schema cap = 20 (0 headroom — exact match).
//   - Total: ≤90 (89 individual + 1 summary). Schema cap = 100 (10 headroom).
//
// Cluster summaries carry `category: "summary"` (NOT a registered toggle
// key, NOT in CHECKS_TOGGLE_MAP). Their evidence is EvidenceSchema-compliant
// with each entry carrying both `detail` and (where file context exists) `file`.
//
// Persisted user-facing strings (CheckResult.title / message / evidence.detail /
// recommendation) use product-facing language ("summarized", not "clustered",
// no internal decision references). Internal jargon stays in comments and
// machine identifiers like `cluster.<category>-tail`.
//
// =============================================================================
// The machine path set is never lost here (M 0.8.0 step 6)
// =============================================================================
//
// This module operates on `DetectorResult` — findings that already carry a
// complete `affected_paths` but no `finding_id`. That is not incidental: this
// pipeline both DISCARDS findings (dedup, the three cap passes) and SYNTHESIZES
// new ones (cluster summaries), so it is exactly where a machine path set would
// silently go missing.
//
// Two rules therefore hold throughout:
//
//   - When duplicates collapse, the survivor carries the UNION of both path
//     sets. Winner selection is about level and order; it must never decide
//     whose paths survive.
//   - When a summary absorbs members, it carries the UNION of every absorbed
//     member's paths, UNCAPPED. `evidence` remains capped presentation data.
//     This is what makes "already captured in the summary" literally true for
//     the machine field, which in turn is what makes the cap passes safe.
//
// `affected_paths` participates in the normative `finding_id` derivation, so
// identity CANNOT be assigned before this pipeline finishes — an id minted
// earlier would name a path set that clustering then changed. The engine
// assigns ids after these passes; this module never sees a report identity.
//
// **`clusterFindings` deliberately no longer accepts `CheckResult`.** On the
// persisted type `affected_paths` is optional, and a summary built from
// findings that may lack it could only invent paths, fall back to evidence, or
// emit a machine-incomplete summary. All three defeat step 6, so the narrower
// parameter type is the honest boundary rather than a compatibility overload.

import { compareLevel } from "@viberevert/session-format";
import type { Confidence, DetectorResult, Evidence, RiskLevel } from "./types.js";

// Re-export compareLevel so checks-internal code (engine.ts, classifier
// modules) can pull it from here instead of crossing the package boundary
// repeatedly. Single import surface per the M C plan's D25 + D29 spirit.
export { compareLevel };

const CONFIDENCE_RANK: Readonly<Record<Confidence, number>> = {
  low: 0,
  medium: 1,
  high: 2,
};

/**
 * The ONE confidence ordering, in the same form as `compareLevel`.
 *
 * M 0.9.0, with identity coalescing. Merging two findings that share a
 * persisted identity has to merge their confidence, and an inline comparison
 * at that one call site is how a second, disagreeing ordering starts.
 *
 * It lives here rather than beside `compareLevel` in `@viberevert/session-format`
 * deliberately. That module's header records that `risk-level.ts` was extracted
 * FROM `schemas.ts` to break a real module cycle, and `ConfidenceSchema` is
 * still in `schemas.ts`, so putting this there would add an edge back across
 * the boundary that extraction exists to keep clear. `@viberevert/checks` is
 * the only consumer today; a second one moves this next to `compareLevel`,
 * which is cheap precisely because there is one definition to move.
 */
export function compareConfidence(a: Confidence, b: Confidence): -1 | 0 | 1 {
  const ra = CONFIDENCE_RANK[a];
  const rb = CONFIDENCE_RANK[b];
  if (ra < rb) return -1;
  if (ra > rb) return 1;
  return 0;
}

/** D40 per-category cap: hard limit INCLUDING the summary entry. */
export const CLUSTER_CAP_PER_CATEGORY = 30 as const;
/** D40 low-finding global cap: hard limit INCLUDING the summary entry. */
export const CLUSTER_CAP_LOW = 20 as const;
/** D40 total findings cap: hard limit INCLUDING the summary entry. */
export const CLUSTER_CAP_TOTAL = 90 as const;

/**
 * Maximum number of representative file-evidence entries a cluster summary
 * carries IN ADDITION to the descriptive `evidence[0]` "+N more" entry.
 * Locked at 10 per D40. Cluster summary's `evidence` array therefore has at
 * most 11 entries: `evidence[0]` is the "+N more" summary and
 * `evidence[1..10]` are representative file paths from the dropped set.
 *
 * This caps PRESENTATION only. `affected_paths` is uncapped.
 */
const CLUSTER_EVIDENCE_FILE_CAP = 10 as const;

/**
 * D40 cluster-summary recommendation length cap (chars). The summary's
 * `recommendation` is the deterministic concatenation of the first 3
 * distinct recommendations from the clustered set (sorted by
 * `[level desc, id asc]`) joined with `"; "`, then truncated to this length
 * with trailing `"…"` if exceeded.
 */
const CLUSTER_RECOMMENDATION_CAP = 280 as const;

/**
 * Canonical union of path sets already known to be canonical.
 *
 * Raw detector findings have passed `DetectorResultSchema` before entering
 * this pipeline. Synthetic summaries produced inside this module get their
 * path sets from this same helper, so later cap passes preserve the invariant
 * without requiring an intermediate schema parse. Merging, deduping, and
 * sorting therefore produces a value satisfying `sortedUniquePathArray`.
 *
 * This helper deliberately does not repair or normalize individual paths:
 * detector/schema boundaries own path canonicalization; this layer only
 * preserves it while combining sets.
 */
function unionAffectedPaths(sets: Iterable<readonly string[]>): string[] {
  const merged = new Set<string>();
  for (const set of sets) {
    for (const path of set) merged.add(path);
  }
  return [...merged].sort();
}

/**
 * The minimal shape the D40 comparator reads. Kept private and structural so
 * `sortFindings` works at EITHER lifecycle stage: sorting has no semantic
 * dependence on `affected_paths`, so narrowing it to `DetectorResult` would
 * break legacy `CheckResult` callers for no benefit.
 */
type SortableFinding = {
  readonly level: RiskLevel;
  readonly category: string;
  readonly id: string;
  readonly evidence: readonly Evidence[];
};

/**
 * Comparator for finding ordering. The locked sort key is
 * `[level desc, category asc, id asc, file asc, line asc]` (D40).
 *
 * Substitutions for undefined fields (applied in the comparator ONLY; the
 * persisted findings remain unchanged):
 *   - missing `evidence[0].line` → 0 (sorts before any numbered line)
 *   - missing `evidence[0].file` → "" (sorts before any path)
 *
 * Guarantees byte-stable ordering across runs.
 */
function compareFindings(a: SortableFinding, b: SortableFinding): number {
  // level DESC
  const cl = -compareLevel(a.level, b.level);
  if (cl !== 0) return cl;
  // category ASC
  if (a.category < b.category) return -1;
  if (a.category > b.category) return 1;
  // id ASC
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  // file ASC (evidence[0].file)
  const af = a.evidence[0]?.file ?? "";
  const bf = b.evidence[0]?.file ?? "";
  if (af < bf) return -1;
  if (af > bf) return 1;
  // line ASC (evidence[0].line)
  const al = a.evidence[0]?.line ?? 0;
  const bl = b.evidence[0]?.line ?? 0;
  return al - bl;
}

/**
 * Returns a new array of findings sorted by the locked D40 key. Stable
 * (uses Array.prototype.sort which is stable per ES2019). Input is not
 * mutated.
 *
 * Generic over the element type so the concrete input subtype survives into
 * the return: a `DetectorResult[]` caller gets `DetectorResult[]` back, and a
 * legacy `CheckResult[]` caller is not forced through the stricter shape.
 */
export function sortFindings<T extends SortableFinding>(findings: readonly T[]): T[] {
  return [...findings].sort(compareFindings);
}

// =============================================================================
// clusterFindings: shared primitives
// =============================================================================
//
// Everything below here is used by the planned pipeline further down. The
// dedup key, the summary builder and the cap constants are unchanged from the
// four-pass implementation; only the ORDER they are applied in changed.

/** Identity-based dedup key per D40. */
type DedupKey = string;

/**
 * The D40 identity key: `(id, category, evidence[0].file/.line/.detail)`.
 *
 * Per D40 lock, this does NOT collapse distinct findings from the same check
 * on the same file. Multiple legitimately distinct findings (path-classifier
 * emitting via `path-classifier.<rule.id>` namespacing, secrets emitting per
 * occurrence) all survive, because their `id` or `evidence[0].detail` differs.
 *
 * M 0.8.0 step 6: the key is deliberately unchanged. Adding `affected_paths`
 * to it would redefine what "the same finding" means and could move finding
 * counts, cap behavior and presentation. The survivor absorbs the union of
 * both path sets instead, so the established identity notion is preserved
 * while the machine-complete set is not destroyed.
 */
function dedupKey(r: DetectorResult): DedupKey {
  const e = r.evidence[0];
  const file = e?.file ?? "";
  const line = e?.line ?? 0;
  const detail = e?.detail ?? "";

  // JSON tuple encoding avoids delimiter-collision footguns if any string
  // field contains a separator-like control character.
  return JSON.stringify([r.id, r.category, file, line, detail]);
}

/**
 * Builds a cluster-summary DetectorResult per D40's locked rules.
 *
 * `clusterId`: e.g., `"cluster.payments-tail"`, `"cluster.low-tail"`,
 * `"cluster.tail"`.
 * `clustered`: the dropped findings being summarized. MUST be non-empty.
 */
function buildClusterSummary(
  clusterId: string,
  clustered: readonly DetectorResult[],
): DetectorResult {
  if (clustered.length === 0) {
    // Defensive — never called with empty per the callers below.
    throw new Error(`buildClusterSummary: clustered must be non-empty for ${clusterId}`);
  }

  // Level: cluster.low-tail is "low" by definition; others = max via compareLevel.
  let level: RiskLevel;
  if (clusterId === "cluster.low-tail") {
    level = "low";
  } else {
    level = clustered.reduce<RiskLevel>(
      (acc, f) => (compareLevel(f.level, acc) > 0 ? f.level : acc),
      "low",
    );
  }

  // Recommendation: required if level ∈ {high, critical} per M B
  // CheckResultSchema refine. Per D40: concatenate first 3 distinct
  // recommendations from clustered findings (sorted by [level desc, id asc])
  // joined with "; ", capped at CLUSTER_RECOMMENDATION_CAP chars with trailing
  // "…" if exceeded. For low/medium: omitted by default.
  let recommendation: string | undefined;
  if (level === "high" || level === "critical") {
    const candidates = [...clustered]
      .filter(
        (f): f is DetectorResult & { recommendation: string } =>
          typeof f.recommendation === "string" && f.recommendation.length > 0,
      )
      .sort((a, b) => {
        const cl = -compareLevel(a.level, b.level);
        if (cl !== 0) return cl;
        if (a.id < b.id) return -1;
        if (a.id > b.id) return 1;
        return 0;
      });
    const seenRec = new Set<string>();
    const distinct: string[] = [];
    for (const c of candidates) {
      if (!seenRec.has(c.recommendation)) {
        seenRec.add(c.recommendation);
        distinct.push(c.recommendation);
        if (distinct.length === 3) break;
      }
    }
    // Fallback if no clustered finding carries a recommendation (shouldn't
    // happen because high/critical findings MUST carry recommendations per
    // M B refine, but be defensive so the schema doesn't reject the
    // cluster summary itself):
    const joined =
      distinct.length > 0
        ? distinct.join("; ")
        : "Review the summarized high-risk findings before proceeding.";
    recommendation =
      joined.length > CLUSTER_RECOMMENDATION_CAP
        ? `${joined.slice(0, CLUSTER_RECOMMENDATION_CAP - 1)}…`
        : joined;
  }

  // Evidence: paths sorted ASCII-asc, deduped, capped to
  // CLUSTER_EVIDENCE_FILE_CAP representative entries beyond the descriptive
  // "+N more" summary entry. Per D40 locked construction:
  //   evidence[0]:    { detail: "+N more findings summarized", file: <first dropped path> }
  //   evidence[1..N]: { detail: "representative summarized finding", file: <next paths> }
  //
  // Deliberately still sourced from members' `evidence[0].file`, NOT from
  // `affected_paths`. The two fields answer different questions, and changing
  // evidence provenance here would churn presentation without improving the
  // machine-completeness guarantee below.
  const pathsSet = new Set<string>();
  for (const f of clustered) {
    const file = f.evidence[0]?.file;
    if (typeof file === "string" && file.length > 0) pathsSet.add(file);
  }
  const paths = [...pathsSet].sort();
  const evidence: Evidence[] = [];
  if (paths.length === 0) {
    // No file context in any clustered finding (e.g., all
    // command-evidence findings). Schema requires evidence.min(1) and
    // EvidenceSchema.detail is nonBlankString; emit a single descriptive
    // entry without `file`.
    evidence.push({ detail: `+${clustered.length} more findings summarized` });
  } else {
    const first = paths[0] as string;
    evidence.push({ detail: `+${clustered.length} more findings summarized`, file: first });
    const rest = paths.slice(1, 1 + CLUSTER_EVIDENCE_FILE_CAP);
    for (const p of rest) {
      evidence.push({ detail: "representative summarized finding", file: p });
    }
  }

  // The COMPLETE union across every absorbed member, deliberately UNCAPPED.
  // If 47 dropped findings span 31 paths, all 31 appear here. Capping this
  // would make "machine-complete" false precisely where the most findings
  // were absorbed, and would break the promise the cap passes rely on: that
  // dropping an individual finding is safe because the summary still carries
  // its paths.
  const affectedPaths = unionAffectedPaths(clustered.map((f) => f.affected_paths));

  const result: DetectorResult = {
    id: clusterId,
    title: `${clustered.length} additional finding${clustered.length === 1 ? "" : "s"} summarized`,
    level,
    confidence: "high",
    category: "summary",
    message: `VibeRevert summarized ${clustered.length} additional finding${
      clustered.length === 1 ? "" : "s"
    } to keep this report readable. See evidence for representative file paths.`,
    evidence,
    affected_paths: affectedPaths,
    ...(recommendation !== undefined ? { recommendation } : {}),
  };
  return result;
}

// =============================================================================
// The two finding streams (M 0.9.0 step 13 correction)
// =============================================================================
//
// Clustering is a PRESENTATION and noise-budget transform. It must never
// change, hide, combine or manufacture authoritative policy evidence, because
// otherwise a policy outcome could depend on whether a report happened to
// cross a noise threshold.
//
// So the two streams are type-distinct wrappers rather than two interchangeable
// arrays. The evaluator accepts only `RawFindingSet`; the report writer accepts
// only `ReportFindingSet`. A future refactor that swapped them is a type error,
// and the `kind` discriminant makes it detectable at runtime too.

/** Pre-clustering findings. The ONLY stream authoritative evaluation may read. */
export interface RawFindingSet<TFinding = DetectorResult> {
  readonly kind: "raw";
  readonly findings: readonly TFinding[];
}

/** Post-clustering findings, for persisted and human output only. */
export interface ReportFindingSet<TFinding = DetectorResult> {
  readonly kind: "report";
  readonly findings: readonly TFinding[];
}

/**
 * The clustering derivation's own version, separate from any detector rule
 * version.
 *
 * Without it, a change to clustering semantics would be invisible in a
 * persisted report: the rule versions of the summarized members would be
 * unchanged while the meaning of the summary that cites them had moved.
 */
export const DERIVATION_VERSION = 1 as const;

/** The reserved synthetic namespace. Only this stage may produce these ids. */
export const SYNTHETIC_CLUSTER_PREFIX = "cluster";

/** Whether a rule id belongs to the reserved synthetic namespace. */
export function isClusterRuleId(ruleId: string): boolean {
  return ruleId === SYNTHETIC_CLUSTER_PREFIX || ruleId.startsWith(`${SYNTHETIC_CLUSTER_PREFIX}.`);
}

const LOW_TAIL_ID = "cluster.low-tail";
const TOTAL_TAIL_ID = "cluster.tail";
const RESERVED_SUMMARY_IDS: readonly string[] = [LOW_TAIL_ID, TOTAL_TAIL_ID];

/**
 * One rule that contributed members to a summary, with how many.
 *
 * `finding_count` counts POST-DEDUPLICATION candidates, because candidates are
 * what the noise budget operates on. Raw-to-candidate completeness is a
 * separate partition with its own assertion.
 */
export interface DerivationSource {
  readonly rule_id: string;
  readonly finding_count: number;
}

/**
 * The complete, structural binding of one summary to the rules it derived from.
 *
 * Never parsed from the summary's message or evidence prose: it is built from
 * the member candidates themselves while the plan is still in memory.
 */
export interface SummaryDerivation {
  readonly summary_rule_id: string;
  readonly derivation_version: number;
  /** Post-dedup candidates absorbed. Equals the sum of source counts. */
  readonly member_count: number;
  /** Non-empty, sorted by rule_id, deduplicated. */
  readonly sources: readonly DerivationSource[];
}

/** Both streams plus the bindings between them. */
export interface ClusteringOutcome {
  readonly raw_results: RawFindingSet;
  readonly report_results: ReportFindingSet;
  readonly derivations: readonly SummaryDerivation[];
  /** Post-dedup candidate count, for the raw-to-candidate partition check. */
  readonly candidate_count: number;
}

// =============================================================================
// Planned clustering: summaries are OUTPUTS ONLY
// =============================================================================
//
// The previous implementation ran four passes in sequence, each consuming the
// previous pass's output. That let a summary become an input to a later cap,
// and it did: with 35 distinct low findings in one category, the per-category
// summary over 6 members was absorbed into `cluster.low-tail`, which then
// carried 16 paths (10 individuals plus the absorbed summary's 6). Six findings
// were members of two summaries, so no completeness assertion could have held.
//
// Worse, that absorption was LOAD-BEARING. `ReportFileSchema` refines the low
// count over ALL results including summaries, and a low-level summary that
// could not be dropped would have pushed the count past the cap. So "never
// absorb a summary" cannot stand alone: capacity has to be RESERVED for the
// summaries that will exist.
//
// Hence planning before materialization, in six steps:
//
//   1. the raw stream is preserved, untouched;
//   2. raw findings are deduplicated into CANDIDATES that retain how many raw
//      findings merged into each;
//   3. every cap and every required summary reservation is computed over
//      candidates;
//   4. summary slots are allocated BEFORE individual slots;
//   5. every candidate is assigned exactly one terminal output;
//   6. findings and summaries are materialized only after planning finishes.
//
// Two partitions follow, and both are asserted rather than assumed:
// raw -> candidates, and candidates -> terminal outputs, where every candidate
// terminates exactly once as a retained finding or as a member of exactly one
// summary.
//
// WHAT IS LOST, stated plainly: detailed individual presentation is
// intentionally compressed. Paths, counts and rule provenance are preserved;
// the absorbed findings' own titles, messages and evidence are not. And because
// summary capacity is now reserved rather than reclaimed by absorption, a
// report at the caps keeps one or two FEWER individual low findings visible
// than the previous implementation did. That is the approved cost of the
// correction.

/** A post-dedup candidate, carrying its raw membership count. */
interface Candidate {
  readonly finding: DetectorResult;
  /** How many raw findings merged into this candidate. At least 1. */
  readonly rawCount: number;
}

/** The terminal assignment of every candidate, before materialization. */
interface ClusterPlan {
  readonly individuals: readonly Candidate[];
  /** Summary id to its member candidates. Non-empty values only. */
  readonly summaries: ReadonlyMap<string, readonly Candidate[]>;
}

function sortCandidates(candidates: readonly Candidate[]): Candidate[] {
  // One comparator, the same `compareFindings` individual findings use, applied
  // to the inner finding so priority order cannot drift between the two.
  return [...candidates].sort((a, b) => compareFindings(a.finding, b.finding));
}

/**
 * Partition 1: raw findings to candidates.
 *
 * A merge constructs a new object and never mutates either input, so the raw
 * stream stays byte-identical. `rawCount` is what makes the raw-to-candidate
 * partition checkable: the counts sum to the raw length exactly.
 */
function dedupToCandidates(findings: readonly DetectorResult[]): Candidate[] {
  const seen = new Map<DedupKey, Candidate>();
  for (const f of findings) {
    const key = dedupKey(f);
    const prev = seen.get(key);
    if (prev === undefined) {
      seen.set(key, { finding: f, rawCount: 1 });
      continue;
    }
    const mergedPaths = unionAffectedPaths([prev.finding.affected_paths, f.affected_paths]);
    const winner = compareLevel(f.level, prev.finding.level) > 0 ? f : prev.finding;
    seen.set(key, {
      finding: { ...winner, affected_paths: mergedPaths },
      rawCount: prev.rawCount + 1,
    });
  }
  return [...seen.values()];
}

/**
 * The level a planned summary will have, computed without materializing it.
 *
 * Mirrors `buildClusterSummary` exactly: `cluster.low-tail` is low by
 * definition and everything else takes the maximum of its members. Planning
 * needs this because the low cap counts summaries, so their levels decide how
 * many slots remain.
 */
function plannedSummaryLevel(summaryId: string, members: readonly Candidate[]): RiskLevel {
  if (summaryId === LOW_TAIL_ID) {
    return "low";
  }
  return members.reduce<RiskLevel>(
    (acc, m) => (compareLevel(m.finding.level, acc) > 0 ? m.finding.level : acc),
    "low",
  );
}

/**
 * Dissolves planned summaries into a higher-level summary's member list, in
 * deterministic id order, until the remaining reserved summaries fit.
 *
 * This is the flattening rule, and it exists so a reserved summary can never
 * itself exceed a cap. Members go in as the ORIGINAL CANDIDATES, so nothing is
 * ever nested and no member is counted twice.
 */
function flattenUntilSlotsAvailable(
  summaries: Map<string, readonly Candidate[]>,
  eligibleIds: readonly string[],
  into: Candidate[],
  cap: number,
  reservedCount: () => number,
): void {
  for (const id of [...eligibleIds].sort()) {
    if (cap - reservedCount() - 1 >= 0) {
      return;
    }
    const members = summaries.get(id);
    if (members === undefined) {
      continue;
    }
    summaries.delete(id);
    into.push(...members);
  }
}

/** Reserves the low-tail slot, then fills the remaining low slots. */
function reserveLowSlots(
  individuals: readonly Candidate[],
  summaries: Map<string, readonly Candidate[]>,
): readonly Candidate[] {
  const lowIndividuals = individuals.filter((c) => c.finding.level === "low");
  const lowSummaryIds = [...summaries.keys()].filter(
    (id) => plannedSummaryLevel(id, summaries.get(id) ?? []) === "low",
  );
  if (lowIndividuals.length + lowSummaryIds.length <= CLUSTER_CAP_LOW) {
    return individuals;
  }

  const lowTailMembers: Candidate[] = [];
  flattenUntilSlotsAvailable(
    summaries,
    lowSummaryIds,
    lowTailMembers,
    CLUSTER_CAP_LOW,
    () =>
      [...summaries.keys()].filter(
        (id) => plannedSummaryLevel(id, summaries.get(id) ?? []) === "low",
      ).length,
  );

  const survivingLowSummaries = [...summaries.keys()].filter(
    (id) => plannedSummaryLevel(id, summaries.get(id) ?? []) === "low",
  ).length;
  const slots = Math.max(0, CLUSTER_CAP_LOW - survivingLowSummaries - 1);

  const sortedLows = sortCandidates(lowIndividuals);
  const keep = new Set(sortedLows.slice(0, slots));
  lowTailMembers.push(...sortedLows.slice(slots));
  if (lowTailMembers.length > 0) {
    summaries.set(LOW_TAIL_ID, lowTailMembers);
  }
  return individuals.filter((c) => c.finding.level !== "low" || keep.has(c));
}

/** Reserves the total-tail slot, then fills the remaining total slots. */
function reserveTotalSlots(
  individuals: readonly Candidate[],
  summaries: Map<string, readonly Candidate[]>,
): readonly Candidate[] {
  if (individuals.length + summaries.size <= CLUSTER_CAP_TOTAL) {
    return individuals;
  }

  const tailMembers: Candidate[] = [];
  flattenUntilSlotsAvailable(
    summaries,
    [...summaries.keys()],
    tailMembers,
    CLUSTER_CAP_TOTAL,
    () => summaries.size,
  );

  const slots = Math.max(0, CLUSTER_CAP_TOTAL - summaries.size - 1);
  const sorted = sortCandidates(individuals);
  tailMembers.push(...sorted.slice(slots));
  if (tailMembers.length > 0) {
    summaries.set(TOTAL_TAIL_ID, tailMembers);
  }
  return sorted.slice(0, slots);
}

/**
 * Partition 2: candidates to terminal outputs.
 *
 * Summaries are produced here and never read back as cap inputs, which is the
 * structural property the previous four-pass pipeline could not provide.
 */
function planClusters(candidates: readonly Candidate[]): ClusterPlan {
  const byCategory = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const arr = byCategory.get(c.finding.category);
    if (arr === undefined) {
      byCategory.set(c.finding.category, [c]);
    } else {
      arr.push(c);
    }
  }

  let individuals: readonly Candidate[] = [];
  const summaries = new Map<string, readonly Candidate[]>();
  const kept: Candidate[] = [];
  for (const category of [...byCategory.keys()].sort()) {
    const group = byCategory.get(category) ?? [];
    if (group.length <= CLUSTER_CAP_PER_CATEGORY) {
      kept.push(...group);
      continue;
    }
    const summaryId = `${SYNTHETIC_CLUSTER_PREFIX}.${category}-tail`;
    if (RESERVED_SUMMARY_IDS.includes(summaryId)) {
      // A category literally named `low` or named so that its tail id collides
      // with a reserved one would make two different summaries share an id,
      // and the derivation binding is keyed on that id.
      throw new Error(
        `category ${JSON.stringify(category)} produces the reserved summary id ${JSON.stringify(summaryId)}`,
      );
    }
    const sorted = sortCandidates(group);
    kept.push(...sorted.slice(0, CLUSTER_CAP_PER_CATEGORY - 1));
    summaries.set(summaryId, sorted.slice(CLUSTER_CAP_PER_CATEGORY - 1));
  }
  individuals = kept;
  individuals = reserveLowSlots(individuals, summaries);
  individuals = reserveTotalSlots(individuals, summaries);
  return { individuals, summaries };
}

/** Groups a summary's members into sorted, deduplicated, counted sources. */
function deriveSources(members: readonly Candidate[]): readonly DerivationSource[] {
  const counts = new Map<string, number>();
  for (const m of members) {
    counts.set(m.finding.id, (counts.get(m.finding.id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([rule_id, finding_count]) => ({ rule_id, finding_count }));
}

/**
 * Clusters findings into the two streams, with the bindings between them.
 *
 * Replaces the four-pass `clusterFindings`. The post-conditions below are
 * assertions rather than comments, because every one of them is a property the
 * previous implementation silently violated or could not express.
 */
export function clusterFindings(findings: readonly DetectorResult[]): ClusteringOutcome {
  const candidates = dedupToCandidates(findings);

  // Partition 1: raw -> candidates, exactly once each.
  const rawAccounted = candidates.reduce((sum, c) => sum + c.rawCount, 0);
  if (rawAccounted !== findings.length) {
    throw new Error(
      `clustering partition 1 broken: ${rawAccounted} raw findings accounted for, ${findings.length} supplied`,
    );
  }

  const plan = planClusters(candidates);

  // Partition 2: candidates -> terminal outputs, exactly once each.
  const terminals = new Set<Candidate>();
  let duplicated: Candidate | undefined;
  const claim = (c: Candidate): void => {
    if (terminals.has(c)) {
      duplicated = c;
    }
    terminals.add(c);
  };
  for (const c of plan.individuals) claim(c);
  for (const members of plan.summaries.values()) for (const c of members) claim(c);
  if (duplicated !== undefined) {
    throw new Error(
      `clustering partition 2 broken: candidate ${JSON.stringify(duplicated.finding.id)} terminates more than once`,
    );
  }
  if (terminals.size !== candidates.length) {
    throw new Error(
      `clustering partition 2 broken: ${terminals.size} candidates terminated, ${candidates.length} planned`,
    );
  }

  // Step 6: materialize only now.
  const summaryIds = [...plan.summaries.keys()].sort();
  const summaryFindings = summaryIds.map((id) =>
    buildClusterSummary(
      id,
      (plan.summaries.get(id) ?? []).map((c) => c.finding),
    ),
  );
  const reportFindings = [...plan.individuals.map((c) => c.finding), ...summaryFindings];

  const derivations: SummaryDerivation[] = summaryIds.map((id) => {
    const members = plan.summaries.get(id) ?? [];
    const sources = deriveSources(members);
    const summed = sources.reduce((sum, s) => sum + s.finding_count, 0);
    if (summed !== members.length) {
      throw new Error(
        `derivation for ${JSON.stringify(id)} is incomplete: sources sum to ${summed}, ${members.length} members`,
      );
    }
    if (sources.length === 0) {
      throw new Error(`derivation for ${JSON.stringify(id)} has no sources`);
    }
    return {
      summary_rule_id: id,
      derivation_version: DERIVATION_VERSION,
      member_count: members.length,
      sources,
    };
  });

  // No individual may carry a synthetic id: only this stage mints them.
  for (const c of plan.individuals) {
    if (isClusterRuleId(c.finding.id)) {
      throw new Error(
        `a detector emitted the reserved synthetic rule id ${JSON.stringify(c.finding.id)}`,
      );
    }
  }

  // The schema caps are refines on ReportFile, so a planning bug must throw
  // here rather than produce a report that cannot be written.
  const lowCount = reportFindings.filter((f) => f.level === "low").length;
  if (lowCount > CLUSTER_CAP_LOW) {
    throw new Error(`clustering left ${lowCount} low findings, cap is ${CLUSTER_CAP_LOW}`);
  }
  if (reportFindings.length > CLUSTER_CAP_TOTAL) {
    throw new Error(
      `clustering left ${reportFindings.length} findings, cap is ${CLUSTER_CAP_TOTAL}`,
    );
  }

  return {
    raw_results: { kind: "raw", findings },
    report_results: { kind: "report", findings: reportFindings },
    derivations,
    candidate_count: candidates.length,
  };
}
