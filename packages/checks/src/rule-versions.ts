// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Rule versions and detector attribution, for M 0.9.0 step 13 provenance.
//
// =============================================================================
// What a rule version is for
// =============================================================================
//
// A finding records which RULE produced it, and a rule's semantics may
// legitimately change. Without a version, a consumer holding two findings with
// the same `rule_id` cannot tell whether they were produced by the same rule or
// by two different ones that happen to share a name. 1.0.0 requires that no
// detector changes category or severity SILENTLY, and a version is what makes
// "silently" definable.
//
// The version is deliberately NOT part of the rule id. `deriveFindingId` hashes
// the rule id, so folding a version into it would change every finding id on
// every increment, which is exactly the coupling 0.8.0's `--finding` selector
// cannot survive.
//
// =============================================================================
// Coverage is BY CONSTRUCTION, not by a hand-maintained list
// =============================================================================
//
// The emittable rule ids are enumerated from the same data the detectors read:
// `PATH_RULES`, `MIGRATION_DANGER_TERMS`, the risky-category set, and the
// handful of static ids. A hand-written table of all 87 would rot the first time
// a path rule was added, and it would rot SILENTLY, producing a report whose
// provenance omitted the new rule.
//
// Versions therefore live in an OVERRIDES map and default to 1. Adding a rule
// gives it version 1 with no decision required, which is correct: a brand-new
// rule has no history to version against. Changing an existing rule requires an
// explicit entry, which is the decision point.
//
// =============================================================================
// What this module does NOT enforce
// =============================================================================
//
// It cannot detect a matching-semantics change. A regex tweak that alters what a
// rule fires on leaves its id, category, level and confidence untouched, so no
// table comparison can see it. A semantic change requires a REVIEWED version
// increment, supported by the positive and negative fixtures each detector now
// carries. This module makes the increment expressible and its coverage exact;
// it does not make the judgement.
//
// Pinning each rule's category, level and confidence against a frozen snapshot
// would catch the taxonomy half automatically. That is separable work: those
// three are decided at emit time from per-detector data in different shapes, and
// this increment is provenance in machine output.

import { PATH_RULES } from "./classifiers/path-rules.js";
import { MIGRATION_DANGER_TERMS } from "./detectors/migrations-danger-terms.js";

/**
 * Rules whose semantics, category, level or confidence have changed since they
 * were introduced, with their current version.
 *
 * EMPTY today, and that is the correct state: every shipped rule is still on its
 * first version. An entry here is a deliberate, reviewed statement that a rule's
 * behaviour changed, and it belongs in the same commit as the change plus a
 * `MIGRATIONS.md` note.
 *
 * Presentation changes do NOT belong here. Message wording, titles,
 * recommendation text and evidence formatting are not frozen and carry no
 * version, because a consumer cannot depend on them.
 */
const RULE_VERSION_OVERRIDES: Readonly<Record<string, number>> = {};

/** The default for any rule with no override: its first version. */
const INITIAL_RULE_VERSION = 1;

/**
 * The risky categories `taskTextDriftCheck` namespaces its findings under.
 *
 * Duplicated from that detector's module-private `RISKY_CATEGORIES` rather than
 * exported from it, and the duplication is deliberate: exporting it would make a
 * detector's internal gate part of the package surface, where a future narrowing
 * of the gate would silently narrow this enumeration too. A mismatch is caught
 * by the coverage test instead, which is the direction that fails loudly.
 */
const TASK_DRIFT_RISKY_CATEGORIES: readonly string[] = [
  "auth",
  "database",
  "deployment",
  "infra",
  "payments",
];

/** Rule ids that are fixed strings rather than derived from a data table. */
const STATIC_RULE_IDS: readonly string[] = [
  "dependencies.install-script",
  "dependencies.lockfile-without-manifest",
  "dependencies.new-dependencies",
  "migration.missing-down",
  "secrets.regex",
];

/**
 * Every rule id any registered detector can emit, sorted.
 *
 * Derived from the detectors' own data so it cannot drift from them. The
 * coverage test asserts that what the detectors actually emit is a subset of
 * this, which is the half that a derivation cannot guarantee by itself.
 */
export const ALL_RULE_IDS: readonly string[] = [
  ...STATIC_RULE_IDS,
  ...PATH_RULES.map((rule) => `path-classifier.${rule.id}`),
  ...PATH_RULES.filter((rule) => rule.testSiblingPatterns !== undefined).map(
    (rule) => `test-gap.${rule.id}`,
  ),
  ...MIGRATION_DANGER_TERMS.map((term) => `migration.danger-term.${term.id}`),
  ...TASK_DRIFT_RISKY_CATEGORIES.map((category) => `scope-expansion.${category}`),
].sort();

/**
 * The detector a rule id belongs to: the id up to its first dot, or the whole
 * id when it has none.
 *
 * Safe because the registry invariant in `detector-predictability.test.ts`
 * guarantees every emitted id is its check id or `<check.id>.<suffix>`, AND that
 * no check id is a dot-prefix of another, so the mapping is a function rather
 * than a guess. `secrets.regex` is the case worth noting: it is a single-rule
 * check whose id contains a dot, so its detector is `secrets.regex` itself and
 * splitting on the first dot would answer `secrets`, which is not a registered
 * detector.
 */
export function tryDetectorIdForRule(
  ruleId: string,
  registeredDetectorIds: readonly string[],
): string | undefined {
  const exact = registeredDetectorIds.find((id) => id === ruleId);
  if (exact !== undefined) return exact;
  // Longest matching prefix, so a detector id containing a dot wins over a
  // shorter one. With the no-ambiguous-prefix invariant there is at most one.
  const prefixed = registeredDetectorIds
    .filter((id) => ruleId.startsWith(`${id}.`))
    .sort((a, b) => b.length - a.length);
  return prefixed[0];
}

/**
 * The throwing form, for a caller that has already established the rule is one
 * a registered detector emits.
 *
 * Defined in terms of `tryDetectorIdForRule` so there is ONE mapping rule. The
 * report-provenance builder wants the throw, because an unmappable rule there
 * is a registry gap. The step 8 evaluator wants the OTHER form: it is a total
 * function returning a typed failure, and a throw would turn a malformed
 * programmatic input into a crash rather than a refusal.
 */
export function detectorIdForRule(
  ruleId: string,
  registeredDetectorIds: readonly string[],
): string {
  const found = tryDetectorIdForRule(ruleId, registeredDetectorIds);
  if (found === undefined) {
    throw new Error(`rule id ${JSON.stringify(ruleId)} maps to no registered detector`);
  }
  return found;
}

/** The current version of a rule. 1 unless an override says otherwise. */
export function ruleVersion(ruleId: string): number {
  return RULE_VERSION_OVERRIDES[ruleId] ?? INITIAL_RULE_VERSION;
}

/** Override entries, exposed so a test can assert each names a real rule. */
export const RULE_VERSION_OVERRIDE_IDS: readonly string[] = Object.keys(RULE_VERSION_OVERRIDES);
