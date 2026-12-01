// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Project policy, in its INPUT form: what a user writes under
// `project_policy` in `.viberevert.yml`.
//
// M 0.9.0 step 6. The RESOLVED form lives in `@viberevert/session-format`'s
// `project-policy.ts` and is what gets persisted and digested into the
// authority snapshot. This module is the surface a human types, and
// `project-policy-resolve.ts` is the single translation between them.
//
// =============================================================================
// A separate vocabulary, deliberately
// =============================================================================
//
// Three spellings differ from the resolved form, and each is a readability
// decision rather than an accident:
//
//     when:               instead of  predicate:
//     protected_paths:    instead of  protected_path_groups:
//       - group:          instead of    group_id:
//
// `predicate` is jargon in a configuration file; `when` is what every adjacent
// tool calls it. The translation is not a thing anyone has to remember:
// `INPUT_TO_RESOLVED_CLASSIFICATION` in the resolver classifies every key on
// both sides, and its test asserts each key appears exactly once.
//
// =============================================================================
// Three properties of the input form
// =============================================================================
//
//   1. AUTHOR ORDER, NOT SORTED ORDER. The resolved schemas require sorted
//      arrays and a rule list sorted by `rule_id`, which no human writes. The
//      resolver sorts. Requiring sorted input would be hostile for no gain,
//      since sorting is mechanical.
//   2. DUPLICATES ARE REFUSED, NOT DEDUPED. Silently collapsing a repeated
//      pattern hides a typo, and the author is the only one who can tell which
//      of the two they meant.
//   3. `id` IS REQUIRED. `provenance.rule_id` has to survive across versions
//      so a decision recorded today still names its rule tomorrow, and an
//      index-derived id renumbers the moment a rule is inserted, which would
//      make every earlier explanation unreproducible. The NAMESPACE is added
//      by the resolver, which is why an input id may not contain a `.`.
//
// =============================================================================
// Every limit is a SCHEMA refinement
// =============================================================================
//
// Not a resolver check, and that is the load-bearing part. `loadConfig` already
// throws `ConfigValidationError` on a schema violation, so a limit breach fails
// closed through the path that already exists, with no second error type and no
// second place for the two to disagree. Combined with group-reference integrity
// also being a refinement here, the resolver becomes TOTAL: given a valid input
// it cannot fail, which is asserted by parsing its output through
// `ResolvedProjectPolicySchema` as a post-condition.
//
// What the limits are NOT: a claim of ReDoS immunity. picomatch's worst case
// has not been measured here and nothing below should be read as bounding it.
// They bound the work a single configuration file can ask for and keep a
// refusal readable. The numbers and the one measurement that was taken are in
// `docs/adr/0010-project-policy-input-and-limits.md`.
//
// Brace expansion being refused by the grammar is what makes
// `MAX_TOTAL_SCOPE_PATTERNS` a budget at all: with `{a,b,c}` accepted, one
// declared pattern could compile to many and the count would mean nothing.

import {
  ContributionOperationSchema,
  PolicyDecisionSchema,
  policyInputIdRejectionReason,
  predicateDeclaresSomething,
  predicateMatchAllIsExclusive,
  RiskLevelSchema,
  ScopeClassificationSchema,
  scopePatternRejectionReason,
} from "@viberevert/session-format";
import { z } from "zod";
import { scopePatternCompileFailure } from "./scope-pattern-matcher.js";

// =============================================================================
// Declared limits
// =============================================================================

/** Maximum rules in one project policy. */
export const MAX_POLICY_RULES = 200;
/** Maximum named protected-path groups. */
export const MAX_PROTECTED_PATH_GROUPS = 50;
/** Maximum patterns in any single list. */
export const MAX_PATTERNS_PER_LIST = 100;
/** Maximum characters in one pattern. */
export const MAX_SCOPE_PATTERN_LENGTH = 256;
/** Maximum `/`-separated segments in one pattern. */
export const MAX_SCOPE_PATTERN_SEGMENTS = 32;
/** Maximum `**` occurrences in one pattern. */
export const MAX_GLOBSTARS_PER_PATTERN = 4;
/** Maximum patterns across the whole policy: the compiled-matcher budget. */
export const MAX_TOTAL_SCOPE_PATTERNS = 2000;

/** The priority a rule gets when it does not declare one. */
export const DEFAULT_RULE_PRIORITY = 100;

