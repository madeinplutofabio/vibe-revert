// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Project policy: the declarative rule surface, in its RESOLVED persisted form.
//
// M 0.9.0 step 0B.
//
// =============================================================================
// PROVISIONAL FOR THE 0.9 BETA SERIES
// =============================================================================
//
// See `scope-contract.ts` for the full statement. In short: the amended
// discovery gate holds the FREEZE, not the implementation, so this vocabulary
// may be revised before 1.0.0, and a revision bumps every affected persisted
// artifact family with its own any-version reader and migration note.
//
// =============================================================================
// This is PROJECT policy, not CHECK policy
// =============================================================================
//
// `@viberevert/core`'s `policy-resolve.ts` resolves check toggles and risk
// thresholds, and is exposed to agents as the locked `get_policy` MCP tool.
// That is configuration resolution and a different subject. The naming ruling
// is in that file's header.
//
// =============================================================================
// Resolved form here, input form in step 6
// =============================================================================
//
// What this module defines is what gets PERSISTED and DIGESTED into the
// authority snapshot. The `config.policies` input form lives in
// `@viberevert/core` (step 6) and must parse into this. The resolver is what
// attaches `provenance`, which is why origin and layer cannot be spoofed by
// configuration: see `policy-decision.ts`.
//
// =============================================================================
// What step 6 still owes, recorded so it is not lost
// =============================================================================
//
//   1. ONE compiled matcher with the locked picomatch options
//      `{ dot: true, nocase: false, posixSlashes: true, nonegate: true }`, plus
//      a test asserting parity with `@viberevert/checks`'s `MATCH_OPTIONS`. The
//      repository already carries three option sets, two agreeing and one
//      (`git/rollback-exclude.ts`) deliberately divergent; a fourth is the
//      defect shape this project keeps paying for.
//   2. DOCUMENTED COMPLEXITY LIMITS before accepting public policy
//      configuration: pattern length, rule count, protected-group count, and
//      compiled-matcher budget. Deliberately NOT guessed here. Nothing in 0B
//      parses untrusted configuration, so there is no exposure yet, and limits
//      chosen without the real parser and matcher present would be arbitrary
//      numbers frozen into a schema.

import { z } from "zod";
import { isSortedUniqueStringArray, nonBlankString } from "./atoms.js";
import { ContributionOperationSchema } from "./contribution.js";
import { PolicyDecisionSchema, ResolvedRuleProvenanceSchema } from "./policy-decision.js";
import { RiskLevelSchema } from "./risk-level.js";
import {
  nonEmptySortedUniqueScopePatternArray,
  nonEmptySortedUniqueStringArray,
  sortedUniqueScopeClassifications,
} from "./scope-contract.js";

const sortedUniqueChangeTypes = z
  .array(ContributionOperationSchema)
  .refine(isSortedUniqueStringArray, {
    message: "must be sorted ascending and contain no duplicates",
  })
  .refine((values) => values.length > 0, { message: "must not be empty" });

// =============================================================================
// Predicates
// =============================================================================

/**
 * What a rule matches on.
 *
 * Every optional array is NON-EMPTY when present. An empty one, say
 * `{ paths: [] }`, would satisfy the at-least-one-key refinement below while
 * matching nothing, so it would read as a deliberate rule and behave as no rule
 * at all.
 *
 * `change_types` reuses the shipped `ContributionOperationSchema` values rather
 * than a parallel vocabulary, so a rule cannot name a change type the
 * contribution format cannot produce.
 *
 * `match_all` is the ONLY way to match everything, and it is exclusive with
 * every other key. Both halves matter: a catch-all rule is genuinely useful,
 * and matching everything by forgetting a key is the failure this prevents.
 */
export const PolicyPredicateSchema = z
  .strictObject({
    paths: nonEmptySortedUniqueScopePatternArray.optional(),
    scope_classification: sortedUniqueScopeClassifications.optional(),
    change_types: sortedUniqueChangeTypes.optional(),
    risk_categories: nonEmptySortedUniqueStringArray.optional(),
    risk_at_or_above: RiskLevelSchema.optional(),
    adds_dependency: z.boolean().optional(),
    protected_groups: nonEmptySortedUniqueStringArray.optional(),
    match_all: z.literal(true).optional(),
  })
  .refine(
    (p) =>
      p.paths !== undefined ||
      p.scope_classification !== undefined ||
      p.change_types !== undefined ||
      p.risk_categories !== undefined ||
      p.risk_at_or_above !== undefined ||
      p.adds_dependency !== undefined ||
      p.protected_groups !== undefined ||
      p.match_all !== undefined,
    {
      message:
        "matches on nothing: a rule that applies to everything must say so with match_all: true",
    },
  )
  .refine(
    (p) =>
      p.match_all === undefined ||
      (p.paths === undefined &&
        p.scope_classification === undefined &&
        p.change_types === undefined &&
        p.risk_categories === undefined &&
        p.risk_at_or_above === undefined &&
        p.adds_dependency === undefined &&
        p.protected_groups === undefined),
    {
      message: "match_all is exclusive: a rule cannot both match everything and narrow",
      path: ["match_all"],
    },
  );
