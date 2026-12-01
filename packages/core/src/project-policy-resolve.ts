// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The single translation from written project policy to resolved project
// policy, plus precedence and the explanation of what is in force.
//
// M 0.9.0 step 6.
//
// =============================================================================
// PROJECT policy, not CHECK policy
// =============================================================================
//
// `policy-resolve.ts` in this same package resolves check toggles and risk
// thresholds and is exposed to agents as the locked `get_policy` MCP tool. That
// is configuration resolution and a different subject. See that file's header.
//
// =============================================================================
// The resolver is TOTAL
// =============================================================================
//
// Given an input that satisfies `ProjectPolicyInputSchema` it cannot fail.
// Every refusal, including the declared limits, group-reference integrity and
// pattern compilability, is a refinement on the input schema, so it surfaces as
// a `ConfigValidationError` from `loadConfig`. That is deliberate: a second
// failure path here would be a second place for the two to disagree about what
// is acceptable.
//
// `resolveProjectPolicy` still parses its own output through
// `ResolvedProjectPolicySchema` before returning it. Not belt-and-braces
// politeness: it is the post-condition that makes "total" an assertion rather
// than a claim, and it is the only thing standing between a future bug here and
// a malformed authority record being digested.
//
// =============================================================================
// Storage order and precedence order are DIFFERENT
// =============================================================================
//
// `ResolvedProjectPolicySchema` requires `rules` sorted by
// `provenance.rule_id`, which is what makes the policy digest canonical:
// reordering a configuration file must not change the digest. Precedence is
// `priority` ascending then `rule_id` ascending, and it is DERIVED by
// `compareRulePrecedence`, never read off the stored array. A reader that
// mistakes storage position for precedence would get the wrong winner, so the
// two are kept visibly apart.
//
// =============================================================================
// First match wins
// =============================================================================
//
// Not most-restrictive-wins. Most-restrictive makes `priority` decorative and
// makes the thing real policy needs most inexpressible: a narrow allowance
// inside a broad denial. Under first-match-wins the author controls that with
// priority, and exactly one rule is responsible for any outcome, which is what
// release gate 12's explainability requires.
//
// What this module does NOT do: name the winning rule for a change. That needs
// a subject, which means change groups, which arrive with the evaluator in step
// 8. What is explainable here is the policy in force and the order it is in.

import {
  composeNamespacedPolicyId,
  type PolicyDecision,
  type PolicyPredicate,
  PROJECT_LAYER_NAMESPACE,
  type ProjectPolicyRule,
  type ResolvedProjectPolicy,
  ResolvedProjectPolicySchema,
  type RuleLayer,
  type RuleOrigin,
} from "@viberevert/session-format";
import {
  DEFAULT_RULE_PRIORITY,
  type ProjectPolicyInput,
  type ProjectPolicyRuleInput,
} from "./project-policy-input.js";

/** The origin the resolver assigns. 0.9.0 has exactly one. */
const RESOLVED_ORIGIN: RuleOrigin = "local_project";
/** The layer the resolver assigns. 0.9.0 has exactly one. */
const RESOLVED_LAYER: RuleLayer = "project";

/**
 * Sorts without trimming and without deduping.
 *
 * Not `normalizeStringArray`: that trims, and a pattern is not a label. A
 * leading space can name a real file, so rewriting the author's own
 * declaration behind their back is the thing this codebase refuses to do.
 * Duplicates are already refused by the input schema, so there is nothing to
 * collapse here either. The comparator is the default code-unit order, which is
 * the same order `isSortedUniqueStringArray` requires.
 */
function sortedCopy(values: readonly string[]): string[] {
  return [...values].sort();
}

