// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Plain-English wording for what the authority said.
//
// M 0.9.0 step 12.
//
// =============================================================================
// Release gate 10: a basic user never needs the machine vocabulary
// =============================================================================
//
// A reader must be able to understand what happened and what to do without
// knowing what a reason code, a digest or an expansion chain is. So the human
// renderers never print those identifiers, and these maps are the only place
// the English exists.
//
// The gate is MACHINE-CHECKED rather than remembered: a test asserts that the
// default human output contains none of the registered reason-code strings,
// no digest field name and no application-mode token. It runs against
// controlled fixtures whose rule ids are proven disjoint from the registry,
// because a user may legitimately name a rule exactly `scope.path_denied` and
// a renderer printing THAT is printing a rule id the user chose, not leaking a
// reason code.
//
// =============================================================================
// Release gate 11 and principle 12: what the capability actually was
// =============================================================================
//
// Every statement here is HISTORICAL. VibeRevert observed these changes after
// they were written to disk, so nothing is described as blocked, prevented or
// stopped. `EVENT_ENFORCEMENT_EFFECT` is `detected_after_write` on every 0.9
// surface, and this wording is the user-visible half of that fact.
//
// =============================================================================
// Coverage is EXACT, over the REPORTABLE domain
// =============================================================================
//
// Both maps are keyed by a schema enum, and a test asserts each covers its
// enum exactly in both directions. Neither is keyed by `REASON_CODES`:
// demanding wording for an expansion outcome would demand English for a code
// no report can carry, which is a false coverage claim rather than a stronger
// one.

import type {
  EventOutcomeKind,
  PolicyDecision,
  ScopeClassification,
} from "@viberevert/session-format";

/**
 * How a change group stood relative to the declared scope.
 *
 * `undefined` is handled by the caller, not by a fifth entry: it means nothing
 * classified the group because no scope was declared, which is a statement
 * about the SESSION rather than about the group.
 */
export const CLASSIFICATION_COPY: Readonly<Record<ScopeClassification, string>> = {
  within_scope: "inside the scope you declared",
  outside_scope: "outside the scope you declared",
  protected: "in an area you marked as protected",
  // Not "outside": no positive envelope was declared, so there was nothing for
  // this group to be outside OF. Saying otherwise would attribute a boundary
  // the user never drew.
  unclassified: "in an area your scope does not mention",
};

/**
 * What the project policy concluded about a subject.
 *
 * `decided` is absent on purpose: its wording depends on the decision value
 * and on the rule that produced it, so it is composed by the caller from the
 * event rather than looked up. A placeholder entry here would have to be
 * generic enough to be useless.
 */
export const UNDECIDED_OUTCOME_COPY: Readonly<
  Record<Exclude<EventOutcomeKind, "decided">, string>
> = {
  // Not "no decision": a rule COULD have governed and could not be
  // evaluated, which is a different and more serious state than nothing
  // matching. Reporting it as "no decision" is what the three-valued
  // evaluator exists to avoid.
  unresolved_authority: "a rule that could have applied could not be checked",
  no_matching_rule: "no rule in your policy applied to it",
  no_policy_configured: "you have not configured a project policy",
  // A budget counts changes; a rule describes one change. Attributing a
  // budget overrun to whichever rule happened to match a group would be
  // inventing a decision.
  not_decidable_by_rule: "no rule can decide a limit like this",
};

/** What a policy decision means for the reader, stated historically. */
export const DECISION_COPY: Readonly<Record<PolicyDecision, string>> = {
  ALLOW: "your policy allows it",
  WARN: "your policy flags it",
  REQUIRE_APPROVAL: "your policy wants it reviewed",
  // DENY NEVER implies blocked. VibeRevert saw this after the change was
  // already on disk; the refusal lands at the next boundary it controls.
  DENY: "your policy does not allow it",
};

