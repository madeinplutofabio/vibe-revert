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
// What step 6 owed, and where it landed
// =============================================================================
//
//   1. ONE compiled matcher with the locked options. DELIVERED as
//      `SCOPE_MATCH_OPTIONS` in `scope-contract.ts` plus
//      `compileScopePatterns` in `@viberevert/core`.
//
//      0B's note said the repository carried "three option sets, two agreeing
//      and one deliberately divergent". That count was wrong, and so was the
//      replacement count a text search produced. The AST invariant in
//      `packages/cli/test/picomatch-discovery.test.ts` settled it:
//
//        5 NAMED declarations: `scope-contract.ts` (this one),
//          `checks/classifiers/match.ts`, `checks/detectors/test-gap.ts`,
//          `cli-commands/check-orchestration.ts`, `git/diff.ts`
//        2 INLINE at the call site: `checks/detectors/migrations.ts`,
//          `checks/detectors/secrets.ts`
//        1 approved divergence: `git/rollback-exclude.ts`, `{ nonegate: true }`
//          only, under D3's unordered-deny-list contract
//
//      `test-gap.ts` was missed by the text search because the search excluded
//      paths matching "test" and the file is named `test-gap.ts`, which is the
//      kind of mistake a filename filter makes and an AST walk cannot.
//
//      0B also planned parity against `@viberevert/checks`'s `MATCH_OPTIONS`,
//      which is NOT exported, so literal parity against it was never possible
//      and would have left the other copies unasserted either way. Migrating
//      all seven sites onto this constant is a recorded follow-up, not step 6
//      work: it rewires live matchers and belongs in its own commit.
//
//   2. DOCUMENTED COMPLEXITY LIMITS. DELIVERED as schema refinements in
//      `@viberevert/core`'s `project-policy-input.ts`, so every limit violation
//      is a `ConfigValidationError` from `loadConfig` and fail-closed needs no
//      second error path. The numbers and their reasoning are in
//      `docs/adr/0010-project-policy-input-and-limits.md`.

import { z } from "zod";
import { isSortedUniqueStringArray } from "./atoms.js";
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
// Policy identity: namespaced, bounded, lowercase ASCII
// =============================================================================
//
// M 0.9.0 step 6. Rule and group ids are NAMESPACED here, in the schemas,
// rather than left to a resolver to remember.
//
// Why namespaced at all: `ResolvedProjectPolicySchema` refines `rule_id` and
// `group_id` unique, and that uniqueness has to survive policy inheritance.
// Once an organization layer can contribute rules, a layer naming a rule
// `deny-secrets` collides with a project naming it `deny-secrets`, and the
// collision surfaces as a schema refusal on two individually valid inputs.
//
// Why enforced HERE and not on `ResolvedRuleProvenanceSchema`: that schema is
// shared with `ScopeAcceptanceSchema`, which cites the rule that accepted a
// scope proposal and has no reason to carry a policy-specific identity rule.
// So `ProjectPolicyRuleSchema` narrows the field it owns with `.extend`, which
// was verified to preserve strictness, to report the issue at `rule_id`, and to
// leave the shared schema untouched.
//
// Why exactly ONE separator: an input id may not contain the separator, so a
// namespaced id splits unambiguously. Allowing two would make `project.a.b`
// readable either as namespace `project` with id `a.b` or as a nested
// namespace, and nothing in the data would settle which.
//
// Why lowercase: two ids differing only by case would sort as distinct while
// reading as the same id, which is a confusing way to satisfy a uniqueness
// refinement.

/** Maximum length of one input-side id, before a namespace is prefixed. */
export const MAX_POLICY_INPUT_ID_LENGTH = 64;
/** Maximum length of the namespace part. */
export const MAX_POLICY_NAMESPACE_LENGTH = 32;
/** The one separator between a namespace and an id. */
export const POLICY_ID_SEPARATOR = ".";
/** The namespace every rule and group resolved from local project config gets. */
export const PROJECT_LAYER_NAMESPACE = "project";

const POLICY_INPUT_ID_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * Why `input` is not a usable input-side policy id, or `undefined` if it is.
 *
 * The separator is tested before the pattern so that the one mistake a user is
 * most likely to make, writing an already-namespaced id in configuration, gets
 * a message naming the cause instead of a generic character-set complaint.
 */
export function policyInputIdRejectionReason(input: string): string | undefined {
  if (input.length === 0) {
    return "must not be empty";
  }
  if (input.length > MAX_POLICY_INPUT_ID_LENGTH) {
    return `must be at most ${MAX_POLICY_INPUT_ID_LENGTH} characters`;
  }
  if (input.includes(POLICY_ID_SEPARATOR)) {
    return `must not contain '${POLICY_ID_SEPARATOR}': the resolver adds the namespace`;
  }
  if (!POLICY_INPUT_ID_RE.test(input)) {
    return "must be lowercase ASCII letters, digits and interior hyphens, starting and ending with a letter or digit";
  }
  return undefined;
}

/** Whether `input` is a usable input-side policy id. */
export function isPolicyInputId(input: string): boolean {
  return policyInputIdRejectionReason(input) === undefined;
}

/** Why `input` is not a usable namespaced policy id, or `undefined` if it is. */
export function namespacedPolicyIdRejectionReason(input: string): string | undefined {
  const parts = input.split(POLICY_ID_SEPARATOR);
  if (parts.length !== 2) {
    return `must be exactly '<namespace>${POLICY_ID_SEPARATOR}<id>' with one '${POLICY_ID_SEPARATOR}'`;
  }
  const namespace = parts[0] ?? "";
  const id = parts[1] ?? "";
  if (namespace.length > MAX_POLICY_NAMESPACE_LENGTH) {
    return `namespace must be at most ${MAX_POLICY_NAMESPACE_LENGTH} characters`;
  }
  if (!POLICY_INPUT_ID_RE.test(namespace)) {
    return "namespace must be lowercase ASCII letters, digits and interior hyphens";
  }
  const idReason = policyInputIdRejectionReason(id);
  if (idReason !== undefined) {
    return `id part ${idReason}`;
  }
  return undefined;
}

