// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Turning an evaluation into persisted integrity events.
//
// M 0.9.0 step 9.
//
// =============================================================================
// What this module may read, and why that is the whole point
// =============================================================================
//
// A persisted decision may derive ONLY from the session-bound authority
// snapshot and the step 8 evaluation. Never from live configuration. That is
// roadmap gate 2, and it is asserted three ways in
// `authority-source-invariant.test.ts`:
//
//   - BEHAVIOURALLY, by producing byte-identical events with
//     `.viberevert.yml` deleted and again with it widened mid-session;
//   - by SIGNATURE, with an AST assertion that this function's parameter type
//     has exactly the members below;
//   - by IMPORTS, with an AST assertion that this module imports nothing from
//     `node:*` and nothing from `@viberevert/core`. Signature purity alone
//     would permit a transitive configuration read.
//
// So the import list here is load-bearing rather than incidental. It is
// `@viberevert/session-format` for the schemas and the digest, and one type
// import from the evaluator. Nothing else.
//
// =============================================================================
// Every refusal is RETURNED
// =============================================================================
//
// Same contract as the evaluator: a data-integrity failure is a typed value,
// not a throw. The caller aborts report publication on one, which is the only
// honest response, because the two states this field already has are taken.
// `[]` means authority was evaluated and had no subjects, and ABSENCE means no
// bound authority. Encoding a failure as either would overwrite a meaning a
// reader depends on.
//
// =============================================================================
// Events are keyed by OUTCOME, and the key is a canonical tuple
// =============================================================================
//
// One event per distinct outcome, carrying every group that reached it, so a
// 4000-group session where everything matched one rule produces one event.
//
// The key covers every outcome-specific field, `undetermined_by` included: two
// groups whose undetermined sets differ have genuinely different outcomes, and
// collapsing them would describe one group's situation as the other's.
//
// It is an explicit tuple rather than `JSON.stringify` of the outcome, for the
// reason the policy resolver already recorded about predicate equality: object
// key order depends on construction order, so a stringified key would make two
// identical outcomes built differently compare unequal. The accompanying test
// asserts the tuple covers every field of every arm, so a new field fails the
// build rather than silently merging two outcomes.

import {
  type AuthoritySnapshot,
  EVENT_CAPABILITY_TIMING,
  EVENT_ENFORCEMENT_EFFECT,
  type EventFinding,
  type EventOutcome,
  type GroupEvidence,
  type IntegrityEvent,
  initialAuthorityDigest,
  type ReasonCode,
} from "@viberevert/session-format";

import type { ChangeGroupEvaluation, ScopeEvaluationResult } from "./scope-evaluator.js";

// =============================================================================
// Input and output
// =============================================================================

/**
 * What identifies the report these events will be published in.
 *
 * `reportId` and `contributionSha256` are resolved once by the caller, upstream
 * of both this producer and the report builder, so one run cannot stamp two
 * different values into one artifact.
 */
export interface AuthorityDecisionBinding {
  readonly sessionId: string;
  readonly reportId: string;
  readonly contributionSha256: string;
}

export interface AuthorityDecisionInput {
  readonly evaluation: ScopeEvaluationResult;
  readonly authority: AuthoritySnapshot;
  readonly binding: AuthorityDecisionBinding;
  /**
   * The run's single resolved timestamp, which the report also uses as its
   * `written_at`. The wrapper refines them equal, so a second clock read here
   * could straddle a second boundary and fail that refine in production while
   * passing under a fixed test clock.
   */
  readonly evaluatedAt: string;
}

export type AuthorityDecisionFailure =
  | {
      /**
       * The evaluation was computed from a different contribution or a
       * different authority than this binding names.
       *
       * Without this check, step 9 could stamp the current report's identity
       * onto an evaluation of something else, and nothing in the artifact would
       * show it. The authority half compares the digest the EVALUATOR derived
       * against the one this producer derives from the snapshot IT was handed,
       * which is what proves the two saw the same authority.
       */
      readonly code: "evaluation_binding_mismatch";
      readonly field: "source_contribution_sha256" | "initial_authority_digest";
      readonly expected: string;
      readonly actual: string;
    }
  | {
      /**
       * The events would not partition the evaluation's change-group universe
       * exactly once.
       *
       * A group with two outcomes is two contradictory statements about one
       * change, and a group with none is a change the report silently says
       * nothing about. Returned rather than thrown, so it follows the same
       * contract as the mismatch above.
       */
      readonly code: "evaluation_group_partition_mismatch";
      readonly missing_change_group_ids: readonly string[];
      readonly duplicated_change_group_ids: readonly string[];
    }
  | {
      /**
       * A decided outcome names a rule the bound policy does not declare.
       *
       * Unreachable while the evaluator reads its rules from the same snapshot,
       * and checked anyway: the alternative is inventing a provenance, which
       * would put a rule identity into a persisted record that no policy
       * contains.
       */
      readonly code: "decided_rule_not_in_policy";
      readonly rule_id: string;
    };