/**
 * Builds one resolved rule.
 *
 * Written as ONE expression with conditional spreads rather than a
 * `Record<string, unknown>` filled by member assignment, because that form
 * satisfies neither tool: Biome's `useLiteralKeys` demands dot access while
 * tsc's `noPropertyAccessFromIndexSignature` forbids it on an index signature,
 * so there is no spelling of the assignment form that passes both.
 *
 * A conditional spread suppresses TypeScript's excess-property check, which bit
 * step 5b twice. It is safe here only because the result is deliberately typed
 * `unknown` and goes through `ResolvedProjectPolicySchema.parse`, which is
 * strict: a misspelled key becomes a parse failure rather than a silent extra
 * field. Returning a typed object instead would LOOK safer and would in fact
 * let a typo through at the spread.
 */
function resolveRule(rule: ProjectPolicyRuleInput): unknown {
  const when = rule.when;
  return {
    predicate: {
      ...(when.paths !== undefined ? { paths: sortedCopy(when.paths) } : {}),
      ...(when.scope_classification !== undefined
        ? { scope_classification: sortedCopy(when.scope_classification) }
        : {}),
      ...(when.change_types !== undefined ? { change_types: sortedCopy(when.change_types) } : {}),
      ...(when.risk_at_or_above !== undefined ? { risk_at_or_above: when.risk_at_or_above } : {}),
      ...(when.adds_dependency !== undefined ? { adds_dependency: when.adds_dependency } : {}),
      // Each reference is rewritten to the namespaced form, because the group
      // it points at was namespaced too. The resolved schema's
      // reference-integrity refinement is what catches a half-applied rewrite.
      ...(when.protected_groups !== undefined
        ? {
            protected_groups: sortedCopy(
              when.protected_groups.map((name) =>
                composeNamespacedPolicyId(PROJECT_LAYER_NAMESPACE, name),
              ),
            ),
          }
        : {}),
      ...(when.match_all !== undefined ? { match_all: when.match_all } : {}),
    },
    decision: rule.decision,
    provenance: {
      rule_id: composeNamespacedPolicyId(PROJECT_LAYER_NAMESPACE, rule.id),
      origin: RESOLVED_ORIGIN,
      layer: RESOLVED_LAYER,
      priority: rule.priority ?? DEFAULT_RULE_PRIORITY,
    },
  };
}

/**
 * Resolves a written policy into its persisted form.
 *
 * Three things happen and nothing else: every list is sorted into the canonical
 * order the resolved atoms require, every id is namespaced, and the
 * resolver-owned provenance fields are attached. No defaulting that the input
 * schema did not already declare, and no normalization of a user's own text.
 */
export function resolveProjectPolicy(input: ProjectPolicyInput): ResolvedProjectPolicy {
  const groups = (input.protected_paths ?? []).map((group) => ({
    group_id: composeNamespacedPolicyId(PROJECT_LAYER_NAMESPACE, group.group),
    patterns: sortedCopy(group.patterns),
  }));
  groups.sort((a, b) => (a.group_id < b.group_id ? -1 : a.group_id > b.group_id ? 1 : 0));

  const rules = input.rules.map(resolveRule) as { provenance: { rule_id: string } }[];
  rules.sort((a, b) =>
    a.provenance.rule_id < b.provenance.rule_id
      ? -1
      : a.provenance.rule_id > b.provenance.rule_id
        ? 1
        : 0,
  );

  return ResolvedProjectPolicySchema.parse({ protected_path_groups: groups, rules });
}

// =============================================================================
// Precedence
// =============================================================================

/**
 * Total order over resolved rules: `priority` ascending, then `rule_id`
 * ascending.
 *
 * It is total rather than merely deterministic, and that distinction carries
 * the explainability claim: `rule_id` is unique by refinement, so no two rules
 * ever compare equal and the winner never depends on array order or map
 * iteration.
 */
export function compareRulePrecedence(a: ProjectPolicyRule, b: ProjectPolicyRule): number {
  if (a.provenance.priority !== b.provenance.priority) {
    return a.provenance.priority - b.provenance.priority;
  }
  return a.provenance.rule_id < b.provenance.rule_id
    ? -1
    : a.provenance.rule_id > b.provenance.rule_id
      ? 1
      : 0;
}

