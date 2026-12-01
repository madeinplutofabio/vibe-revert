// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: the written project-policy surface.
//
// Every limit is asserted at the boundary AND one past it, because an
// off-by-one in a limit is invisible otherwise. The structural refusals are
// asserted individually rather than as one "rejects bad input" case, since each
// is a separate decision with its own reason and its own message.

import { describe, expect, it } from "vitest";

import { ConfigSchema } from "../src/config.js";
import {
  MAX_GLOBSTARS_PER_PATTERN,
  MAX_PATTERNS_PER_LIST,
  MAX_POLICY_RULES,
  MAX_PROTECTED_PATH_GROUPS,
  MAX_SCOPE_PATTERN_LENGTH,
  MAX_SCOPE_PATTERN_SEGMENTS,
  MAX_TOTAL_SCOPE_PATTERNS,
  PolicyPredicateInputSchema,
  PREDICATE_INPUT_KEYS,
  PROJECT_POLICY_INPUT_KEYS,
  PROTECTED_PATH_GROUP_INPUT_KEYS,
  ProjectPolicyInputSchema,
  RULE_INPUT_KEYS,
} from "../src/project-policy-input.js";

function policy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rules: [{ id: "baseline", when: { match_all: true }, decision: "ALLOW" }],
    ...overrides,
  };
}

function rules(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `rule-${index}`,
    when: { paths: [`src/${index}/**`] },
    decision: "WARN",
  }));
}

function patterns(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `src/p${index}/**`);
}

describe("the written shape", () => {
  it("accepts a minimal policy", () => {
    expect(ProjectPolicyInputSchema.safeParse(policy()).success).toBe(true);
  });

  it("accepts the documented example end to end", () => {
    const parsed = ProjectPolicyInputSchema.safeParse({
      protected_paths: [{ group: "secrets", patterns: [".env", ".env.*", "**/*.pem"] }],
      rules: [
        {
          id: "deny-secret-writes",
          priority: 10,
          when: { protected_groups: ["secrets"] },
          decision: "DENY",
        },
        {
          id: "approve-migrations",
          when: { change_types: ["added"], paths: ["db/migrations/**"] },
          decision: "REQUIRE_APPROVAL",
        },
        { id: "baseline", priority: 900, when: { match_all: true }, decision: "ALLOW" },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("exposes the key sets the classification invariant compares against", () => {
    expect(PROJECT_POLICY_INPUT_KEYS).toEqual(["protected_paths", "rules"]);
    expect(RULE_INPUT_KEYS).toEqual(["decision", "id", "priority", "when"]);
    expect(PROTECTED_PATH_GROUP_INPUT_KEYS).toEqual(["group", "patterns"]);
    expect(PREDICATE_INPUT_KEYS).toEqual([
      "adds_dependency",
      "change_types",
      "match_all",
      "paths",
      "protected_groups",
      "risk_at_or_above",
      "scope_classification",
    ]);
  });

  it("has NO input spelling for risk_categories", () => {
    // Deliberate, with step 8 as the owner: the category registry lives in
    // @viberevert/checks, which this package cannot import, so a typo could
    // not be refused at parse time. A predicate key where a typo silently
    // matches nothing is the defect 0.8.0-beta.2 shipped with --risk.
    expect(PREDICATE_INPUT_KEYS).not.toContain("risk_categories");
    expect(PolicyPredicateInputSchema.safeParse({ risk_categories: ["secrets"] }).success).toBe(
      false,
    );
  });

  it("refuses an unknown key at every level", () => {
    expect(ProjectPolicyInputSchema.safeParse(policy({ inherits: "org" })).success).toBe(false);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "a", when: { match_all: true }, decision: "ALLOW", origin: "remote" }],
      }).success,
    ).toBe(false);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "a", when: { match_all: true, nonsense: 1 }, decision: "ALLOW" }],
      }).success,
    ).toBe(false);
  });

  it("refuses resolver-owned fields, so origin and layer cannot be spoofed", () => {
    for (const spoofed of ["origin", "layer", "rule_id", "provenance", "reason_code"]) {
      expect(
        ProjectPolicyInputSchema.safeParse({
          rules: [{ id: "a", when: { match_all: true }, decision: "ALLOW", [spoofed]: "x" }],
        }).success,
        spoofed,
      ).toBe(false);
    }
  });
});