/**
 * Joins a namespace and an input id.
 *
 * A pure join with no validation, deliberately. The resolver's output is parsed
 * through `ResolvedProjectPolicySchema` as a post-condition, so a bad join is
 * caught there rather than by a second check that could disagree with the
 * schema.
 */
export function composeNamespacedPolicyId(namespace: string, inputId: string): string {
  return `${namespace}${POLICY_ID_SEPARATOR}${inputId}`;
}

/** A namespaced policy id. */
export const namespacedPolicyId = z.string().superRefine((value, ctx) => {
  const reason = namespacedPolicyIdRejectionReason(value);
  if (reason !== undefined) {
    ctx.addIssue({ code: "custom", message: reason });
  }
});

/** A sorted, deduped, non-empty list of namespaced policy ids. */
export const nonEmptySortedUniqueNamespacedPolicyIdArray = z
  .array(namespacedPolicyId)
  .refine(isSortedUniqueStringArray, {
    message: "must be sorted ascending and contain no duplicates",
  })
  .refine((values) => values.length > 0, {
    message: "must not be empty: omit the key instead of declaring an empty list",
  });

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
const POLICY_PREDICATE_SHAPE = {
  paths: nonEmptySortedUniqueScopePatternArray.optional(),
  scope_classification: sortedUniqueScopeClassifications.optional(),
  change_types: sortedUniqueChangeTypes.optional(),
  risk_categories: nonEmptySortedUniqueStringArray.optional(),
  risk_at_or_above: RiskLevelSchema.optional(),
  adds_dependency: z.boolean().optional(),
  protected_groups: nonEmptySortedUniqueNamespacedPolicyIdArray.optional(),
  match_all: z.literal(true).optional(),
} as const;

/**
 * The keys that NARROW a predicate, which is every key except `match_all`.
 *
 * A data list rather than a hand-written boolean chain, because the two
 * refinements below and the input-side schema in `@viberevert/core` all have to
 * agree about which keys narrow. The accompanying test asserts this list plus
 * `match_all` equals `POLICY_PREDICATE_KEYS` exactly, so a ninth predicate
 * field cannot be added and silently ignored by the refinements.
 */
export const POLICY_PREDICATE_NARROWING_KEYS = [
  "paths",
  "scope_classification",
  "change_types",
  "risk_categories",
  "risk_at_or_above",
  "adds_dependency",
  "protected_groups",
] as const;

/**
 * A structural view of a predicate, satisfied by the resolved predicate AND by
 * the input-side predicate in `@viberevert/core`, which omits
 * `risk_categories`.
 *
 * The two shared functions below take this rather than `PolicyPredicate` so
 * that input and resolved validation cannot drift: writing the same two rules
 * twice is how they would.
 */
export interface PolicyPredicateFields {
  readonly paths?: readonly string[] | undefined;
  readonly scope_classification?: readonly string[] | undefined;
  readonly change_types?: readonly string[] | undefined;
  readonly risk_categories?: readonly string[] | undefined;
  readonly risk_at_or_above?: string | undefined;
  readonly adds_dependency?: boolean | undefined;
  readonly protected_groups?: readonly string[] | undefined;
  readonly match_all?: true | undefined;
}

function narrowingKeyCount(predicate: PolicyPredicateFields): number {
  let count = 0;
  for (const key of POLICY_PREDICATE_NARROWING_KEYS) {
    if (predicate[key] !== undefined) {
      count += 1;
    }
  }
  return count;
}

/** Whether a predicate declares anything at all. */
export function predicateDeclaresSomething(predicate: PolicyPredicateFields): boolean {
  return predicate.match_all !== undefined || narrowingKeyCount(predicate) > 0;
}

/** Whether a predicate respects `match_all`'s exclusivity. */
export function predicateMatchAllIsExclusive(predicate: PolicyPredicateFields): boolean {
  return predicate.match_all === undefined || narrowingKeyCount(predicate) === 0;
}

export const PolicyPredicateSchema = z
  .strictObject(POLICY_PREDICATE_SHAPE)
  .refine(predicateDeclaresSomething, {
    message:
      "matches on nothing: a rule that applies to everything must say so with match_all: true",
  })
  .refine(predicateMatchAllIsExclusive, {
    message: "match_all is exclusive: a rule cannot both match everything and narrow",
    path: ["match_all"],
  });
export type PolicyPredicate = z.infer<typeof PolicyPredicateSchema>;

/** Predicate keys, derived for the drift guard described above. */
export const POLICY_PREDICATE_KEYS: readonly string[] = Object.keys(POLICY_PREDICATE_SHAPE).sort();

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
  group_id: namespacedPolicyId,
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
  /**
   * `.extend` narrows ONLY `rule_id`, and only for a project-policy rule.
   * `ResolvedRuleProvenanceSchema` itself is left alone because
   * `ScopeAcceptanceSchema` shares it, and `.extend` on a strict object was
   * verified to keep the catchall, apply the narrowed check, report the issue
   * at `rule_id`, and leave the base schema untouched.
   */
  provenance: ResolvedRuleProvenanceSchema.extend({ rule_id: namespacedPolicyId }),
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