/** The rules in precedence order. Does not mutate the stored array. */
export function rulesInPrecedenceOrder(
  policy: ResolvedProjectPolicy,
): readonly ProjectPolicyRule[] {
  return [...policy.rules].sort(compareRulePrecedence);
}

// =============================================================================
// Predicate equality, by canonical tuple
// =============================================================================

const ABSENT = Symbol("absent-predicate-field");

type PredicateSlot = typeof ABSENT | string | boolean | readonly string[];

/**
 * A predicate as a fixed-width tuple, for comparison.
 *
 * Explicitly NOT `JSON.stringify`. Two reasons, and the first alone is
 * sufficient: object key order would make equality depend on construction
 * order, so two identical predicates built differently would compare unequal.
 * The second is that a stringified comparison cannot distinguish a present
 * `false` from an absent field, which is why `??` is used rather than a
 * truthiness test.
 *
 * Element-wise array comparison is sound because `resolveProjectPolicy` has
 * already sorted every list into one canonical order.
 *
 * The slot list is written out rather than derived from a key array, because a
 * typed predicate has no index signature and reaching it with a `string` key
 * would need a cast. The accompanying test asserts the tuple width equals
 * `POLICY_PREDICATE_KEYS.length`, so a ninth predicate field cannot be added
 * without a slot.
 */
function canonicalPredicateTuple(predicate: PolicyPredicate): readonly PredicateSlot[] {
  return [
    predicate.paths ?? ABSENT,
    predicate.scope_classification ?? ABSENT,
    predicate.change_types ?? ABSENT,
    predicate.risk_categories ?? ABSENT,
    predicate.risk_at_or_above ?? ABSENT,
    predicate.adds_dependency ?? ABSENT,
    predicate.protected_groups ?? ABSENT,
    predicate.match_all ?? ABSENT,
  ];
}

/** The tuple width, exported so the drift test can compare it to the schema. */
export const CANONICAL_PREDICATE_TUPLE_WIDTH = 8;

function slotsEqual(left: PredicateSlot, right: PredicateSlot): boolean {
  const leftIsArray = Array.isArray(left);
  const rightIsArray = Array.isArray(right);
  if (leftIsArray || rightIsArray) {
    if (!leftIsArray || !rightIsArray) {
      return false;
    }
    if (left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => value === right[index]);
  }
  return left === right;
}

/** Whether two resolved predicates match on exactly the same thing. */
export function predicatesEqual(left: PolicyPredicate, right: PolicyPredicate): boolean {
  const leftTuple = canonicalPredicateTuple(left);
  const rightTuple = canonicalPredicateTuple(right);
  return leftTuple.every((slot, index) => slotsEqual(slot, rightTuple[index] ?? ABSENT));
}

// =============================================================================
// Explanation
// =============================================================================

/** How one resolved rule stands in the policy that is in force. */
export interface PolicyRuleExplanation {
  readonly rule_id: string;
  readonly priority: number;
  readonly origin: RuleOrigin;
  readonly layer: RuleLayer;
  readonly decision: PolicyDecision;
  /** What the rule matches on, rendered for a human. */
  readonly matches_on: readonly string[];
  /** An earlier rule with the SAME predicate and the SAME decision. */
  readonly redundant_with?: string;
  /**
   * An earlier rule with the same predicate and a DIFFERENT decision, which
   * therefore shadows this one. Reported independently of priority: under
   * first-match-wins the earlier rule in precedence order always wins, so an
   * exact predicate repeated later can never fire whether the priorities are
   * equal or not.
   */
  readonly conflicts_with?: string;
  /** An earlier `match_all` rule, after which nothing can be reached. */
  readonly unreachable_after?: string;
}

