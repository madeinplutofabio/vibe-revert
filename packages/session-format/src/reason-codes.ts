// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The reason-code registry: stable machine-readable evidence for why a project
// policy decision came out the way it did.
//
// M 0.9.0 step 0B.
//
// =============================================================================
// PROVISIONAL FOR THE 0.9 BETA SERIES
// =============================================================================
//
// These NAMES are provisional. The bounded discovery gate (amended 2026-11-30,
// roadmap section 17) no longer holds implementation of this vocabulary, only
// its freeze, so the discovery finding may rename or re-partition these codes
// before 1.0.0. A revision bumps EVERY affected persisted artifact family, each
// with its own any-version reader and migration note, and may affect more than
// one constant.
//
// =============================================================================
// Why the registry is CLOSED
// =============================================================================
//
// A reason code is a machine contract: a consumer switches on it. An open
// string would make every typo a new code and every code undocumentable.
//
// The cost is that a user-authored rule cannot invent one, and that is the
// right trade. Free wording belongs in a rule `description` (step 6), which is
// outside the digest and carries no version, matching the 0A ruling that
// message text is not a frozen surface.
//
// =============================================================================
// Why a rule does NOT carry a reason code
// =============================================================================
//
// `ProjectPolicyRuleSchema` has no `reason_code` field. If configuration could
// name the code, a rule matching on `change_types` could claim
// `scope.path_protected` and put FALSE MACHINE EVIDENCE into a decision record.
// Codes describe what was actually evaluated, so only the evaluator may emit
// them. Which rule won is already answered by `provenance.rule_id`.
//
// Step 9 carries the matching obligation for an integrity event: every code is
// produced by the evaluator, never accepted from configuration or from the
// request, and the stored set EQUALS the evaluated evidence.
//
// An EXPANSION decision works differently, and step 10b corrected the wording
// that used to claim otherwise here. Its code set is not evaluated evidence at
// all: it is DERIVED EXACTLY from the CLI decision cell, as the one-element set
// `[requiredExpansionCode("cli", decision)]`. With `policy_rule` gone there is
// no input path a code could arrive from, so the property is structural rather
// than checked. The evaluation evidence for a waiver is bound separately,
// through the preserved report digest on the application.

import { z } from "zod";
import { isSortedUniqueStringArray } from "./atoms.js";
import { SCOPE_CONSTRAINT_FIELDS } from "./scope-contract.js";

// =============================================================================
// The registry
// =============================================================================

/**
 * Every reason code, sorted ASCII-ascending.
 *
 * Namespaced `<subject>.<suffix>`. The namespace is not decoration: it is what
 * lets `EXPANSION_OUTCOME_CODES` be identified structurally, and what the
 * coverage partition below is built on.
 */
export const REASON_CODES = [
  "expansion.cli_allowed",
  "expansion.cli_denied",
  "policy.not_evaluable_without_scope",
  "policy.rule_matched",
  "scope.budget_change_groups_exceeded",
  "scope.budget_files_exceeded",
  "scope.deletion_denied_path",
  "scope.deletion_limit_exceeded",
  "scope.path_denied",
  "scope.path_outside_declared_scope",
  "scope.path_protected",
  "scope.path_unclassified",
  "scope.path_within_declared_scope",
] as const;

export const ReasonCodeSchema = z.enum(REASON_CODES);
export type ReasonCode = z.infer<typeof ReasonCodeSchema>;

/**
 * A non-empty, sorted, deduped code list.
 *
 * PLURAL at every use site, because one change group can violate several
 * constraints at once: a path can be outside the declared scope AND over the
 * deletion limit, and a decision that could record only one of those would be
 * discarding evidence it already has.
 */
export const nonEmptySortedUniqueReasonCodes = z
  .array(ReasonCodeSchema)
  .refine(isSortedUniqueStringArray, {
    message: "must be sorted ascending and contain no duplicates",
  })
  .refine((codes) => codes.length > 0, { message: "must not be empty" });

/**
 * A sorted, deduped code list that MAY be empty.
 *
 * Emptiness is meaningful in exactly one position, a session-level integrity
 * event whose outcome is `no_matching_rule` on a session with no bound scope.
 * There, the evaluator emits no path codes, no rule matched, and no rule was
 * unevaluable, so the honest code set is empty and the outcome discriminant
 * carries the whole statement. Measured against the evaluator rather than
 * reasoned about: with no scope the per-alias code source is skipped entirely.
 *
 * Deliberately NOT a per-outcome refinement. Restricting emptiness to that one
 * outcome would encode a derived property of the evaluator's current code
 * emission into a PERSISTED schema, which is a coupling that breaks the moment
 * the evaluator gains a code.
 */