export type AuthorityDecisionOutcome =
  | { readonly outcome: "produced"; readonly events: readonly IntegrityEvent[] }
  | { readonly outcome: "failed"; readonly failure: AuthorityDecisionFailure };

// =============================================================================
// The outcome of one group, and its canonical key
// =============================================================================

/** The field names the canonical key covers, per arm. Asserted by test. */
export const OUTCOME_KEY_FIELDS: Readonly<Record<EventOutcome["kind"], readonly string[]>> = {
  decided: ["decision", "rule.rule_id"],
  unresolved_authority: ["undetermined_by"],
  no_matching_rule: [],
  no_policy_configured: [],
  not_decidable_by_rule: [],
};

function canonicalOutcomeKey(outcome: EventOutcome, codes: readonly ReasonCode[]): string {
  // An explicit tuple per arm: kind, then that arm's fields in a fixed order,
  // then the codes. Never a stringified object.
  const parts: string[] =
    outcome.kind === "decided"
      ? [outcome.kind, outcome.decision, outcome.rule.rule_id]
      : outcome.kind === "unresolved_authority"
        ? [outcome.kind, ...outcome.undetermined_by]
        : [outcome.kind];
  return JSON.stringify([parts, [...codes]]);
}

/**
 * The outcome one evaluated group reached.
 *
 * `unresolved_authority` is checked BEFORE a first match is honoured, which is
 * the whole correction: a matched rule reached past a higher-precedence rule
 * that could not be evaluated is not proven to govern, so it must not be
 * recorded as a decision.
 */
function outcomeForGroup(
  group: ChangeGroupEvaluation,
  policyPresent: boolean,
  rulesById: ReadonlyMap<string, { readonly provenance: IntegrityRuleProvenance }>,
): EventOutcome | AuthorityDecisionFailure {
  if (!policyPresent) {
    return { kind: "no_policy_configured" };
  }
  if (group.undetermined_by.length > 0) {
    return { kind: "unresolved_authority", undetermined_by: [...group.undetermined_by] };
  }
  const matched = group.first_matched_rule_id;
  if (matched === undefined) {
    return { kind: "no_matching_rule" };
  }
  const rule = rulesById.get(matched);
  if (rule === undefined) {
    return { code: "decided_rule_not_in_policy", rule_id: matched };
  }
  const verdict = group.rules.find((r) => r.rule_id === matched);
  if (verdict === undefined) {
    return { code: "decided_rule_not_in_policy", rule_id: matched };
  }
  return { kind: "decided", decision: verdict.decision, rule: rule.provenance };
}

type IntegrityRuleProvenance = IntegrityEvent extends { outcome: infer O }
  ? O extends { kind: "decided"; rule: infer R }
    ? R
    : never
  : never;

function isFailure(
  value: EventOutcome | AuthorityDecisionFailure,
): value is AuthorityDecisionFailure {
  return "code" in value;
}

// =============================================================================
// The producer
// =============================================================================

/**
 * Builds the integrity events for one evaluation.
 *
 * Pure and total. Deterministic: groups keep the contribution's canonical
 * order, events are emitted in the order their keys first appear and then
 * sorted, and every list inside an event is sorted.
 */