describe("structural refusals", () => {
  it("refuses an empty rule list", () => {
    const parsed = ProjectPolicyInputSchema.safeParse({ rules: [] });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("omit project_policy");
  });

  it("refuses an empty protected_paths list rather than treating it as absent", () => {
    expect(ProjectPolicyInputSchema.safeParse(policy({ protected_paths: [] })).success).toBe(false);
  });

  it("refuses two rules with the same id", () => {
    const parsed = ProjectPolicyInputSchema.safeParse({
      rules: [
        { id: "same", when: { paths: ["a/**"] }, decision: "WARN" },
        { id: "same", when: { paths: ["b/**"] }, decision: "DENY" },
      ],
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("same id");
  });

  it("refuses two groups with the same name", () => {
    expect(
      ProjectPolicyInputSchema.safeParse(
        policy({
          protected_paths: [
            { group: "dup", patterns: ["a/**"] },
            { group: "dup", patterns: ["b/**"] },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it("refuses a reference to an undeclared group, and accepts a declared one", () => {
    const dangling = ProjectPolicyInputSchema.safeParse({
      rules: [{ id: "r", when: { protected_groups: ["nosuch"] }, decision: "DENY" }],
    });
    expect(dangling.success).toBe(false);
    expect(JSON.stringify(dangling.error?.issues)).toContain("does not declare");

    expect(
      ProjectPolicyInputSchema.safeParse({
        protected_paths: [{ group: "secrets", patterns: [".env"] }],
        rules: [{ id: "r", when: { protected_groups: ["secrets"] }, decision: "DENY" }],
      }).success,
    ).toBe(true);
  });

  it("refuses a predicate that declares nothing", () => {
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", when: {}, decision: "ALLOW" }],
      }).success,
    ).toBe(false);
  });

  it("refuses match_all combined with a narrowing key", () => {
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", when: { match_all: true, paths: ["a/**"] }, decision: "ALLOW" }],
      }).success,
    ).toBe(false);
  });

  it("refuses a duplicate pattern rather than deduping it", () => {
    // A duplicate is a typo, and the author is the only one who can tell which
    // of the two they meant. Silently collapsing it hides the mistake.
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", when: { paths: ["src/**", "src/**"] }, decision: "WARN" }],
      }).success,
    ).toBe(false);
  });

  it("accepts author order and does not demand sorted input", () => {
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [
          { id: "zebra", when: { paths: ["z/**", "a/**"] }, decision: "WARN" },
          { id: "alpha", when: { paths: ["m/**"] }, decision: "ALLOW" },
        ],
      }).success,
    ).toBe(true);
  });

  it("refuses an id that already carries a namespace", () => {
    const parsed = ProjectPolicyInputSchema.safeParse({
      rules: [{ id: "project.deny", when: { match_all: true }, decision: "DENY" }],
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("the resolver adds the namespace");
  });

  it("refuses a negative priority and accepts zero", () => {
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", priority: -1, when: { match_all: true }, decision: "ALLOW" }],
      }).success,
    ).toBe(false);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", priority: 0, when: { match_all: true }, decision: "ALLOW" }],
      }).success,
    ).toBe(true);
  });

  it("refuses a fractional priority", () => {
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", priority: 1.5, when: { match_all: true }, decision: "ALLOW" }],
      }).success,
    ).toBe(false);
  });
});

describe("declared limits, at the boundary and one past it", () => {
  it("bounds the rule count", () => {
    expect(ProjectPolicyInputSchema.safeParse({ rules: rules(MAX_POLICY_RULES) }).success).toBe(
      true,
    );
    const over = ProjectPolicyInputSchema.safeParse({ rules: rules(MAX_POLICY_RULES + 1) });
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error?.issues)).toContain(String(MAX_POLICY_RULES));
  });

  it("bounds the protected-group count", () => {
    const groups = (count: number): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, index) => ({
        group: `g${index}`,
        patterns: [`g${index}/**`],
      }));
    expect(
      ProjectPolicyInputSchema.safeParse(
        policy({ protected_paths: groups(MAX_PROTECTED_PATH_GROUPS) }),
      ).success,
    ).toBe(true);
    expect(
      ProjectPolicyInputSchema.safeParse(
        policy({ protected_paths: groups(MAX_PROTECTED_PATH_GROUPS + 1) }),
      ).success,
    ).toBe(false);
  });

  it("bounds the patterns in one list", () => {
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", when: { paths: patterns(MAX_PATTERNS_PER_LIST) }, decision: "WARN" }],
      }).success,
    ).toBe(true);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [
          { id: "r", when: { paths: patterns(MAX_PATTERNS_PER_LIST + 1) }, decision: "WARN" },
        ],
      }).success,
    ).toBe(false);
  });

  it("bounds the pattern length", () => {
    const atLimit = `src/${"a".repeat(MAX_SCOPE_PATTERN_LENGTH - 4)}`;
    expect(atLimit).toHaveLength(MAX_SCOPE_PATTERN_LENGTH);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", when: { paths: [atLimit] }, decision: "WARN" }],
      }).success,
    ).toBe(true);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [{ id: "r", when: { paths: [`${atLimit}a`] }, decision: "WARN" }],
      }).success,
    ).toBe(false);
  });

  it("bounds the segment count", () => {
    const segments = (count: number): string => Array.from({ length: count }, () => "a").join("/");
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [
          { id: "r", when: { paths: [segments(MAX_SCOPE_PATTERN_SEGMENTS)] }, decision: "WARN" },
        ],
      }).success,
    ).toBe(true);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [
          {
            id: "r",
            when: { paths: [segments(MAX_SCOPE_PATTERN_SEGMENTS + 1)] },
            decision: "WARN",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("bounds the globstar count", () => {
    const globstars = (count: number): string =>
      `${Array.from({ length: count }, () => "**").join("/x/")}`;
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [
          { id: "r", when: { paths: [globstars(MAX_GLOBSTARS_PER_PATTERN)] }, decision: "WARN" },
        ],
      }).success,
    ).toBe(true);
    expect(
      ProjectPolicyInputSchema.safeParse({
        rules: [
          {
            id: "r",
            when: { paths: [globstars(MAX_GLOBSTARS_PER_PATTERN + 1)] },
            decision: "WARN",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("bounds the TOTAL pattern count across the whole policy", () => {
    // The compiled-matcher budget, and the limit that brace expansion being
    // refused by the grammar is what makes meaningful: with `{a,b,c}`
    // accepted, one declared pattern could compile to many and this count
    // would mean nothing.
    const perRule = MAX_PATTERNS_PER_LIST;
    const ruleCount = MAX_TOTAL_SCOPE_PATTERNS / perRule;
    const atLimit = Array.from({ length: ruleCount }, (_, index) => ({
      id: `rule-${index}`,
      when: { paths: patterns(perRule).map((pattern) => `r${index}/${pattern}`) },
      decision: "WARN",
    }));
    expect(ProjectPolicyInputSchema.safeParse({ rules: atLimit }).success).toBe(true);

    const over = ProjectPolicyInputSchema.safeParse({
      rules: [...atLimit, { id: "one-more", when: { paths: ["extra/**"] }, decision: "WARN" }],
    });
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error?.issues)).toContain(String(MAX_TOTAL_SCOPE_PATTERNS));
  });
});

describe("fail-closed through loadConfig's existing path", () => {
  it("a limit breach is a ConfigSchema violation, not a separate error type", () => {
    // The load-bearing property: every refusal above is a refinement on this
    // schema, so `loadConfig` already throws `ConfigValidationError` and there
    // is no second failure path for the two to disagree about.
    const bad = ConfigSchema.safeParse({
      version: 1,
      project_policy: { rules: rules(MAX_POLICY_RULES + 1) },
    });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.path).toContain("project_policy");
  });

  it("a pattern the grammar refuses never reaches a matcher", () => {
    const bad = ConfigSchema.safeParse({
      version: 1,
      project_policy: {
        rules: [{ id: "r", when: { paths: ["app/(marketing)/**"] }, decision: "DENY" }],
      },
    });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain("[(]");
  });

  it("accepts a config with no project_policy at all", () => {
    expect(ConfigSchema.safeParse({ version: 1 }).success).toBe(true);
  });

  it("still accepts the deprecated policies key beside the new one", () => {
    expect(
      ConfigSchema.safeParse({
        version: 1,
        policies: ["basic/web-app"],
        project_policy: policy(),
      }).success,
    ).toBe(true);
  });
});