export const sortedUniqueReasonCodes = z.array(ReasonCodeSchema).refine(isSortedUniqueStringArray, {
  message: "must be sorted ascending and contain no duplicates",
});

/**
 * `policy.not_evaluable_without_scope`, named as a constant because it carries
 * a rule rather than just a label: a scope-dependent predicate evaluated with
 * no bound scope reports THIS, and is NEVER read as satisfied. That is the
 * middle one of the three evaluation modes.
 */
export const NOT_EVALUABLE_WITHOUT_SCOPE: ReasonCode = "policy.not_evaluable_without_scope";

/**
 * The codes that describe how an EXPANSION came out.
 *
 * A decision event must carry EXACTLY ONE of these, the one its
 * source-and-decision cell requires. Carrying two would be contradictory
 * evidence inside one record, so "includes the required code" is not enough.
 * Codes from other namespaces may coexist freely, because they explain WHY.
 *
 * M 0.9.0 step 10a removed three of the five with their producers:
 * `expansion.policy_allowed`, `expansion.policy_denied` and
 * `expansion.approval_required` all required a policy-decided expansion, and
 * that source was unsound. The two survivors are renamed for the CHANNEL that
 * captured the decision rather than for a person, because nothing
 * authenticates whoever invoked the command, and they say ALLOWED and DENIED
 * rather than approved and refused: approval terminology belonged to the record
 * that was removed. See `DecisionSourceSchema`.
 */
export const EXPANSION_OUTCOME_CODES: readonly ReasonCode[] = REASON_CODES.filter((code) =>
  code.startsWith("expansion."),
);

// =============================================================================
// Coverage, WITHOUT claiming a one-to-one mapping
// =============================================================================
//
// Not every constraint field is evaluated. `addition_allowlist` does not
// produce a verdict of its own; it changes what `additions` concludes. A map
// from every field to a code would therefore have to invent a code for a
// modifier, and that invented code would be unreachable.
//
// So each field is classified as exactly one of two things, and the test
// asserts the classification covers `SCOPE_CONSTRAINT_FIELDS` exactly in both
// directions. A new constraint field fails the build until it is classified.

/** Constraint fields that are evaluated directly, and the codes each can yield. */
export const DIRECTLY_EVALUATED: Readonly<Record<string, readonly ReasonCode[]>> = {
  "limits.deletion_denied": ["scope.deletion_denied_path"],
  "limits.max_change_groups": ["scope.budget_change_groups_exceeded"],
  "limits.max_deletions": ["scope.deletion_limit_exceeded"],
  "limits.max_files": ["scope.budget_files_exceeded"],
  "paths.allowed": [
    "scope.path_outside_declared_scope",
    "scope.path_unclassified",
    "scope.path_within_declared_scope",
  ],
  "paths.denied": ["scope.path_denied"],
  "paths.protected": ["scope.path_protected"],
};

/**
 * Constraint fields that modify another field's evaluation, and which one.
 *
 * EMPTY as of M 0.9.0, and that is a true statement rather than a placeholder:
 * no remaining constraint field modifies another. Its only entry was
 * `dependencies.addition_allowlist` modifying `dependencies.additions`, and the
 * dependency authority axis was removed because its required evidence was both
 * unstructured and deliberately incomplete.
 *
 * The table itself stays, because the coverage invariant partitions
 * `SCOPE_CONSTRAINT_FIELDS` into directly-evaluated and modifier fields, and
 * subtracting an empty set is what makes "every field is directly evaluated" an
 * assertion rather than an assumption. A future modifier lands here.
 */
export const CONSTRAINT_MODIFIERS: Readonly<Record<string, string>> = {};

/**
 * Codes that no constraint field produces: the decision-level and
 * expansion-level ones.
 *
 * Listed explicitly so the registry partitions exactly. Without this the
 * reverse coverage direction would have nothing to subtract and could only be
 * written as a weaker check.
 */
export const NON_CONSTRAINT_CODES: readonly ReasonCode[] = [
  "expansion.cli_allowed",
  "expansion.cli_denied",
  "policy.not_evaluable_without_scope",
  "policy.rule_matched",
];

/**
 * The constraint fields, re-exported from the module that derives them so a
 * consumer of the registry does not have to know where the shapes live.
 */
export const CLASSIFIED_CONSTRAINT_FIELDS: readonly string[] = SCOPE_CONSTRAINT_FIELDS;
