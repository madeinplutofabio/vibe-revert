// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 0B: project policy in its resolved persisted form.

import { describe, expect, it } from "vitest";

import {
  PolicyPredicateSchema,
  ProjectPolicyRuleSchema,
  ProtectedPathGroupSchema,
  RESOLVED_PROJECT_POLICY_KEYS,
  ResolvedProjectPolicySchema,
  rulePermitsAcceptance,
} from "../src/index.js";

const PROVENANCE = {
  rule_id: "ci.protect",
  origin: "local_project",
  layer: "project",
  priority: 0,
} as const;

function rule(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    predicate: { paths: ["src/**"] },
    decision: "WARN",
    provenance: PROVENANCE,
    ...overrides,
  };
}

describe("PolicyPredicate", () => {
  it("accepts any single narrowing key", () => {
    expect(PolicyPredicateSchema.safeParse({ paths: ["src/**"] }).success).toBe(true);
    expect(PolicyPredicateSchema.safeParse({ adds_dependency: true }).success).toBe(true);
    expect(PolicyPredicateSchema.safeParse({ risk_at_or_above: "high" }).success).toBe(true);
    expect(PolicyPredicateSchema.safeParse({ change_types: ["deleted"] }).success).toBe(true);
    expect(
      PolicyPredicateSchema.safeParse({ scope_classification: ["outside_scope"] }).success,
    ).toBe(true);
  });

  it("refuses a predicate that narrows on nothing", () => {
    expect(PolicyPredicateSchema.safeParse({}).success).toBe(false);
  });

  it("refuses an EMPTY optional array on every array key", () => {
    // The defect this closes: `{ paths: [] }` satisfies the at-least-one-key
    // refinement while matching nothing, so it reads as a deliberate rule and
    // behaves as no rule at all.
    const keys = [
      "paths",
      "scope_classification",
      "change_types",
      "risk_categories",
      "protected_groups",
    ];
    for (const key of keys) {
      expect(
        PolicyPredicateSchema.safeParse({ [key]: [] }).success,
        `${key}: [] must be refused`,
      ).toBe(false);
    }
  });

  it("refuses an unsorted array", () => {
    expect(PolicyPredicateSchema.safeParse({ paths: ["b/**", "a/**"] }).success).toBe(false);
  });

  it("accepts match_all as the explicit catch-all", () => {
    expect(PolicyPredicateSchema.safeParse({ match_all: true }).success).toBe(true);
  });

  it("refuses match_all: false", () => {
    // `false` would be a third state meaning nothing. The only reason to write
    // the key is to say "everything".
    expect(PolicyPredicateSchema.safeParse({ match_all: false }).success).toBe(false);
  });

  it("refuses match_all combined with any narrowing", () => {
    expect(PolicyPredicateSchema.safeParse({ match_all: true, paths: ["src/**"] }).success).toBe(
      false,
    );
  });

  it("refuses an unknown predicate key", () => {
    expect(PolicyPredicateSchema.safeParse({ author: "claude" }).success).toBe(false);
  });

  it("refuses a change type the contribution format cannot produce", () => {
    expect(PolicyPredicateSchema.safeParse({ change_types: ["moved"] }).success).toBe(false);
    expect(PolicyPredicateSchema.safeParse({ change_types: ["type_changed"] }).success).toBe(true);
  });
});

describe("ProjectPolicyRule", () => {
  it("accepts a well-formed rule", () => {
    expect(ProjectPolicyRuleSchema.safeParse(rule()).success).toBe(true);
  });

  it("has NO reason_code field", () => {
    // The substance of the fourth correction. A rule that could name its own
    // code could claim `scope.path_protected` having matched on paths, which
    // would put false machine evidence into a decision record.
    expect(
      ProjectPolicyRuleSchema.safeParse(rule({ reason_code: "scope.path_protected" })).success,
    ).toBe(false);
  });

  it("carries rule identity only inside provenance", () => {
    expect(ProjectPolicyRuleSchema.safeParse(rule({ rule_id: "x" })).success).toBe(false);
    const parsed = ProjectPolicyRuleSchema.parse(rule());
    expect(parsed.provenance.rule_id).toBe("ci.protect");
  });

  it("refuses a user-supplied origin or layer outside the resolver's enum", () => {
    // 0A's ruling: these are resolver-owned. A rule naming `remote` today is a
    // rule claiming an inheritance layer that does not exist.
    expect(
      ProjectPolicyRuleSchema.safeParse(rule({ provenance: { ...PROVENANCE, origin: "remote" } }))
        .success,
    ).toBe(false);
    expect(
      ProjectPolicyRuleSchema.safeParse(
        rule({ provenance: { ...PROVENANCE, layer: "organization" } }),
      ).success,
    ).toBe(false);
  });
});