/** The whole policy in force, in precedence order. */
export interface PolicyResolutionExplanation {
  readonly rules: readonly PolicyRuleExplanation[];
}

function renderMatchesOn(predicate: PolicyPredicate): readonly string[] {
  if (predicate.match_all === true) {
    return ["every change (match_all)"];
  }
  const parts: string[] = [];
  if (predicate.paths !== undefined) {
    parts.push(`paths ${predicate.paths.join(", ")}`);
  }
  if (predicate.scope_classification !== undefined) {
    parts.push(`scope classification ${predicate.scope_classification.join(", ")}`);
  }
  if (predicate.change_types !== undefined) {
    parts.push(`change types ${predicate.change_types.join(", ")}`);
  }
  if (predicate.risk_categories !== undefined) {
    parts.push(`risk categories ${predicate.risk_categories.join(", ")}`);
  }
  if (predicate.risk_at_or_above !== undefined) {
    parts.push(`risk at or above ${predicate.risk_at_or_above}`);
  }
  if (predicate.adds_dependency !== undefined) {
    parts.push(`adds a dependency: ${String(predicate.adds_dependency)}`);
  }
  if (predicate.protected_groups !== undefined) {
    parts.push(`protected groups ${predicate.protected_groups.join(", ")}`);
  }
  return parts;
}

/**
 * Explains the policy in force: every rule in precedence order, with the
 * conditions that make a rule pointless or unreachable.
 *
 * None of the three flags is a refusal. A deliberately staged catch-all is
 * legitimate, and refusing redundancy would block a temporary override, so the
 * author is told rather than stopped. The flags are independent booleans, not
 * one enum, because a rule can be both shadowed by an exact duplicate and
 * unreachable behind an earlier catch-all, and collapsing them would hide one.
 */
export function explainResolvedPolicy(policy: ResolvedProjectPolicy): PolicyResolutionExplanation {
  const ordered = rulesInPrecedenceOrder(policy);
  const rules: PolicyRuleExplanation[] = ordered.map((rule, index) => {
    const earlier = ordered.slice(0, index);
    const sameShape = earlier.find((candidate) =>
      predicatesEqual(candidate.predicate, rule.predicate),
    );
    const catchAll = earlier.find((candidate) => candidate.predicate.match_all === true);
    const redundant = sameShape !== undefined && sameShape.decision === rule.decision;
    const conflicting = sameShape !== undefined && sameShape.decision !== rule.decision;
    return {
      rule_id: rule.provenance.rule_id,
      priority: rule.provenance.priority,
      origin: rule.provenance.origin,
      layer: rule.provenance.layer,
      decision: rule.decision,
      matches_on: renderMatchesOn(rule.predicate),
      ...(redundant && sameShape !== undefined
        ? { redundant_with: sameShape.provenance.rule_id }
        : {}),
      ...(conflicting && sameShape !== undefined
        ? { conflicts_with: sameShape.provenance.rule_id }
        : {}),
      ...(catchAll !== undefined ? { unreachable_after: catchAll.provenance.rule_id } : {}),
    };
  });
  return { rules };
}

// =============================================================================
// The input-to-resolved classification
// =============================================================================

/**
 * How one key is treated by the translation.
 *
 * Five classes rather than a bidirectional map, because the two shapes are
 * ASYMMETRIC on purpose and a map cannot express that: some resolved keys have
 * no input spelling at all, and two input keys land at a different depth than
 * they started.
 */
export type PolicyKeyTreatment =
  | "direct"
  | "renamed"
  | "folded_into_provenance"
  | "resolver_owned"
  | "intentionally_unavailable";

export interface PolicyKeyClassification {
  readonly treatment: PolicyKeyTreatment;
  /**
   * The full input path, relative to `project_policy`. Absent exactly for
   * `resolver_owned` and `intentionally_unavailable`.
   */
  readonly input?: string;
  /** The full resolved path, relative to the `ResolvedProjectPolicy` root. */
  readonly resolved: string;
  readonly note?: string;
}

