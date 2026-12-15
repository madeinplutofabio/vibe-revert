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
import type { ScopeClassification } from "./scope-contract.js";
import { SCOPE_CONSTRAINT_FIELDS, worstScopeClassification } from "./scope-contract.js";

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

// =============================================================================
// Carrier: WHERE a code may be stored
// =============================================================================
//
// M 0.9.0 step 12. Before this, both reason-code positions in a persisted
// report accepted the whole registry, so a path could carry
// `expansion.cli_denied` and a schema-valid report could say something no
// renderer and no consumer could explain. Subtracting the inadmissible codes in
// the RENDERER would not have fixed that: it would have left the artifact able
// to state it and only the presentation unable to read it.
//
// So each code declares its NARROWEST carrier, and the two stored positions
// derive their domains from this one table. A code added to the registry
// without a carrier fails the build, and a code whose carrier moves moves both
// domains at once.

/**
 * Where one reason code may be stored.
 *
 *   - `path`: on one alias of a change group, in `PathEvidence.reason_codes`.
 *     Also admissible at event level, because an event summarizes its paths.
 *   - `event`: at event level ONLY. A budget is not a property of a path, and
 *     a rule match is not either: both describe the subject as a whole, and
 *     storing one per alias would be a claim about the wrong thing.
 *   - `expansion_outcome`: on an expansion DECISION record, which is a
 *     different artifact family. Never inside a report.
 */
export type ReasonCodeCarrier = "path" | "event" | "expansion_outcome";

/**
 * The narrowest carrier of every code.
 *
 * NARROWEST, not "every position it may appear in": a `path` code is
 * admissible at event level too, and that widening is DERIVED below rather
 * than restated here. One fact per code, so the two domains cannot drift.
 */
export const REASON_CODE_CARRIER: Readonly<Record<ReasonCode, ReasonCodeCarrier>> = {
  "expansion.cli_allowed": "expansion_outcome",
  "expansion.cli_denied": "expansion_outcome",
  "policy.not_evaluable_without_scope": "event",
  "policy.rule_matched": "event",
  "scope.budget_change_groups_exceeded": "event",
  "scope.budget_files_exceeded": "event",
  "scope.deletion_denied_path": "path",
  "scope.deletion_limit_exceeded": "event",
  "scope.path_denied": "path",
  "scope.path_outside_declared_scope": "path",
  "scope.path_protected": "path",
  "scope.path_unclassified": "path",
  "scope.path_within_declared_scope": "path",
};

function codesWithCarrier(carrier: ReasonCodeCarrier): readonly ReasonCode[] {
  return REASON_CODES.filter((code) => REASON_CODE_CARRIER[code] === carrier);
}

/**
 * The codes `PathEvidence.reason_codes` admits. Six.
 *
 * The five classification codes plus `scope.deletion_denied_path`. That last
 * one is why this set is not simply "the classification codes": a deletion
 * denial is a per-path fact on an ORTHOGONAL axis to classification, so it is
 * stored per path and deliberately ignored by
 * `classificationFromPathCodes`.
 */
export const PATH_EVIDENCE_REASON_CODES: readonly ReasonCode[] = codesWithCarrier("path");

/**
 * The codes that may appear at event level and NOWHERE narrower. Five.
 *
 * Exported for the partition assertion rather than for a consumer: the
 * admissible event domain is the union below, not this set.
 */
export const EVENT_ONLY_REASON_CODES: readonly ReasonCode[] = codesWithCarrier("event");

/**
 * The codes `IntegrityEvent.reason_codes` admits. Eleven.
 *
 * A UNION, not a third list: an event summarizes its paths, so every path code
 * is admissible here, and the event-only codes are admissible here and nowhere
 * else. `PATH_EVIDENCE_REASON_CODES` is therefore a strict SUBSET of this, and
 * a test asserts both the 6/5/2 carrier partition of the registry and that
 * subset relationship. Stating them as unrelated hand-maintained lists is what
 * this derivation exists to avoid.
 */