describe("rulePermitsAcceptance", () => {
  it("permits ALLOW and WARN only", () => {
    expect(rulePermitsAcceptance(ProjectPolicyRuleSchema.parse(rule({ decision: "ALLOW" })))).toBe(
      true,
    );
    expect(rulePermitsAcceptance(ProjectPolicyRuleSchema.parse(rule({ decision: "WARN" })))).toBe(
      true,
    );
  });

  it("refuses DENY and REQUIRE_APPROVAL", () => {
    // DENY authorizes nothing by definition. REQUIRE_APPROVAL means a human
    // decided, which is recorded as `user_accepted_proposal` instead.
    expect(rulePermitsAcceptance(ProjectPolicyRuleSchema.parse(rule({ decision: "DENY" })))).toBe(
      false,
    );
    expect(
      rulePermitsAcceptance(ProjectPolicyRuleSchema.parse(rule({ decision: "REQUIRE_APPROVAL" }))),
    ).toBe(false);
  });
});

describe("ProtectedPathGroup", () => {
  it("requires a non-empty pattern list", () => {
    expect(ProtectedPathGroupSchema.safeParse({ group_id: "ci", patterns: [] }).success).toBe(
      false,
    );
    expect(
      ProtectedPathGroupSchema.safeParse({ group_id: "ci", patterns: [".github/**"] }).success,
    ).toBe(true);
  });
});

describe("ResolvedProjectPolicy", () => {
  const GROUP = { group_id: "ci", patterns: [".github/workflows/**"] };

  function policy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { protected_path_groups: [GROUP], rules: [rule()], ...overrides };
  }

  it("accepts a policy with one rule and no groups", () => {
    expect(
      ResolvedProjectPolicySchema.safeParse({ protected_path_groups: [], rules: [rule()] }).success,
    ).toBe(true);
  });

  it("refuses an EMPTY rule list", () => {
    // One spelling per state: a zero-rule policy behaves identically to no
    // policy, and the authority snapshot's field is optional for exactly that.
    expect(
      ResolvedProjectPolicySchema.safeParse({ protected_path_groups: [], rules: [] }).success,
    ).toBe(false);
  });

  it("refuses rules out of rule_id order or with a duplicate id", () => {
    const a = rule({ provenance: { ...PROVENANCE, rule_id: "a.one" } });
    const b = rule({ provenance: { ...PROVENANCE, rule_id: "b.two" } });
    expect(ResolvedProjectPolicySchema.safeParse(policy({ rules: [a, b] })).success).toBe(true);
    expect(ResolvedProjectPolicySchema.safeParse(policy({ rules: [b, a] })).success).toBe(false);
    expect(ResolvedProjectPolicySchema.safeParse(policy({ rules: [a, a] })).success).toBe(false);
  });

  it("refuses groups out of order or with a duplicate id", () => {
    const ci = { group_id: "ci", patterns: [".github/**"] };
    const db = { group_id: "db", patterns: ["db/**"] };
    expect(
      ResolvedProjectPolicySchema.safeParse(policy({ protected_path_groups: [ci, db] })).success,
    ).toBe(true);
    expect(
      ResolvedProjectPolicySchema.safeParse(policy({ protected_path_groups: [db, ci] })).success,
    ).toBe(false);
    expect(
      ResolvedProjectPolicySchema.safeParse(policy({ protected_path_groups: [ci, ci] })).success,
    ).toBe(false);
  });

  it("refuses a predicate referencing an undeclared protected group", () => {
    const referencing = rule({ predicate: { protected_groups: ["nosuch"] } });
    expect(ResolvedProjectPolicySchema.safeParse(policy({ rules: [referencing] })).success).toBe(
      false,
    );
  });

  it("accepts a predicate referencing a declared protected group", () => {
    const referencing = rule({ predicate: { protected_groups: ["ci"] } });
    expect(ResolvedProjectPolicySchema.safeParse(policy({ rules: [referencing] })).success).toBe(
      true,
    );
  });

  it("gives rules a TOTAL order even when priorities tie", () => {
    // Determinism is the claim release gate 12 rests on: the winning rule must
    // be explainable, and a winner decided by map iteration is not. Priority
    // ascending, ties broken by rule_id, and rule_id is unique by refinement,
    // so no two rules can ever compare equal.
    const first = rule({ provenance: { ...PROVENANCE, rule_id: "a.one", priority: 10 } });
    const second = rule({ provenance: { ...PROVENANCE, rule_id: "b.two", priority: 10 } });
    const parsed = ResolvedProjectPolicySchema.parse(policy({ rules: [first, second] }));
    const ordered = [...parsed.rules].sort((x, y) =>
      x.provenance.priority !== y.provenance.priority
        ? x.provenance.priority - y.provenance.priority
        : x.provenance.rule_id < y.provenance.rule_id
          ? -1
          : 1,
    );
    expect(ordered.map((r) => r.provenance.rule_id)).toEqual(["a.one", "b.two"]);
  });

  it("refuses an unknown top-level key", () => {
    expect(ResolvedProjectPolicySchema.safeParse(policy({ inherits: "org" })).success).toBe(false);
  });

  it("exposes the top-level keys the digest coverage test compares against", () => {
    expect(RESOLVED_PROJECT_POLICY_KEYS).toEqual(["protected_path_groups", "rules"]);
  });
});