/**
 * Every key on both sides of the translation, classified exactly once.
 *
 * FULL PATHS, not local field names, so an ancestor rename is visible in the
 * row rather than implied. The accompanying test derives both key sets by
 * walking the two schemas and asserts each derived key appears here exactly
 * once, in both directions. Adding a field to either schema without
 * classifying it fails; classifying one twice fails.
 */
export const INPUT_TO_RESOLVED_CLASSIFICATION: readonly PolicyKeyClassification[] = [
  // -- direct -------------------------------------------------------------
  { treatment: "direct", input: "rules", resolved: "rules" },
  { treatment: "direct", input: "rules[].decision", resolved: "rules[].decision" },
  {
    treatment: "direct",
    input: "protected_paths[].patterns",
    resolved: "protected_path_groups[].patterns",
    note: "sorted by the resolver; never trimmed",
  },
  {
    treatment: "direct",
    input: "rules[].when.paths",
    resolved: "rules[].predicate.paths",
    note: "sorted by the resolver; never trimmed",
  },
  {
    treatment: "direct",
    input: "rules[].when.scope_classification",
    resolved: "rules[].predicate.scope_classification",
    note: "sorted by the resolver",
  },
  {
    treatment: "direct",
    input: "rules[].when.change_types",
    resolved: "rules[].predicate.change_types",
    note: "sorted by the resolver",
  },
  {
    treatment: "direct",
    input: "rules[].when.risk_at_or_above",
    resolved: "rules[].predicate.risk_at_or_above",
  },
  {
    treatment: "direct",
    input: "rules[].when.adds_dependency",
    resolved: "rules[].predicate.adds_dependency",
  },
  {
    treatment: "direct",
    input: "rules[].when.protected_groups",
    resolved: "rules[].predicate.protected_groups",
    note: "the KEY is direct, but each VALUE is rewritten to the namespaced group id",
  },
  {
    treatment: "direct",
    input: "rules[].when.match_all",
    resolved: "rules[].predicate.match_all",
  },

  // -- renamed ------------------------------------------------------------
  {
    treatment: "renamed",
    input: "protected_paths",
    resolved: "protected_path_groups",
    note: "the written form drops the word 'groups', which the nesting already says",
  },
  {
    treatment: "renamed",
    input: "protected_paths[].group",
    resolved: "protected_path_groups[].group_id",
    note: "namespaced by the resolver",
  },
  {
    treatment: "renamed",
    input: "rules[].when",
    resolved: "rules[].predicate",
    note: "'predicate' is jargon in a configuration file",
  },

  // -- folded into provenance --------------------------------------------
  {
    treatment: "folded_into_provenance",
    input: "rules[].id",
    resolved: "rules[].provenance.rule_id",
    note: "namespaced by the resolver, which is why an input id may not contain a '.'",
  },
  {
    treatment: "folded_into_provenance",
    input: "rules[].priority",
    resolved: "rules[].provenance.priority",
    note: "defaults to DEFAULT_RULE_PRIORITY when the author omits it",
  },

  // -- resolver owned -----------------------------------------------------
  {
    treatment: "resolver_owned",
    resolved: "rules[].provenance",
    note: "the container itself has no written form",
  },
  {
    treatment: "resolver_owned",
    resolved: "rules[].provenance.origin",
    note: "input configuration cannot set or spoof it: the strict schema rejects the key",
  },
  {
    treatment: "resolver_owned",
    resolved: "rules[].provenance.layer",
    note: "resolver owned for the same reason, and a separate axis from origin",
  },

  // -- intentionally unavailable ------------------------------------------
  {
    treatment: "intentionally_unavailable",
    resolved: "rules[].predicate.risk_categories",
    note: "owner step 8: the category registry lives in @viberevert/checks, which this package cannot import, so a typo could not be refused at parse time",
  },
];