// =============================================================================
// Atoms
// =============================================================================

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function patternLimitFailure(pattern: string): string | undefined {
  if (pattern.length > MAX_SCOPE_PATTERN_LENGTH) {
    return `must be at most ${MAX_SCOPE_PATTERN_LENGTH} characters`;
  }
  if (pattern.split("/").length > MAX_SCOPE_PATTERN_SEGMENTS) {
    return `must have at most ${MAX_SCOPE_PATTERN_SEGMENTS} path segments`;
  }
  if (pattern.split("**").length - 1 > MAX_GLOBSTARS_PER_PATTERN) {
    return `must contain at most ${MAX_GLOBSTARS_PER_PATTERN} '**' occurrences`;
  }
  return undefined;
}

/**
 * One pattern as a user writes it.
 *
 * Three checks in a fixed order, so the message names the most useful cause:
 * the grammar first, then the declared limits, then whether the matcher can
 * actually build it. The last one is what makes the resolver total: a pattern
 * that satisfies the grammar but that picomatch refuses never reaches a
 * compiled matcher, it fails `loadConfig`.
 */
export const scopePatternInput = z.string().superRefine((value, ctx) => {
  const reason =
    scopePatternRejectionReason(value) ??
    patternLimitFailure(value) ??
    scopePatternCompileFailure(value);
  if (reason !== undefined) {
    ctx.addIssue({ code: "custom", message: reason });
  }
});

/** An input-side policy id, before the resolver adds a namespace. */
export const policyInputId = z.string().superRefine((value, ctx) => {
  const reason = policyInputIdRejectionReason(value);
  if (reason !== undefined) {
    ctx.addIssue({ code: "custom", message: reason });
  }
});

const uniquePatternList = z
  .array(scopePatternInput)
  .refine((values) => values.length > 0, {
    message: "must not be empty: omit the key instead of declaring an empty list",
  })
  .refine((values) => !hasDuplicates(values), {
    message: "must not repeat a pattern: a duplicate is a typo, not a stronger rule",
  })
  .refine((values) => values.length <= MAX_PATTERNS_PER_LIST, {
    message: `must contain at most ${MAX_PATTERNS_PER_LIST} patterns`,
  });

const uniqueClassificationList = z
  .array(ScopeClassificationSchema)
  .refine((values) => values.length > 0, { message: "must not be empty" })
  .refine((values) => !hasDuplicates(values), { message: "must not repeat a classification" });

const uniqueChangeTypeList = z
  .array(ContributionOperationSchema)
  .refine((values) => values.length > 0, { message: "must not be empty" })
  .refine((values) => !hasDuplicates(values), { message: "must not repeat a change type" });

const uniqueGroupReferenceList = z
  .array(policyInputId)
  .refine((values) => values.length > 0, { message: "must not be empty" })
  .refine((values) => !hasDuplicates(values), { message: "must not repeat a group" });

// =============================================================================
// The predicate
// =============================================================================

const PREDICATE_INPUT_SHAPE = {
  paths: uniquePatternList.optional(),
  scope_classification: uniqueClassificationList.optional(),
  change_types: uniqueChangeTypeList.optional(),
  risk_at_or_above: RiskLevelSchema.optional(),
  adds_dependency: z.boolean().optional(),
  protected_groups: uniqueGroupReferenceList.optional(),
  match_all: z.literal(true).optional(),
} as const;

/**
 * What a rule matches on, as written.
 *
 * SEVEN of the resolved form's eight predicate fields. `risk_categories` has
 * deliberately NO input spelling in step 6.
 *
 * The reason is specific rather than cautious. The resolved field is a free
 * string list, and the category registry that could validate a name lives in
 * `@viberevert/checks`, which sits ABOVE this package in the dependency order,
 * so a typo could not be caught at parse time. A predicate key where a typo
 * silently matches nothing is exactly the defect `0.8.0-beta.2` shipped with
 * `--risk` and `--finding`: accepted, documented, and unable to fire. So the
 * key waits for step 8, which owns the registry and can refuse an unknown
 * category with exact coverage. `risk_at_or_above` is safe to expose now
 * because `RiskLevelSchema` is a closed enum.
 *
 * The two refinements are IMPORTED from the resolved module rather than
 * restated. Writing the same two rules in two schemas is how they drift.
 */
export const PolicyPredicateInputSchema = z
  .strictObject(PREDICATE_INPUT_SHAPE)
  .refine(predicateDeclaresSomething, {
    message:
      "matches on nothing: a rule that applies to everything must say so with match_all: true",
  })
  .refine(predicateMatchAllIsExclusive, {
    message: "match_all is exclusive: a rule cannot both match everything and narrow",
    path: ["match_all"],
  });
export type PolicyPredicateInput = z.infer<typeof PolicyPredicateInputSchema>;

/** Input predicate keys, derived for the classification invariant. */
export const PREDICATE_INPUT_KEYS: readonly string[] = Object.keys(PREDICATE_INPUT_SHAPE).sort();

// =============================================================================
// Rules and protected-path groups
// =============================================================================

