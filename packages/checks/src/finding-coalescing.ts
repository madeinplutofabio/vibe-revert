// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Finding-identity normalization: at most ONE finding per persisted identity.
//
// M 0.9.0, prerequisite to step 8.
//
// =============================================================================
// The defect, which is a LIVE crash and not a theoretical one
// =============================================================================
//
// A persisted finding's identity is `deriveFindingId(report_id, rule_id,
// affected_paths)` and nothing else. `SessionReportSchema` refines those ids
// UNIQUE within a report, and that refine shipped in `0.8.0-beta.0`. So two
// findings sharing a rule id and a path set cannot both be written: the report
// fails its own schema and `viberevert check` throws.
//
// Three shipped detectors emit exactly that, and each was measured through
// `runChecks` in identity-bearing mode before this module was written:
//
//   two secrets in one file         -> 2 x `secrets.regex`
//   `postinstall` + `prepare`       -> 2 x `dependencies.install-script`
//   two `drop_table` lines          -> 2 x `migration.danger-term.rails.drop-table`
//
// Every one of the three carried a comment asserting the opposite, and the
// mistaken belief was identical in all three: that distinct EVIDENCE keeps the
// findings distinct. That is true of the D40 dedup key, which includes
// `evidence[0]`, and false of the persisted identity, which does not. Their
// tests asserted the per-occurrence shape AS INTENDED, so the suite was green
// while the report it implied could not be written.
//
// =============================================================================
// Why ONE engine stage rather than three detector fixes
// =============================================================================
//
// The identity rule is GLOBAL: it is defined by the persisted schema, not by
// any detector. Three local fixes would be three implementations of one
// invariant, and a fourth detector would be exposed again the day it lands.
// This stage is where the rule is enforced, and the registry-wide invariant in
// `test/finding-identity.test.ts` is what keeps it enforced for detectors that
// do not exist yet.
//
// It is NOT a noise budget. Two findings with one identity ARE one finding
// under this project's own definition, so coalescing them is normalization and
// clustering is compression. That distinction is why this runs BEFORE the
// raw/report stream split: "raw" means pre-clustering and
// POST-identity-normalization, and the authoritative stream the step 8
// evaluator reads is therefore well-formed with respect to identity rather
// than merely unclustered.
//
// =============================================================================
// What a merge may and may not decide
// =============================================================================
//
// `level` and `confidence` are MERGED, both upward. A file containing a
// high-confidence critical secret and a low-confidence medium one is a file
// with a high-confidence critical secret; taking the minimum would understate
// evidence the detector actually found.
//
// Everything else must AGREE, and a disagreement throws rather than being
// resolved:
//
//   - `category`, because choosing one would file the finding under a category
//     the other half of its evidence does not belong to;
//   - `title`, `message` and `recommendation`, because the alternative is
//     picking by input order, and an occurrence-specific message on a finding
//     that covers several occurrences is a false statement about the finding.
//
// The three detectors above were therefore made TEXT-STABLE in the same commit:
// occurrence-specific detail (the pattern label, the script key, the line
// number) moved into `evidence`, where it was already duplicated, and out of
// `message`, where it made one identity carry several texts. The renderers
// already print `Detail:` and `File:` beneath the message, so nothing a user
// could see was lost.
//
// `affected_paths` needs no merge rule: it is part of the key.

import { compareConfidence, compareLevel } from "./severity.js";
import type { Confidence, DetectorResult, Evidence } from "./types.js";

/**
 * Representative evidence entries a coalesced finding keeps.
 *
 * Mirrors the cluster summary's evidence discipline for the same reason: one
 * pathological file (a fixture with four hundred secret-shaped lines) must not
 * be able to inflate a persisted report. The overflow entry below states the
 * count that was dropped, so the cap never silently loses the fact that more
 * occurrences existed.
 */
export const COALESCED_EVIDENCE_CAP = 10;

/** Stable overflow text. Carries no file, so it cannot be mistaken for one. */
function overflowEvidence(dropped: number): Evidence {
  const word = dropped === 1 ? "occurrence" : "occurrences";
  return { detail: `+${dropped} more ${word} summarized` };
}

/**
 * The persisted identity, as a stable string.
 *
 * `affected_paths` is already sorted and deduplicated by
 * `DetectorResultSchema`, which every finding reaching this stage has passed,
 * so the key needs no second canonicalization. The JSON tuple encoding avoids
 * delimiter collisions, the same choice `dedupKey` makes in `severity.ts`.
 */