/**
 * The unresolved-violation sentence, in one place for both renderers.
 *
 * It says CONSTRAINT rather than scope, deliberately. The count is of groups
 * the authority faulted, which is a different axis from where a group's paths
 * sit: a path can be squarely inside the declared paths and still violate
 * `deletion_denied`, a protected path, or another limit the same scope
 * declares. "Left the scope" said the opposite of the standing line printed
 * beside it, which an end-to-end golden carrying a within-scope deletion made
 * visible.
 *
 * Singular and plural differ in three places, not just the noun, which is why
 * this is a function rather than a noun lookup, and why both renderers call it
 * instead of each assembling the sentence.
 *
 * HISTORICAL, like everything else here: nothing was blocked or prevented.
 */
export function violationSummarySentence(counts: {
  readonly unresolved: number;
  readonly waived: number;
  readonly exceededBudgetCount: number;
}): string {
  const { unresolved, waived, exceededBudgetCount } = counts;
  // An AGGREGATE breach belongs to no single change group, so the group-level
  // sentences are all literally true beside one. They are still misleading:
  // "No change group violated a constraint in the scope you declared" sits
  // directly above "you allowed 1, the session produced 3", and the scope did
  // declare that limit. A budget event is emitted ONLY when `actual > limit`,
  // so a non-zero count here always means something was exceeded.
  const breached =
    exceededBudgetCount === 1
      ? "the session exceeded its declared limit"
      : "the session exceeded its declared limits";

  if (unresolved === 0) {
    if (waived === 0) {
      // The two zero-unresolved histories are DIFFERENT facts. Saying nothing
      // violated a constraint when something did and was cleared is false, and
      // it contradicts the cleared-count sentence printed beside it.
      return exceededBudgetCount === 0
        ? "No change group violated a constraint in the scope you declared."
        : `No individual change group violated a scope constraint, but ${breached}.`;
    }
    // A waiver clears INDIVIDUAL violations and never an aggregate breach, so
    // the all-waived wording must not imply the limits are settled too.
    return exceededBudgetCount === 0
      ? "No scope-constraint violations remain unresolved."
      : `No individual scope-constraint violations remain unresolved, but ${breached}.`;
  }
  if (waived === 0) {
    return unresolved === 1
      ? "1 change group violated a constraint in the scope you declared, and nothing has cleared it."
      : `${String(unresolved)} change groups violated constraints in the scope you declared, and nothing has cleared them.`;
  }
  // MIXED. The unchanged wording above ends "nothing has cleared them", which
  // is true of the unresolved groups and misleading next to a cleared count, so
  // the mixed case states only what is still open and leaves the history to the
  // cleared-count sentence.
  return unresolved === 1
    ? "1 change group still has an unresolved scope-constraint violation."
    : `${String(unresolved)} change groups still have unresolved scope-constraint violations.`;
}

/**
 * "change group" or "change groups", by count.
 *
 * ONE owner, for the same reason `violationSummarySentence` is one: the phrase
 * appeared in five places across the two renderers and three of them hardcoded
 * the plural, so a single-group report said "Authority (1 change groups)" and
 * a report hiding one row said "1 more change groups". Each site choosing its
 * own noun is how two of five came out right and three did not.
 */
export function changeGroupNoun(count: number): string {
  return count === 1 ? "change group" : "change groups";
}

/**
 * What a group's standing on the SCOPE-CONSTRAINT axis is, in Markdown.
 *
 * Named for the axis rather than left bare. `not a violation` beside a line
 * reading `Policy: your policy does not allow it` says two things that sound
 * contradictory and are not: a policy DENY and a scope-constraint violation are
 * orthogonal, so a denied group genuinely is not a violation OF THE SCOPE. The
 * bare wording made the reader guess which system was meant, and the terminal
 * has no equivalent problem because it marks the axis with `[ ]` and `[!]`
 * rather than with a word.
 *
 * All THREE states name the axis, including the waived one. A bare `cleared by
 * a waiver` beside a policy DENY invites the reader to conclude the DENY was
 * cleared, which is false: `ALLOW_ONCE` clears scope-violation candidacy and
 * explicitly does not override an independently matched policy decision. The
 * group keeps its reason codes and the policy rule may still deny it.
 */
export function scopeViolationStandingCopy(args: {
  readonly faulted: boolean;
  readonly waived: boolean;
}): string {
  if (!args.faulted) return "not a scope-constraint violation";
  return args.waived
    ? "scope-constraint violation cleared by a waiver"
    : "unresolved scope-constraint violation";
}