export type PolicyPredicate = z.infer<typeof PolicyPredicateSchema>;

// =============================================================================
// Protected path groups
// =============================================================================

/**
 * A named, reusable group of protected patterns.
 *
 * Protected patterns exist in TWO places, and that is not duplication. A scope
 * contract is self-contained because it is digested and bound at session start;
 * a policy group is a project-level NAME reused across sessions and referenced
 * by rules. Precedence between them (protected beats allowed) is stated
 * normatively in `docs/scope-contract.md` and implemented by step 8.
 */
export const ProtectedPathGroupSchema = z.strictObject({
  group_id: nonBlankString,
  patterns: nonEmptySortedUniqueScopePatternArray,
});
export type ProtectedPathGroup = z.infer<typeof ProtectedPathGroupSchema>;

// =============================================================================
// Rules
// =============================================================================

/**
 * One resolved rule.
 *
 * There is NO `reason_code` field, deliberately. A rule that could name its own
 * code could claim `scope.path_protected` having matched on something else
 * entirely, which puts false machine evidence into a decision record. Codes are
 * emitted by the evaluator from what it actually evaluated. Which rule won is
 * answered by `provenance.rule_id`, which is what release gate 12 requires.
 *
 * `rule_id` appears only inside `provenance`: 0A already put it there, and one
 * identity in two places can disagree.
 */
export const ProjectPolicyRuleSchema = z.strictObject({
  predicate: PolicyPredicateSchema,
  decision: PolicyDecisionSchema,
  provenance: ResolvedRuleProvenanceSchema,
});
export type ProjectPolicyRule = z.infer<typeof ProjectPolicyRuleSchema>;

function sortedUniqueBy<T>(values: readonly T[], key: (value: T) => string): boolean {
  return isSortedUniqueStringArray(values.map(key));
}

/**
 * The resolved project policy.
 *
 * `rules` is NON-EMPTY, and the field that holds this schema in the authority
 * snapshot is optional. Together those give one spelling per state: a policy
 * with zero rules behaves identically to no policy at all, so it must not be
 * representable twice.
 *
 * Rule order is total and deterministic: `priority` ascending, ties broken by
 * `rule_id` ascending, and `rule_id` is unique here by refinement, so the
 * winner never depends on file order or map iteration.
 */
const RESOLVED_PROJECT_POLICY_SHAPE = {
  protected_path_groups: z
    .array(ProtectedPathGroupSchema)
    .refine((groups) => sortedUniqueBy(groups, (g) => g.group_id), {
      message: "must be sorted by group_id ascending with no duplicate group_id",
    }),
  rules: z
    .array(ProjectPolicyRuleSchema)
    .refine((rules) => sortedUniqueBy(rules, (r) => r.provenance.rule_id), {
      message: "must be sorted by provenance.rule_id ascending with no duplicate rule_id",
    })
    .refine((rules) => rules.length > 0, {
      message: "must not be empty: omit the policy instead of resolving an empty rule set",
    }),
} as const;

export const ResolvedProjectPolicySchema = z.strictObject(RESOLVED_PROJECT_POLICY_SHAPE).refine(
  (policy) => {
    const declared = new Set(policy.protected_path_groups.map((g) => g.group_id));
    return policy.rules.every((rule) =>
      (rule.predicate.protected_groups ?? []).every((id) => declared.has(id)),
    );
  },
  {
    message: "a predicate references a protected group that this policy does not declare",
    path: ["rules"],
  },
);
export type ResolvedProjectPolicy = z.infer<typeof ResolvedProjectPolicySchema>;

/** Top-level policy keys, derived for the digest-coverage invariant. */
export const RESOLVED_PROJECT_POLICY_KEYS: readonly string[] = Object.keys(
  RESOLVED_PROJECT_POLICY_SHAPE,
).sort();

/**
 * Whether a rule may authorize a scope proposal.
 *
 * Only `ALLOW` and `WARN` can. `DENY` authorizes nothing by definition, and
 * `REQUIRE_APPROVAL` means a human decided, which is recorded as
 * `user_accepted_proposal` instead. Exported because `authority-snapshot.ts`
 * enforces it and a test asserts the enumeration is exhaustive.
 */
export function rulePermitsAcceptance(rule: ProjectPolicyRule): boolean {
  return rule.decision === "ALLOW" || rule.decision === "WARN";
}