function identityKey(finding: DetectorResult): string {
  return JSON.stringify([finding.id, finding.affected_paths]);
}

function evidenceSortKey(e: Evidence): string {
  // Same substitution convention as `compareFindings`: absent file sorts
  // before any path, absent line before any numbered one.
  const line = String(e.line ?? 0).padStart(10, "0");
  return JSON.stringify([e.file ?? "", line, e.detail, e.command ?? ""]);
}

function mergeEvidence(entries: readonly Evidence[]): Evidence[] {
  const byKey = new Map<string, Evidence>();
  for (const entry of entries) {
    const key = evidenceSortKey(entry);
    if (!byKey.has(key)) {
      byKey.set(key, entry);
    }
  }
  const sorted = [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const kept = sorted.slice(0, COALESCED_EVIDENCE_CAP).map(([, entry]) => entry);
  const dropped = sorted.length - kept.length;
  return dropped > 0 ? [...kept, overflowEvidence(dropped)] : kept;
}

function describe(finding: DetectorResult): string {
  return `${finding.id} on ${JSON.stringify(finding.affected_paths)}`;
}

function requireAgreement(
  field: string,
  first: DetectorResult,
  next: DetectorResult,
  value: (f: DetectorResult) => string | undefined,
): void {
  const a = value(first);
  const b = value(next);
  if (a === b) {
    return;
  }
  throw new Error(
    `two findings share the identity ${describe(first)} but disagree on ${field}: ` +
      `${JSON.stringify(a)} and ${JSON.stringify(b)}. ` +
      "Findings sharing an identity are one finding, so their text must be identity-stable: " +
      "move occurrence-specific detail into evidence.",
  );
}

interface Accumulator {
  readonly first: DetectorResult;
  level: DetectorResult["level"];
  confidence: Confidence;
  readonly evidence: Evidence[];
  count: number;
}

/**
 * Collapses findings sharing a persisted identity into one finding each.
 *
 * The IDENTITY on a set of one: a finding with no duplicate is returned as the
 * SAME OBJECT, not a reconstructed copy. That is asserted by test, and it is
 * what makes this stage provably inert on every report a user has today, since
 * a report containing a duplicate identity could never have been written.
 *
 * Output order is the input's, with each coalesced finding taking the position
 * of its first occurrence. The engine sorts the report stream afterwards, and
 * the raw stream's order is the detector registry's, which is already fixed.
 */
export function coalesceFindingIdentities(
  findings: readonly DetectorResult[],
): readonly DetectorResult[] {
  const accumulators = new Map<string, Accumulator>();
  for (const finding of findings) {
    const key = identityKey(finding);
    const existing = accumulators.get(key);
    if (existing === undefined) {
      accumulators.set(key, {
        first: finding,
        level: finding.level,
        confidence: finding.confidence,
        evidence: [...finding.evidence],
        count: 1,
      });
      continue;
    }
    requireAgreement("category", existing.first, finding, (f) => f.category);
    requireAgreement("title", existing.first, finding, (f) => f.title);
    requireAgreement("message", existing.first, finding, (f) => f.message);
    requireAgreement("recommendation", existing.first, finding, (f) => f.recommendation);
    if (compareLevel(finding.level, existing.level) > 0) {
      existing.level = finding.level;
    }
    if (compareConfidence(finding.confidence, existing.confidence) > 0) {
      existing.confidence = finding.confidence;
    }
    existing.evidence.push(...finding.evidence);
    existing.count += 1;
  }

  const coalesced = [...accumulators.values()].map((acc) =>
    acc.count === 1
      ? acc.first
      : {
          ...acc.first,
          level: acc.level,
          confidence: acc.confidence,
          evidence: mergeEvidence(acc.evidence),
        },
  );

  // Post-condition. Trivially true of a Map's values, and asserted anyway for
  // the same reason the clustering partitions are: this is the one property the
  // persisted schema will refuse, so a future change that breaks it must fail
  // here rather than at the schema boundary of a report a user asked for.
  const seen = new Set<string>();
  for (const finding of coalesced) {
    const key = identityKey(finding);
    if (seen.has(key)) {
      throw new Error(`identity normalization left a duplicate identity: ${describe(finding)}`);
    }
    seen.add(key);
  }
  return coalesced;
}
