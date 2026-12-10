// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 11: `policy test` and `evaluateScope` answer identically.
//
// =============================================================================
// Why this is the test that matters
// =============================================================================
//
// `viberevert policy test` exists to tell an operator what their policy would
// decide. If it could disagree with the evaluator that decides real sessions,
// it would be worse than no command at all: it would teach a confident wrong
// answer, and the operator would discover the truth only after an agent had
// already crossed the scope.
//
// So this compares the EXACT fields, not a summary and not a "winner":
// `first_matched_rule_id`, the provisional decision, `undetermined_by` and
// every rule's field verdicts. The hypothetical path and the real path are
// given subjects that describe the same change, and anything that makes them
// diverge fails here.
//
// It also pins the three risk states, because that is where the two paths
// legitimately differ: a real evaluation always knows its finding stream, and a
// hypothetical one may not.

import {
  AuthoritySnapshotSchema,
  CONTRIBUTION_FILE_SCHEMA_VERSION,
  type PathState,
  type ProjectPolicyRule,
  projectPolicyDigest,
  type ResolvedProjectPolicy,
  type SessionContributionEntry,
  type SessionContributionFile,
  type SessionScopeContract,
  scopeContractDigest,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { evaluateHypothetical, evaluateScope, type GroupRisk } from "../src/scope-evaluator.js";

const SESSION_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CHECKPOINT_ID = "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CONTRIBUTION_SHA = "c".repeat(64);
const GROUP = `cg_${"1".repeat(64)}`;
const ABSENT: PathState = { worktree: { kind: "absent" }, index: { kind: "absent" } };

const CONTRACT: SessionScopeContract = {
  paths: { allowed: ["src/**"], denied: [], protected: [".github/**"] },
};

function rule(
  id: string,
  predicate: ProjectPolicyRule["predicate"],
  decision: ProjectPolicyRule["decision"],
  priority: number,
): ProjectPolicyRule {
  return {
    predicate,
    decision,
    provenance: {
      rule_id: `project.${id}`,
      origin: "local_project",
      layer: "project",
      priority,
    },
  };
}

function policyOf(rules: readonly ProjectPolicyRule[]): ResolvedProjectPolicy {
  return {
    protected_path_groups: [],
    rules: [...rules].sort((a, b) => (a.provenance.rule_id < b.provenance.rule_id ? -1 : 1)),
  } as ResolvedProjectPolicy;
}

function entry(path: string): SessionContributionEntry {
  return {
    path,
    operation: "modified",
    facets: [],
    change_group_id: GROUP,
    before: ABSENT,
    after: ABSENT,
    content_delta: { kind: "none" },
  };
}

function contributionOf(paths: readonly string[]): SessionContributionFile {
  return {
    schema_version: CONTRIBUTION_FILE_SCHEMA_VERSION,
    session_id: SESSION_ID,
    checkpoint_id: CHECKPOINT_ID,
    before_head_sha: "0".repeat(40),
    after_head_sha: "abcdef0123456789abcdef0123456789abcdef01",
    captured_at: "2026-05-04T10:30:11Z",
    ended_at: "2026-05-04T11:00:00Z",
    entries: [...paths].sort().map(entry),
  };
}

/**
 * The real path, with a KNOWN finding stream.
 *
 * `findings: []` is not "unknown": the stream exists and is empty, which is
 * exactly what `--risk none` means on the hypothetical side.
 */
function realVerdict(
  paths: readonly string[],
  policy: ResolvedProjectPolicy,
  contract: SessionScopeContract | undefined,
) {
  const authority = AuthoritySnapshotSchema.parse({
    ...(contract !== undefined
      ? {
          scope: {
            contract,
            acceptance: { kind: "config_declared", authorized_at: "2026-05-04T10:30:00Z" },
          },
          scope_digest: scopeContractDigest(contract),
        }
      : {}),
    policy,
    policy_digest: projectPolicyDigest(policy),
  });
  const out = evaluateScope({
    contribution: contributionOf(paths),
    contributionSha256: CONTRIBUTION_SHA,
    authority,
    findings: { kind: "raw", findings: [] },
  });
  if (out.outcome !== "evaluated") throw new Error(`real path failed: ${out.failure.code}`);
  const group = out.result.groups.find((g) => g.change_group_id === GROUP);
  if (group === undefined) throw new Error("no group");
  return group;
}

/** The hypothetical path. `risk` mirrors whatever the real path knew. */
function hypotheticalVerdict(
  paths: readonly string[],
  policy: ResolvedProjectPolicy,
  contract: SessionScopeContract | undefined,
  risk: GroupRisk | undefined,
) {
  const out = evaluateHypothetical({
    subject: { paths: [...paths].sort(), changeTypes: ["modified"], risk },
    policy,
    ...(contract !== undefined ? { contract } : { contract: undefined }),
  });
  if (out.outcome !== "evaluated") throw new Error(`hypothetical failed: ${out.failure.code}`);
  return out.verdict;
}

/** A known-and-empty finding stream, which is what the real path had. */
const KNOWN_EMPTY: GroupRisk = {
  categories: [],
  rule_ids: [],
  excluded_context_rule_ids: [],
};

/** Compare the EXACT fields, never a summary. */
function expectParity(
  paths: readonly string[],
  policy: ResolvedProjectPolicy,
  contract: SessionScopeContract | undefined,
): void {
  const real = realVerdict(paths, policy, contract);
  const hypothetical = hypotheticalVerdict(paths, policy, contract, KNOWN_EMPTY);

  expect(hypothetical.first_matched_rule_id).toBe(real.first_matched_rule_id);
  expect(hypothetical.undetermined_by).toEqual(real.undetermined_by);
  expect(hypothetical.classification).toBe(real.classification);
  // Field verdicts, rule by rule, in precedence order.
  expect(hypothetical.rules.map((r) => r.rule_id)).toEqual(real.rules.map((r) => r.rule_id));
  expect(JSON.stringify(hypothetical.rules)).toBe(JSON.stringify(real.rules));
  // And the provisional decision, which only exists when something matched.
  const realDecision = real.rules.find((r) => r.rule_id === real.first_matched_rule_id)?.decision;
  expect(hypothetical.provisional_decision).toBe(realDecision);
}

describe("the hypothetical and the real evaluator agree", () => {
  it("on a path inside the declared scope", () => {
    expectParity(
      ["src/a.ts"],
      policyOf([
        rule("outside", { scope_classification: ["outside_scope"] }, "DENY", 10),
        rule("baseline", { match_all: true }, "ALLOW", 100),
      ]),
      CONTRACT,
    );
  });

  it("on a path outside it", () => {
    expectParity(
      ["docs/guide.md"],
      policyOf([
        rule("outside", { scope_classification: ["outside_scope"] }, "DENY", 10),
        rule("baseline", { match_all: true }, "ALLOW", 100),
      ]),
      CONTRACT,
    );
  });

  it("on a protected path, where protected beats allowed", () => {
    expectParity(
      [".github/workflows/ci.yml"],
      policyOf([
        rule("protect", { scope_classification: ["protected"] }, "DENY", 10),
        rule("baseline", { match_all: true }, "ALLOW", 100),
      ]),
      CONTRACT,
    );
  });

  it("on a MULTI-PATH subject, which is what a rename group is", () => {
    // The worst alias governs. A single-path hypothetical would have reported
    // the wrong classification for every rename out of a protected area.
    expectParity(
      [".github/workflows/ci.yml", "src/a.ts"],
      policyOf([
        rule("protect", { scope_classification: ["protected"] }, "DENY", 10),
        rule("baseline", { match_all: true }, "ALLOW", 100),
      ]),
      CONTRACT,
    );
  });

  it("on a path predicate rather than a classification predicate", () => {
    expectParity(
      ["src/payments/charge.ts"],
      policyOf([
        rule("payments", { paths: ["src/payments/**"] }, "REQUIRE_APPROVAL", 10),
        rule("baseline", { match_all: true }, "ALLOW", 100),
      ]),
      CONTRACT,
    );
  });

  it("when NOTHING matches, so there is no first match at all", () => {
    const policy = policyOf([rule("payments", { paths: ["src/payments/**"] }, "DENY", 10)]);
    const real = realVerdict(["src/a.ts"], policy, CONTRACT);
    const hypothetical = hypotheticalVerdict(["src/a.ts"], policy, CONTRACT, KNOWN_EMPTY);
    expect(real.first_matched_rule_id).toBeUndefined();
    expect(hypothetical.first_matched_rule_id).toBeUndefined();
    expect(hypothetical.provisional_decision).toBeUndefined();
    expect(hypothetical.undetermined_by).toEqual(real.undetermined_by);
  });

  it("with NO declared scope, where a classification predicate is not evaluable", () => {
    // The middle evaluation mode. A scope-dependent predicate is never read as
    // satisfied, and both paths must say so identically.
    const policy = policyOf([
      rule("outside", { scope_classification: ["outside_scope"] }, "DENY", 10),
      rule("baseline", { match_all: true }, "ALLOW", 100),
    ]);
    const real = realVerdict(["docs/guide.md"], policy, undefined);
    const hypothetical = hypotheticalVerdict(["docs/guide.md"], policy, undefined, KNOWN_EMPTY);

    const realField = real.rules
      .find((r) => r.rule_id === "project.outside")
      ?.fields.find((f) => f.field === "scope_classification");
    expect(realField?.verdict).toBe("not_evaluable");
    expect(JSON.stringify(hypothetical.rules)).toBe(JSON.stringify(real.rules));
    // And the first match is NOT presented as governing, because a
    // higher-precedence rule could not be evaluated.
    expect(hypothetical.first_matched_rule_id).toBe("project.baseline");
    expect(hypothetical.undetermined_by).toEqual(["project.outside"]);
  });
});

describe("the three risk states", () => {
  const RISKY = policyOf([
    rule("high", { risk_at_or_above: "high" }, "DENY", 10),
    rule("baseline", { match_all: true }, "ALLOW", 100),
  ]);

  function fieldVerdict(risk: GroupRisk | undefined, field: string) {
    const verdict = hypotheticalVerdict(["src/a.ts"], RISKY, CONTRACT, risk);
    return verdict.rules
      .find((r) => r.rule_id === "project.high")
      ?.fields.find((f) => f.field === field)?.verdict;
  }

  it("UNKNOWN risk is not_evaluable, not not_matched", () => {
    // Reporting a definite `not_matched` because the operator was silent would
    // answer a question they did not ask.
    expect(fieldVerdict(undefined, "risk_at_or_above")).toBe("not_evaluable");
  });

  it("a KNOWN EMPTY stream is a definite not_matched, matching the real path", () => {
    expect(fieldVerdict(KNOWN_EMPTY, "risk_at_or_above")).toBe("not_matched");
    const real = realVerdict(["src/a.ts"], RISKY, CONTRACT);
    expect(
      real.rules
        .find((r) => r.rule_id === "project.high")
        ?.fields.find((f) => f.field === "risk_at_or_above")?.verdict,
    ).toBe("not_matched");
  });

  it("a level at or above matches", () => {
    expect(fieldVerdict({ ...KNOWN_EMPTY, level: "critical" }, "risk_at_or_above")).toBe("matched");
  });

  it("unknown risk leaves the first match UNPROVEN", () => {
    const verdict = hypotheticalVerdict(["src/a.ts"], RISKY, CONTRACT, undefined);
    expect(verdict.first_matched_rule_id).toBe("project.baseline");
    expect(verdict.undetermined_by).toEqual(["project.high"]);
  });

  it("unknown risk is also not_evaluable for a category predicate", () => {
    const policy = policyOf([
      rule("cats", { risk_categories: ["migration"] }, "DENY", 10),
      rule("baseline", { match_all: true }, "ALLOW", 100),
    ]);
    const verdict = hypotheticalVerdict(["src/a.ts"], policy, CONTRACT, undefined);
    expect(
      verdict.rules
        .find((r) => r.rule_id === "project.cats")
        ?.fields.find((f) => f.field === "risk_categories")?.verdict,
    ).toBe("not_evaluable");
  });
});

describe("determinism", () => {
  it("path order does not change the answer", () => {
    const policy = policyOf([
      rule("protect", { scope_classification: ["protected"] }, "DENY", 10),
      rule("baseline", { match_all: true }, "ALLOW", 100),
    ]);
    const a = hypotheticalVerdict(
      [".github/workflows/ci.yml", "src/a.ts"],
      policy,
      CONTRACT,
      KNOWN_EMPTY,
    );
    const b = hypotheticalVerdict(
      ["src/a.ts", ".github/workflows/ci.yml"],
      policy,
      CONTRACT,
      KNOWN_EMPTY,
    );
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