export const INTEGRITY_EVENT_REASON_CODES: readonly ReasonCode[] = REASON_CODES.filter(
  (code) => REASON_CODE_CARRIER[code] !== "expansion_outcome",
);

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

function carrierBoundedCodes(
  admissible: readonly ReasonCode[],
  position: string,
): z.ZodType<readonly ReasonCode[]> {
  const allowed = new Set<ReasonCode>(admissible);
  return z
    .array(ReasonCodeSchema)
    .refine(isSortedUniqueStringArray, {
      message: "must be sorted ascending and contain no duplicates",
    })
    .refine((codes) => codes.every((code) => allowed.has(code)), {
      message: `${position} admits only these reason codes: ${admissible.join(", ")}`,
    });
}

/**
 * A code list admissible on ONE PATH. MAY be empty.
 *
 * Empty is the honest representation of a session with no bound scope, and of
 * a policy-only session where nothing classified the path. See
 * `sortedUniqueReasonCodes` for why emptiness is not refined per outcome.
 */
export const sortedUniquePathEvidenceCodes = carrierBoundedCodes(
  PATH_EVIDENCE_REASON_CODES,
  "path evidence",
);

/** A code list admissible at EVENT level. MAY be empty, for the same reason. */
export const sortedUniqueIntegrityEventCodes = carrierBoundedCodes(
  INTEGRITY_EVENT_REASON_CODES,
  "an integrity event",
);

// =============================================================================
// Classification, recovered from stored path codes
// =============================================================================

/**
 * The classification one path's stored codes describe, or `undefined` when
 * nothing classified it.
 *
 * `PathEvidence` deliberately does not store the classification, because it is
 * a total function of these codes and a second serialization of one fact is a
 * chance for the two to disagree. This is that function, with ONE owner, so a
 * reporter and the evaluator cannot answer differently.
 *
 * ## `scope.deletion_denied_path` is IGNORED, deliberately
 *
 * Classification and violation candidacy are different axes, and conflating
 * them was the sharpest defect the step-12 design review caught. An in-scope
 * deletion of a `deletion_denied` path classifies `within_scope` on this axis
 * and is nonetheless a scope violation on the other one, which
 * `authorityViolationCandidacy` answers. A deletion denial is not evidence
 * about where a path sits in the envelope, so it contributes nothing here.
 *
 * `undefined` rather than a `within_scope` default: with no bound scope the
 * evaluator emits no classification code at all, and defaulting would assert
 * the path was declared in scope when nothing declared anything.
 */
export function classificationFromPathCodes(
  codes: readonly ReasonCode[],
): ScopeClassification | undefined {
  const classifications: ScopeClassification[] = [];
  for (const code of codes) {
    switch (code) {
      case "scope.path_protected":
        classifications.push("protected");
        break;
      case "scope.path_denied":
      case "scope.path_outside_declared_scope":
        classifications.push("outside_scope");
        break;
      case "scope.path_unclassified":
        classifications.push("unclassified");
        break;
      case "scope.path_within_declared_scope":
        classifications.push("within_scope");
        break;
      default:
        // Every other code is either orthogonal to the envelope
        // (`scope.deletion_denied_path`) or inadmissible on a path at all.
        break;
    }
  }
  return classifications.length === 0 ? undefined : worstScopeClassification(classifications);
}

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
 *
 * M 0.9.0 step 12 moved this from a NAMESPACE filter to the carrier table, so
 * all three stored domains come from one declaration instead of two unrelated
 * derivations. The namespace property is still true and is asserted as a
 * cross-check rather than relied on: a code could be named outside the
 * `expansion.` namespace and still belong to a decision record, and the
 * carrier is the fact that matters.
 */
export const EXPANSION_OUTCOME_CODES: readonly ReasonCode[] = codesWithCarrier("expansion_outcome");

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