const RULE_INPUT_SHAPE = {
  /** Stable identity. Namespaced by the resolver, so it carries no `.`. */
  id: policyInputId,
  /** Lower wins. Defaults to `DEFAULT_RULE_PRIORITY`; ties break by id. */
  priority: z.int().nonnegative().optional(),
  when: PolicyPredicateInputSchema,
  decision: PolicyDecisionSchema,
} as const;

export const ProjectPolicyRuleInputSchema = z.strictObject(RULE_INPUT_SHAPE);
export type ProjectPolicyRuleInput = z.infer<typeof ProjectPolicyRuleInputSchema>;

/** Input rule keys, derived for the classification invariant. */
export const RULE_INPUT_KEYS: readonly string[] = Object.keys(RULE_INPUT_SHAPE).sort();

const PROTECTED_PATH_GROUP_INPUT_SHAPE = {
  group: policyInputId,
  patterns: uniquePatternList,
} as const;

export const ProtectedPathGroupInputSchema = z.strictObject(PROTECTED_PATH_GROUP_INPUT_SHAPE);
export type ProtectedPathGroupInput = z.infer<typeof ProtectedPathGroupInputSchema>;

/** Input group keys, derived for the classification invariant. */
export const PROTECTED_PATH_GROUP_INPUT_KEYS: readonly string[] = Object.keys(
  PROTECTED_PATH_GROUP_INPUT_SHAPE,
).sort();

// =============================================================================
// The container
// =============================================================================

function totalPatternCount(policy: {
  readonly protected_paths?: readonly { readonly patterns: readonly string[] }[] | undefined;
  readonly rules: readonly { readonly when: { readonly paths?: readonly string[] | undefined } }[];
}): number {
  let total = 0;
  for (const group of policy.protected_paths ?? []) {
    total += group.patterns.length;
  }
  for (const rule of policy.rules) {
    total += rule.when.paths?.length ?? 0;
  }
  return total;
}

const PROJECT_POLICY_INPUT_SHAPE = {
  protected_paths: z
    .array(ProtectedPathGroupInputSchema)
    .refine((groups) => groups.length > 0, {
      message: "must not be empty: omit the key instead of declaring an empty list",
    })
    .refine((groups) => groups.length <= MAX_PROTECTED_PATH_GROUPS, {
      message: `must declare at most ${MAX_PROTECTED_PATH_GROUPS} groups`,
    })
    .optional(),
  rules: z
    .array(ProjectPolicyRuleInputSchema)
    .refine((rules) => rules.length > 0, {
      message:
        "must not be empty: a policy with no rules behaves identically to no policy, so omit project_policy instead",
    })
    .refine((rules) => rules.length <= MAX_POLICY_RULES, {
      message: `must declare at most ${MAX_POLICY_RULES} rules`,
    }),
} as const;

/**
 * A whole project policy, as written.
 *
 * The four container-level refusals are the structural reading of "contradictory
 * rules are rejected". Under first-match-wins over a total order there is no
 * non-deterministic case left to reject, so what remains is either a genuine
 * identity collision or a dangling reference. Semantic REDUNDANCY is reported
 * by `explainResolvedPolicy` rather than refused, because a deliberately
 * staged catch-all is legitimate and refusing it would block a temporary
 * override.
 */
export const ProjectPolicyInputSchema = z
  .strictObject(PROJECT_POLICY_INPUT_SHAPE)
  .refine((policy) => !hasDuplicates(policy.rules.map((rule) => rule.id)), {
    message: "two rules declare the same id, and rule identity must be unique",
    path: ["rules"],
  })
  .refine((policy) => !hasDuplicates((policy.protected_paths ?? []).map((group) => group.group)), {
    message: "two protected-path groups declare the same name",
    path: ["protected_paths"],
  })
  .refine(
    (policy) => {
      const declared = new Set((policy.protected_paths ?? []).map((group) => group.group));
      return policy.rules.every((rule) =>
        (rule.when.protected_groups ?? []).every((name) => declared.has(name)),
      );
    },
    {
      message:
        "a rule references a protected-path group that this policy does not declare under protected_paths",
      path: ["rules"],
    },
  )
  .refine((policy) => totalPatternCount(policy) <= MAX_TOTAL_SCOPE_PATTERNS, {
    message: `declares more than ${MAX_TOTAL_SCOPE_PATTERNS} patterns in total`,
  });
export type ProjectPolicyInput = z.infer<typeof ProjectPolicyInputSchema>;

/** Top-level input keys, derived for the classification invariant. */
export const PROJECT_POLICY_INPUT_KEYS: readonly string[] = Object.keys(
  PROJECT_POLICY_INPUT_SHAPE,
).sort();
