// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 9: the producer that turns an evaluation into persisted events.
//
// The fixtures here are typed `ScopeEvaluationResult` values, which is the
// right granularity for the outcome table and the grouping key. What they
// CANNOT prove is that a real evaluation flows through: that is
// `scope-evaluator-real-artifacts.test.ts`, which runs the real `start` and
// `end` and the real `check`, and reads the events back off disk.

import type { AuthoritySnapshot, IntegrityEvent } from "@viberevert/session-format";
import {
  AuthoritySnapshotSchema,
  effectiveScopeDigest,
  IntegrityEventSchema,
  initialAuthorityDigest,
  projectPolicyDigest,
  scopeContractDigest,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import {
  type AuthorityDecisionBinding,
  OUTCOME_KEY_FIELDS,
  produceIntegrityEvents,
} from "../src/authority-decision-producer.js";
import type {
  AttributedFinding,
  ChangeGroupEvaluation,
  ScopeEvaluationResult,
} from "../src/scope-evaluator.js";

const SESSION_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const REPORT_ID = SESSION_ID;
const CONTRIBUTION_SHA = "a".repeat(64);
const NOW = "2026-01-01T00:00:00Z";

function groupId(n: number): string {
  return `cg_${String(n).repeat(64).slice(0, 64)}`;
}

/** A snapshot with one policy rule, built THROUGH its schema. */
function snapshotWith(ruleIds: readonly string[]): AuthoritySnapshot {
  const policy = {
    protected_path_groups: [],
    rules: [...ruleIds].sort().map((id, index) => ({
      predicate: { match_all: true as const },
      decision: "DENY" as const,
      provenance: {
        rule_id: id,
        origin: "local_project" as const,
        layer: "project" as const,
        priority: 100 + index,
      },
    })),
  };
  return AuthoritySnapshotSchema.parse({ policy, policy_digest: projectPolicyDigest(policy) });
}

/** The scope-only fixture's digest, from the helper the schema re-verifies with. */
const SCOPE_CONTRACT = {
  paths: { allowed: ["src/**"], denied: [] as string[], protected: [] as string[] },
};
const SCOPE_DIGEST = scopeContractDigest(SCOPE_CONTRACT);
// The GOVERNING digest is in the effective-scope domain, not the scope-contract
// domain: domain separation means the two differ over one contract, and the
// producer compares against the effective one.
const EFFECTIVE_DIGEST = effectiveScopeDigest(SCOPE_CONTRACT);

const SNAPSHOT = snapshotWith(["project.deny", "project.other"]);
const AUTHORITY_DIGEST = initialAuthorityDigest(SESSION_ID, SNAPSHOT);

/** A scope, no policy: the third evaluation mode. */
const SCOPE_ONLY_SNAPSHOT = AuthoritySnapshotSchema.parse({
  scope: {
    contract: SCOPE_CONTRACT,
    acceptance: { kind: "config_declared", authorized_at: NOW },
  },
  scope_digest: SCOPE_DIGEST,
});

const BINDING: AuthorityDecisionBinding = {
  sessionId: SESSION_ID,
  reportId: REPORT_ID,
  contributionSha256: CONTRIBUTION_SHA,
  // M 0.9.0 step 10b: `[]` is the common case, a session that never expanded.
  appliedAuthorityEvents: [],
};

/**
 * One evaluated group.
 *
 * `unmatched` rather than `first_matched_rule_id: undefined`: under
 * `exactOptionalPropertyTypes` an explicitly present `undefined` is a
 * different thing from absence, and absence is what "no rule matched" means.
 */
function group(
  overrides: Partial<ChangeGroupEvaluation> = {},
  unmatched = false,
): ChangeGroupEvaluation {
  if (unmatched) {
    const { first_matched_rule_id: _omitted, ...base } = group(overrides);
    return base;
  }
  return {
    change_group_id: groupId(1),
    paths: [
      {
        path: "docs/a.md",
        reason_codes: ["scope.path_outside_declared_scope"],
        matched_protected_groups: [],
        deletion_denied: false,
      },
    ],
    classification: "outside_scope",
    scope_violation_candidate: true,
    change_types: ["modified"],
    risk: { categories: [], rule_ids: [], excluded_context_rule_ids: [] },
    rules: [
      {
        rule_id: "project.deny",
        priority: 100,
        decision: "DENY",
        verdict: "matched",
        fields: [{ field: "match_all", verdict: "matched", matched_values: [] }],
      },
    ],
    first_matched_rule_id: "project.deny",
    undetermined_by: [],
    reason_codes: ["policy.rule_matched", "scope.path_outside_declared_scope"],
    ...overrides,
  };
}

function evaluation(overrides: Partial<ScopeEvaluationResult> = {}): ScopeEvaluationResult {
  return {
    source_contribution_sha256: CONTRIBUTION_SHA,
    initial_authority_digest: AUTHORITY_DIGEST,
    // `SNAPSHOT` is policy-only, so there is no governing scope. The producer
    // cross-checks presence against the snapshot it was handed, which is what
    // makes "the evaluation judged a scope this authority does not declare" a
    // typed failure rather than a silently published claim.
    evaluated: { scope: false, policy: true },
    applied_waiver_sequences: [],
    groups: [group()],
    aggregate_violations: [],
    reason_codes: ["policy.rule_matched", "scope.path_outside_declared_scope"],
    findings: [],
    ...overrides,
  };
}

function produced(result: ScopeEvaluationResult, authority = SNAPSHOT): readonly IntegrityEvent[] {
  const out = produceIntegrityEvents({
    evaluation: result,
    authority,
    binding: BINDING,
    evaluatedAt: NOW,
  });
  if (out.outcome !== "produced") {
    throw new Error(`expected events, got ${out.failure.code}`);
  }
  // Every event is parsed, so a producer that built something the persisted
  // schema refuses fails HERE rather than at the report boundary.
  for (const event of out.events) {
    expect(() => IntegrityEventSchema.parse(event)).not.toThrow();
  }
  return out.events;
}

function failureOf(result: ScopeEvaluationResult, authority = SNAPSHOT): string {
  const out = produceIntegrityEvents({
    evaluation: result,
    authority,
    binding: BINDING,
    evaluatedAt: NOW,
  });
  if (out.outcome !== "failed") throw new Error("expected a failure");
  return out.failure.code;
}

// =============================================================================
// The five outcomes, each with its producer
// =============================================================================

describe("every outcome arm has a producer", () => {
  it("decided, citing the rule from the BOUND policy", () => {
    const events = produced(evaluation());
    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toEqual({
      kind: "decided",
      decision: "DENY",
      rule: {
        rule_id: "project.deny",
        origin: "local_project",
        layer: "project",
        priority: 100,
      },
    });
    // The provenance is LOOKED UP, never invented: it equals the snapshot's.
    const fromSnapshot = SNAPSHOT.policy?.rules.find(
      (r) => r.provenance.rule_id === "project.deny",
    );
    if (events[0]?.outcome.kind !== "decided") throw new Error("wrong arm");
    expect(events[0].outcome.rule).toEqual(fromSnapshot?.provenance);
  });

  it("unresolved_authority, which BEATS a first match", () => {
    // The correction that matters: a matched rule reached past a
    // higher-precedence rule that could not be evaluated is not proven to
    // govern, so it must not be recorded as a decision at all.
    const events = produced(
      evaluation({
        groups: [group({ undetermined_by: ["project.other"] })],
      }),
    );
    expect(events[0]?.outcome).toEqual({
      kind: "unresolved_authority",
      undetermined_by: ["project.other"],
    });
  });

  it("no_matching_rule", () => {
    const events = produced(
      evaluation({
        groups: [group({ reason_codes: [] }, true)],
      }),
    );
    expect(events[0]?.outcome).toEqual({ kind: "no_matching_rule" });
    // And an empty code list survives, which is the state the schema had to be
    // widened for.
    expect(events[0]?.reason_codes).toEqual([]);
  });

  it("no_policy_configured, on a scope-only session", () => {
    // The evaluation must cite the digest of THIS snapshot. Having to compute
    // it is the binding doing its job: an evaluation judged against one
    // authority cannot be published against another.
    const events = produced(
      evaluation({
        initial_authority_digest: initialAuthorityDigest(SESSION_ID, SCOPE_ONLY_SNAPSHOT),
        evaluated: { scope: true, policy: false },
        governing_scope_digest: EFFECTIVE_DIGEST,
        groups: [group({ rules: [] }, true)],
      }),
      SCOPE_ONLY_SNAPSHOT,
    );
    expect(events[0]?.outcome).toEqual({ kind: "no_policy_configured" });
  });

  it("not_decidable_by_rule, for a budget", () => {
    const events = produced(
      evaluation({
        aggregate_violations: [
          {
            constraint: "max_files",
            limit: 1,
            actual: 2,
            reason_code: "scope.budget_files_exceeded",
            contributing_change_group_ids: [groupId(1)],
          },
        ],
      }),
    );
    expect(events).toHaveLength(2);
    const budget = events.find((e) => e.subject.kind === "authority_budget");
    expect(budget?.outcome).toEqual({ kind: "not_decidable_by_rule" });
    expect(budget?.reason_codes).toEqual(["scope.budget_files_exceeded"]);
    // No rule can decide a budget, and the event carries no findings either.
    expect(budget?.findings).toEqual([]);
  });
});

// =============================================================================
// Grouping
// =============================================================================

describe("events are keyed by outcome", () => {
  it("collapses many groups sharing one outcome into ONE event", () => {
    // The sizing property. 4000 groups under one rule is one event, not four
    // thousand, and the group evidence inside it is linear.
    const groups = Array.from({ length: 4000 }, (_, i) =>
      group({ change_group_id: groupId(1).slice(0, 3) + String(i).padStart(61, "0") }),
    );
    const events = produced(evaluation({ groups }));
    expect(events).toHaveLength(1);
    if (events[0]?.subject.kind !== "change_groups") throw new Error("wrong subject");
    expect(events[0].subject.groups).toHaveLength(4000);
  });

  it("SPLITS two groups whose undetermined_by differs", () => {
    // The key covers every outcome-specific field. Collapsing these would
    // describe one group's situation as the other's.
    const events = produced(
      evaluation({
        groups: [
          group({ change_group_id: groupId(1), undetermined_by: ["project.other"] }),
          group({ change_group_id: groupId(2), undetermined_by: ["project.deny"] }),
        ],
      }),
    );
    expect(events).toHaveLength(2);
    const sets = events.map((e) =>
      e.outcome.kind === "unresolved_authority" ? e.outcome.undetermined_by : [],
    );
    expect(sets.map((s) => [...s]).sort()).toEqual([["project.deny"], ["project.other"]]);
  });

  it("SPLITS two groups whose reason codes differ", () => {
    const events = produced(
      evaluation({
        groups: [
          group({ change_group_id: groupId(1) }),
          group({ change_group_id: groupId(2), reason_codes: ["policy.rule_matched"] }),
        ],
      }),
    );
    expect(events).toHaveLength(2);
  });

  it("records the key fields of every outcome arm", () => {
    // The anti-rot guard on the canonical key: a new field on an arm must be
    // added to the recorded list, which is what keeps the grouping honest.
    expect(Object.keys(OUTCOME_KEY_FIELDS).sort()).toEqual([
      "decided",
      "no_matching_rule",
      "no_policy_configured",
      "not_decidable_by_rule",
      "unresolved_authority",
    ]);
    expect(OUTCOME_KEY_FIELDS.decided).toEqual(["decision", "rule.rule_id"]);
    expect(OUTCOME_KEY_FIELDS.unresolved_authority).toEqual(["undetermined_by"]);
  });
});

// =============================================================================
// Evidence
// =============================================================================

describe("finding evidence is normalized once per event", () => {
  const spanning: AttributedFinding = {
    rule_id: "secrets.regex",
    affected_paths: ["docs/a.md", "src/b.ts"],
    eligibility: "authoritative_policy_eligible",
    change_group_ids: [groupId(1), groupId(2)],
  };

  it("stores a finding ONCE, with the groups it reached", () => {
    // Not once per group: a finding touching N groups would otherwise persist
    // N copies of its N paths.
    const events = produced(
      evaluation({
        groups: [group({ change_group_id: groupId(1) }), group({ change_group_id: groupId(2) })],
        findings: [spanning],
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.findings).toHaveLength(1);
    expect(events[0]?.findings[0]?.attributed_change_group_ids).toEqual([groupId(1), groupId(2)]);
    // The full path set, because the pair is the finding's identity.
    expect(events[0]?.findings[0]?.affected_paths).toEqual(["docs/a.md", "src/b.ts"]);
  });

  it("narrows attribution to the groups each EVENT carries", () => {
    // A finding spanning two events appears in both, naming only that event's
    // groups, which is what the schema refines.
    const events = produced(
      evaluation({
        groups: [
          group({ change_group_id: groupId(1) }),
          group({ change_group_id: groupId(2), reason_codes: ["policy.rule_matched"] }),
        ],
        findings: [spanning],
      }),
    );
    expect(events).toHaveLength(2);
    for (const event of events) {
      if (event.subject.kind !== "change_groups") throw new Error("wrong subject");
      const carried = event.subject.groups.map((g) => g.change_group_id);
      expect(event.findings[0]?.attributed_change_group_ids).toEqual(carried);
    }
  });

  it("NAMES a context-only finding as excluded", () => {
    // Obligation 6 of the policy contract, satisfiable from the artifact
    // alone. The evaluator gives it no risk weight; the event still says it
    // was there and why it did not count.
    const events = produced(
      evaluation({
        findings: [
          {
            rule_id: "scope-expansion.payments",
            affected_paths: ["docs/a.md"],
            eligibility: "context_only",
            change_group_ids: [groupId(1)],
          },
        ],
      }),
    );
    expect(events[0]?.findings[0]?.eligibility).toBe("context_only");
  });

  it("carries path evidence per alias, with its codes", () => {
    const events = produced(evaluation());
    if (events[0]?.subject.kind !== "change_groups") throw new Error("wrong subject");
    expect(events[0].subject.groups[0]?.paths).toEqual([
      { path: "docs/a.md", reason_codes: ["scope.path_outside_declared_scope"] },
    ]);
  });
});

// =============================================================================
// Failures, all returned
// =============================================================================

describe("every refusal is a returned failure", () => {
  it("refuses an evaluation of a DIFFERENT contribution", () => {
    expect(failureOf(evaluation({ source_contribution_sha256: "f".repeat(64) }))).toBe(
      "evaluation_binding_mismatch",
    );
  });

  it("refuses an evaluation judged against a DIFFERENT authority", () => {
    // The half a caller-supplied digest could not provide: the producer
    // derives the digest from the snapshot IT was handed and compares.
    expect(failureOf(evaluation({ initial_authority_digest: "e".repeat(64) }))).toBe(
      "evaluation_binding_mismatch",
    );
  });

  it("refuses a decided outcome naming a rule the policy does not declare", () => {
    expect(
      failureOf(evaluation({ groups: [group({ first_matched_rule_id: "project.ghost" })] })),
    ).toBe("decided_rule_not_in_policy");
  });

  it("names which binding field mismatched", () => {
    const out = produceIntegrityEvents({
      evaluation: evaluation({ source_contribution_sha256: "f".repeat(64) }),
      authority: SNAPSHOT,
      binding: BINDING,
      evaluatedAt: NOW,
    });
    if (out.outcome !== "failed") throw new Error("expected a failure");
    if (out.failure.code !== "evaluation_binding_mismatch") throw new Error("wrong code");
    expect(out.failure.field).toBe("source_contribution_sha256");
    expect(out.failure.actual).toBe("f".repeat(64));
    expect(out.failure.expected).toBe(CONTRIBUTION_SHA);
  });
});

// =============================================================================
// Determinism and the partition
// =============================================================================

describe("the producer is deterministic and total", () => {
  const many = evaluation({
    groups: [
      group({ change_group_id: groupId(2) }),
      group({ change_group_id: groupId(1), reason_codes: ["policy.rule_matched"] }),
      group({ change_group_id: groupId(3) }),
    ],
    aggregate_violations: [
      {
        constraint: "max_deletions",
        limit: 0,
        actual: 1,
        reason_code: "scope.deletion_limit_exceeded",
        contributing_change_group_ids: [groupId(3)],
      },
    ],
  });

  it("partitions the group universe exactly once", () => {
    const events = produced(many);
    const ids = events
      .filter((e) => e.subject.kind === "change_groups")
      .flatMap((e) => (e.subject.kind === "change_groups" ? e.subject.groups : []))
      .map((g) => g.change_group_id);
    expect([...ids].sort()).toEqual([groupId(1), groupId(2), groupId(3)]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("produces byte-identical output twice", () => {
    expect(JSON.stringify(produced(many))).toBe(JSON.stringify(produced(many)));
  });

  it("mutates nothing it was given", () => {
    const before = JSON.stringify(many);
    produced(many);
    expect(JSON.stringify(many)).toBe(before);
  });

  it("stamps the SUPPLIED timestamp on every event", () => {
    for (const event of produced(many)) {
      expect(event.evaluated_at).toBe(NOW);
      expect(event.capability_timing).toBe("post_write");
      expect(event.enforcement_effect).toBe("detected_after_write");
      expect(event.initial_authority_digest).toBe(AUTHORITY_DIGEST);
    }
  });
});

describe("the authority binding is produced here, and disagreement is a failure", () => {
  it("carries the applied events and the governing digest onto the binding", () => {
    // M 0.9.0 step 10b. The binding comes from the SAME producer as the events,
    // because the report schema refines every event's copied digests against
    // it, and two producers of one fact is a defect shape already paid for.
    // M 0.9.0 step 12 added `application`: the list holds applied expansions
    // AND applied waivers, and a reader that cannot tell them apart cannot
    // say whether the declared scope was widened.
    const applied = [
      { sequence: 3, event_digest: "f".repeat(64), application: "EXPAND_SESSION_SCOPE" },
    ] as const;
    const out = produceIntegrityEvents({
      evaluation: evaluation({
        initial_authority_digest: initialAuthorityDigest(SESSION_ID, SCOPE_ONLY_SNAPSHOT),
        evaluated: { scope: true, policy: false },
        governing_scope_digest: EFFECTIVE_DIGEST,
        groups: [group({ rules: [] }, true)],
      }),
      authority: SCOPE_ONLY_SNAPSHOT,
      binding: { ...BINDING, appliedAuthorityEvents: applied },
      evaluatedAt: NOW,
    });
    expect(out.outcome).toBe("produced");
    if (out.outcome !== "produced") return;
    expect(out.binding.governing_scope_digest).toBe(EFFECTIVE_DIGEST);
    expect(out.binding.applied_authority_events).toEqual(applied);
    // Every event copies the single digest, so an adapter holding one event can
    // still say what governed it.
    for (const event of out.events) {
      expect(event.governing_scope_digest).toBe(EFFECTIVE_DIGEST);
    }
  });

  it("refuses an evaluation that judged a scope this authority does not declare", () => {
    // `SNAPSHOT` is policy-only. An evaluation claiming a governing scope
    // against it read a different authority than the producer was handed.
    expect(failureOf(evaluation({ governing_scope_digest: EFFECTIVE_DIGEST }))).toBe(
      "governing_scope_disagreement",
    );
  });

  it("refuses a governing scope that moved with no applied record behind it", () => {
    // Authority appearing with no event behind it is the one thing the whole
    // chain exists to prevent.
    expect(
      failureOf(
        evaluation({
          initial_authority_digest: initialAuthorityDigest(SESSION_ID, SCOPE_ONLY_SNAPSHOT),
          evaluated: { scope: true, policy: false },
          governing_scope_digest: "a".repeat(64),
          groups: [group({ rules: [] }, true)],
        }),
        SCOPE_ONLY_SNAPSHOT,
      ),
    ).toBe("governing_scope_disagreement");
  });

  it("refuses a waiver the applied-event list does not contain", () => {
    // The report schema refines exactly this, so producing it would fail the
    // parse later with a worse message. Caught where the inputs are in hand.
    const out = produceIntegrityEvents({
      evaluation: evaluation({
        initial_authority_digest: initialAuthorityDigest(SESSION_ID, SCOPE_ONLY_SNAPSHOT),
        evaluated: { scope: true, policy: false },
        governing_scope_digest: EFFECTIVE_DIGEST,
        groups: [group({ rules: [], waived_by_sequence: 7 }, true)],
      }),
      authority: SCOPE_ONLY_SNAPSHOT,
      binding: BINDING,
      evaluatedAt: NOW,
    });
    expect(out.outcome).toBe("failed");
    if (out.outcome !== "failed") return;
    expect(out.failure.code).toBe("waiver_not_in_applied_events");
  });
});