export function produceIntegrityEvents(input: AuthorityDecisionInput): AuthorityDecisionOutcome {
  const { evaluation, authority, binding, evaluatedAt } = input;

  // ---- binding, before anything is built ---------------------------------
  if (evaluation.source_contribution_sha256 !== binding.contributionSha256) {
    return {
      outcome: "failed",
      failure: {
        code: "evaluation_binding_mismatch",
        field: "source_contribution_sha256",
        expected: binding.contributionSha256,
        actual: evaluation.source_contribution_sha256,
      },
    };
  }
  const derived = initialAuthorityDigest(binding.sessionId, authority);
  if (evaluation.initial_authority_digest !== derived) {
    return {
      outcome: "failed",
      failure: {
        code: "evaluation_binding_mismatch",
        field: "initial_authority_digest",
        expected: derived,
        actual: evaluation.initial_authority_digest,
      },
    };
  }

  const policyPresent = evaluation.evaluated.policy;
  const rulesById = new Map(
    (authority.policy?.rules ?? []).map((rule) => [rule.provenance.rule_id, rule]),
  );

  // ---- bucket groups by outcome ------------------------------------------
  interface Bucket {
    readonly outcome: EventOutcome;
    readonly codes: readonly ReasonCode[];
    readonly groups: GroupEvidence[];
    readonly groupIds: string[];
  }
  const buckets = new Map<string, Bucket>();
  for (const group of evaluation.groups) {
    const outcome = outcomeForGroup(group, policyPresent, rulesById);
    if (isFailure(outcome)) {
      return { outcome: "failed", failure: outcome };
    }
    const key = canonicalOutcomeKey(outcome, group.reason_codes);
    const evidence: GroupEvidence = {
      change_group_id: group.change_group_id,
      paths: group.paths.map((p) => ({ path: p.path, reason_codes: [...p.reason_codes] })),
    };
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, {
        outcome,
        codes: [...group.reason_codes],
        groups: [evidence],
        groupIds: [group.change_group_id],
      });
    } else {
      bucket.groups.push(evidence);
      bucket.groupIds.push(group.change_group_id);
    }
  }

  // ---- the partition, checked before any event is published --------------
  const universe = evaluation.groups.map((g) => g.change_group_id);
  const counts = new Map<string, number>();
  for (const bucket of buckets.values()) {
    for (const id of bucket.groupIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const missing = universe.filter((id) => (counts.get(id) ?? 0) === 0);
  const duplicated = [...counts.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  if (missing.length > 0 || duplicated.length > 0) {
    return {
      outcome: "failed",
      failure: {
        code: "evaluation_group_partition_mismatch",
        missing_change_group_ids: missing,
        duplicated_change_group_ids: duplicated.sort(),
      },
    };
  }

  const common = {
    report_id: binding.reportId,
    source_contribution_sha256: binding.contributionSha256,
    initial_authority_digest: derived,
    evaluated_at: evaluatedAt,
    capability_timing: EVENT_CAPABILITY_TIMING,
    enforcement_effect: EVENT_ENFORCEMENT_EFFECT,
  } as const;

  // ---- materialize ------------------------------------------------------
  const events: IntegrityEvent[] = [];
  for (const bucket of [...buckets.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const [, value] = bucket;
    const groupIds = new Set(value.groupIds);
    // Each finding ONCE per event, with the groups it reached INSIDE this
    // event. A finding spanning two events appears in both, with each event
    // naming only its own groups, which is what the schema refines.
    const findings: EventFinding[] = evaluation.findings
      .filter((f) => f.change_group_ids.some((id) => groupIds.has(id)))
      .map((f) => ({
        rule_id: f.rule_id,
        affected_paths: [...f.affected_paths],
        eligibility: f.eligibility,
        attributed_change_group_ids: f.change_group_ids.filter((id) => groupIds.has(id)),
      }));
    events.push({
      ...common,
      reason_codes: [...value.codes],
      subject: {
        kind: "change_groups",
        groups: [...value.groups].sort((a, b) => (a.change_group_id < b.change_group_id ? -1 : 1)),
      },
      outcome: value.outcome,
      findings,
    });
  }

  // ---- authority-wide budgets, additional and separate -------------------
  for (const violation of evaluation.aggregate_violations) {
    events.push({
      ...common,
      reason_codes: [violation.reason_code],
      subject: {
        kind: "authority_budget",
        constraint: violation.constraint,
        limit: violation.limit,
        actual: violation.actual,
        contributing_change_group_ids: [...violation.contributing_change_group_ids].sort(),
      },
      // No rule can decide a budget: every predicate describes a CHANGE, and a
      // budget is not a change. That is the honest outcome rather than
      // attributing the violation to whichever rule happened to match a group.
      outcome: { kind: "not_decidable_by_rule" },
      findings: [],
    });
  }

  return { outcome: "produced", events };
}
