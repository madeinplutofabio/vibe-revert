// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Which findings may influence an authoritative project-policy decision.
//
// M 0.9.0 step 8. This is obligations 1 to 3 of the six that
// `docs/project-policy-contract.md` records as owed before 0.9.0 ships, under
// "Intent must not become authority, and one route is still open".
//
// =============================================================================
// The hole this closes
// =============================================================================
//
// Roadmap principle 11 and locked decision 2 say intent is never an
// authoritative policy input: drift is computed against the scope contract,
// never from interpreting the task string. That holds structurally for the
// authority snapshot, which does not carry intent and whose digest does not
// cover it.
//
// It did NOT hold transitively. `taskTextDriftCheck` reads the intent text and
// emits findings, and two policy predicates consume findings
// (`risk_categories` and `risk_at_or_above`). So a rule could reach a decision
// influenced by intent. Refusing one category NAME would not have closed it,
// because `risk_at_or_above` reaches the same findings without naming a
// category.
//
// =============================================================================
// Why the table is keyed by DETECTOR and the coverage is over RULES
// =============================================================================
//
// Eligibility is a property of what a detector OBSERVES, not of an individual
// rule id: every rule a detector emits reads the same inputs. Keying the table
// on the detector is therefore the honest granularity, and it is also what
// keeps the table small enough to read.
//
// The COVERAGE invariant still runs over `ALL_RULE_IDS`, mapping each rule to
// its detector, so every rule the registry can emit is classified in both
// directions. A new path rule inherits its detector's classification with no
// decision required, which is correct; a new DETECTOR fails the build until it
// is classified, which is the decision that matters.
//
// =============================================================================
// Why `test-gap` is eligible and `scope-expansion` is not
// =============================================================================
//
// The distinction is SEMANTIC, applied in the order the maintainer set: a
// detector is `context_only` only when its findings are non-authoritative in
// meaning, never because attribution was inconvenient.
//
// `test-gap` observes the changed files and their siblings in the diff. Nothing
// about it depends on what anyone said the session was for, so a policy may
// gate on it.
//
// `scope-expansion` (the task-text-drift detector) computes token overlap
// between the INTENT TEXT and each changed path. Its findings are a function of
// intent, so admitting them would make intent authoritative through the back
// door. It is attributable, well-formed, and excluded anyway, which is the
// whole point of ruling on meaning rather than on mechanics.

import { BUILTIN_CHECKS } from "./registry.js";
import { tryDetectorIdForRule } from "./rule-versions.js";

/**
 * Whether a finding may influence an authoritative policy decision.
 *
 * The two spellings are the ones `docs/project-policy-contract.md` published,
 * so the code and the normative document use one vocabulary.
 */
export type FindingPolicyEligibility = "authoritative_policy_eligible" | "context_only";

/**
 * Every registered detector's eligibility, with the reason beside it.
 *
 * Exact coverage against `BUILTIN_CHECKS` and `ALL_RULE_IDS` is asserted in
 * `test/policy-eligibility.test.ts`, in both directions, so this table cannot
 * silently fall behind the registry.
 */
export const DETECTOR_POLICY_ELIGIBILITY: Readonly<Record<string, FindingPolicyEligibility>> = {
  /** Classifies the changed path against the code-owned rule table. */
  "path-classifier": "authoritative_policy_eligible",
  /** Reads the added lines of the changed file. */
  "secrets.regex": "authoritative_policy_eligible",
  /** Reads manifests and lockfiles in the diff. */
  dependencies: "authoritative_policy_eligible",
  /** Reads migration files in the diff. */
  migration: "authoritative_policy_eligible",
  /** Observes changed files and their sibling test files in the diff. */
  "test-gap": "authoritative_policy_eligible",
  /**
   * CONTEXT ONLY. Token overlap between the INTENT TEXT and each changed path,
   * so its findings are a function of intent. See the module header.
   */
  "scope-expansion": "context_only",
};

/**
 * Detectors that read the intent text, as an exact allowlist.
 *
 * Obligation 3: a detector that reads intent may emit only `context_only`
 * rules. This list is what the architectural invariant in
 * `packages/cli/test/intent-reading-detectors.test.ts` compares against a set
 * DISCOVERED from the TypeScript AST, so a future intent-reading detector
 * cannot become eligible by omission. The list is the recorded claim; the AST
 * walk is what checks it.
 */
export const INTENT_READING_DETECTOR_IDS: readonly string[] = ["scope-expansion"];

/** Every registered detector id, sorted. */
export function registeredDetectorIds(): readonly string[] {
  return BUILTIN_CHECKS.map((check) => check.id).sort();
}

/**
 * The eligibility of a rule id, or `undefined` when it maps to no registered
 * detector.
 *
 * Total and non-throwing, because its caller is the evaluator, which must
 * return a typed failure rather than crash on a malformed programmatic input.
 * An unmappable rule is reported as exactly that: the evaluator CANNOT know
 * whether such a rule is context-only, so it must not guess in either
 * direction.
 */
export function policyEligibilityForRule(
  ruleId: string,
  detectorIds: readonly string[] = registeredDetectorIds(),
): FindingPolicyEligibility | undefined {
  const detectorId = tryDetectorIdForRule(ruleId, detectorIds);
  if (detectorId === undefined) {
    return undefined;
  }
  // Index access on a Record<string, ...> is deliberately read through a
  // bracket lookup into a local: a dot access would satisfy Biome's
  // useLiteralKeys and fail tsc's noPropertyAccessFromIndexSignature.
  const table: Readonly<Record<string, FindingPolicyEligibility>> = DETECTOR_POLICY_ELIGIBILITY;
  return table[detectorId];
}
