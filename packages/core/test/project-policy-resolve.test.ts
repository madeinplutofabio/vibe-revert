// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: resolution, precedence, explanation, and the
// input-to-resolved classification.
//
// The classification test derives BOTH key sets by walking the two schemas, so
// it is an oracle rather than a second hand-written list. Adding a field to
// either schema without classifying it fails here.

import {
  POLICY_PREDICATE_KEYS,
  ProjectPolicyRuleSchema,
  ProtectedPathGroupSchema,
  ResolvedProjectPolicySchema,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_RULE_PRIORITY,
  type ProjectPolicyInput,
  ProjectPolicyInputSchema,
} from "../src/project-policy-input.js";
import {
  CANONICAL_PREDICATE_TUPLE_WIDTH,
  compareRulePrecedence,
  explainResolvedPolicy,
  INPUT_TO_RESOLVED_CLASSIFICATION,
  predicatesEqual,
  resolveProjectPolicy,
  rulesInPrecedenceOrder,
} from "../src/project-policy-resolve.js";

function input(raw: Record<string, unknown>): ProjectPolicyInput {
  return ProjectPolicyInputSchema.parse(raw);
}

const SIMPLE = input({
  protected_paths: [{ group: "secrets", patterns: [".env.*", ".env"] }],
  rules: [
    { id: "baseline", priority: 900, when: { match_all: true }, decision: "ALLOW" },
    {
      id: "deny-secret-writes",
      priority: 10,
      when: { protected_groups: ["secrets"] },
      decision: "DENY",
    },
  ],
});

describe("resolveProjectPolicy", () => {
  it("namespaces every rule id and group id", () => {
    const resolved = resolveProjectPolicy(SIMPLE);
    expect(resolved.rules.map((rule) => rule.provenance.rule_id)).toEqual([
      "project.baseline",
      "project.deny-secret-writes",
    ]);
    expect(resolved.protected_path_groups.map((group) => group.group_id)).toEqual([
      "project.secrets",
    ]);
  });

  it("rewrites group REFERENCES to the namespaced form too", () => {
    // A half-applied rewrite would leave a dangling reference, which the
    // resolved schema's integrity refinement refuses. That is why this is
    // asserted rather than assumed: the failure mode is a parse error far from
    // the cause.
    const resolved = resolveProjectPolicy(SIMPLE);
    const deny = resolved.rules.find((rule) => rule.decision === "DENY");
    expect(deny?.predicate.protected_groups).toEqual(["project.secrets"]);
  });

  it("assigns origin and layer, which input cannot set", () => {
    for (const rule of resolveProjectPolicy(SIMPLE).rules) {
      expect(rule.provenance.origin).toBe("local_project");
      expect(rule.provenance.layer).toBe("project");
    }
  });

  it("defaults priority to DEFAULT_RULE_PRIORITY and keeps a declared one", () => {
    const resolved = resolveProjectPolicy(
      input({
        rules: [
          { id: "defaulted", when: { paths: ["a/**"] }, decision: "WARN" },
          { id: "explicit", priority: 7, when: { paths: ["b/**"] }, decision: "WARN" },
        ],
      }),
    );
    const byId = new Map(resolved.rules.map((rule) => [rule.provenance.rule_id, rule]));
    expect(byId.get("project.defaulted")?.provenance.priority).toBe(DEFAULT_RULE_PRIORITY);
    expect(byId.get("project.explicit")?.provenance.priority).toBe(7);
    expect(DEFAULT_RULE_PRIORITY).toBe(100);
  });

  it("sorts every list into the canonical order the resolved atoms require", () => {
    const resolved = resolveProjectPolicy(
      input({
        rules: [
          {
            id: "r",
            when: {
              paths: ["z/**", "a/**", "m/**"],
              change_types: ["renamed", "added"],
              scope_classification: ["protected", "outside_scope"],
            },
            decision: "WARN",
          },
        ],
      }),
    );
    const predicate = resolved.rules[0]?.predicate;
    expect(predicate?.paths).toEqual(["a/**", "m/**", "z/**"]);
    expect(predicate?.change_types).toEqual(["added", "renamed"]);
    expect(predicate?.scope_classification).toEqual(["outside_scope", "protected"]);
    expect(resolved.protected_path_groups).toEqual([]);
  });

  it("does not trim a pattern", () => {
    // A leading space can name a real file. Rewriting the author's own
    // declaration behind their back is what this codebase refuses to do, which
    // is why `normalizeStringArray` is not used here.
    const resolved = resolveProjectPolicy(
      input({ rules: [{ id: "r", when: { paths: [" spaced/**"] }, decision: "WARN" }] }),
    );
    expect(resolved.rules[0]?.predicate.paths).toEqual([" spaced/**"]);
  });

  it("is INDEPENDENT of author order: a permutation resolves to the same bytes", () => {
    // The digest property. Reordering a configuration file must not change the
    // policy digest, so storage order is canonical rather than authored.
    const forward = resolveProjectPolicy(SIMPLE);
    const reversed = resolveProjectPolicy(
      input({
        protected_paths: [{ group: "secrets", patterns: [".env", ".env.*"] }],
        rules: [
          {
            id: "deny-secret-writes",
            priority: 10,
            when: { protected_groups: ["secrets"] },
            decision: "DENY",
          },
          { id: "baseline", priority: 900, when: { match_all: true }, decision: "ALLOW" },
        ],
      }),
    );
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
  });

  it("is TOTAL: its output always satisfies the resolved schema", () => {
    // The post-condition that makes "total" an assertion. `resolveProjectPolicy`
    // parses its own output, so this re-parse is the externally visible half.
    const cases: ProjectPolicyInput[] = [
      SIMPLE,
      input({ rules: [{ id: "a", when: { match_all: true }, decision: "DENY" }] }),
      input({
        rules: [{ id: "a", when: { adds_dependency: false }, decision: "WARN" }],
      }),
      input({
        rules: [{ id: "a", when: { risk_at_or_above: "critical" }, decision: "REQUIRE_APPROVAL" }],
      }),
    ];
    for (const value of cases) {
      expect(ResolvedProjectPolicySchema.safeParse(resolveProjectPolicy(value)).success).toBe(true);
    }
  });

  it("never emits risk_categories", () => {
    // Step 8 owns that field. Asserting its absence keeps it from being
    // half-wired: a future input spelling has to arrive with the registry
    // check, not before it.
    for (const rule of resolveProjectPolicy(SIMPLE).rules) {
      expect(rule.predicate.risk_categories).toBeUndefined();
    }
  });

  it("preserves a declared `adds_dependency: false`", () => {
    const resolved = resolveProjectPolicy(
      input({ rules: [{ id: "r", when: { adds_dependency: false }, decision: "WARN" }] }),
    );
    expect(resolved.rules[0]?.predicate.adds_dependency).toBe(false);
  });
});

describe("precedence", () => {
  it("orders by priority ascending, then rule_id ascending", () => {
    const resolved = resolveProjectPolicy(
      input({
        rules: [
          { id: "b-later", priority: 10, when: { paths: ["b/**"] }, decision: "WARN" },
          { id: "a-first", priority: 10, when: { paths: ["a/**"] }, decision: "WARN" },
          { id: "lowest", priority: 1, when: { paths: ["c/**"] }, decision: "DENY" },
        ],
      }),
    );
    expect(rulesInPrecedenceOrder(resolved).map((rule) => rule.provenance.rule_id)).toEqual([
      "project.lowest",
      "project.a-first",
      "project.b-later",
    ]);
  });

  it("places a lower-priority ALLOW BEFORE a broad DENY in the comparator", () => {
    // Strictly an ordering claim. Which rule actually WINS for a given change
    // needs a subject, which means change groups, which arrive with the
    // evaluator in step 8. Nothing here asserts a decision outcome.
    const resolved = resolveProjectPolicy(
      input({
        rules: [
          { id: "allow-vendor", priority: 10, when: { paths: ["vendor/**"] }, decision: "ALLOW" },
          { id: "deny-all", priority: 500, when: { match_all: true }, decision: "DENY" },
        ],
      }),
    );
    expect(rulesInPrecedenceOrder(resolved).map((rule) => rule.decision)).toEqual([
      "ALLOW",
      "DENY",
    ]);
  });

  it("is a TOTAL order: no two rules ever compare equal", () => {
    const resolved = resolveProjectPolicy(
      input({
        rules: [
          { id: "a", priority: 5, when: { paths: ["a/**"] }, decision: "WARN" },
          { id: "b", priority: 5, when: { paths: ["b/**"] }, decision: "WARN" },
        ],
      }),
    );
    const [first, second] = rulesInPrecedenceOrder(resolved);
    if (first === undefined || second === undefined) {
      throw new Error("expected two rules");
    }
    expect(compareRulePrecedence(first, second)).toBeLessThan(0);
    expect(compareRulePrecedence(second, first)).toBeGreaterThan(0);
    expect(compareRulePrecedence(first, first)).toBe(0);
  });

  it("does NOT mutate the stored array, which stays in rule_id order", () => {
    const resolved = resolveProjectPolicy(
      input({
        rules: [
          { id: "zz", priority: 1, when: { paths: ["z/**"] }, decision: "WARN" },
          { id: "aa", priority: 900, when: { paths: ["a/**"] }, decision: "WARN" },
        ],
      }),
    );
    const precedence = rulesInPrecedenceOrder(resolved).map((rule) => rule.provenance.rule_id);
    const storage = resolved.rules.map((rule) => rule.provenance.rule_id);
    expect(storage).toEqual(["project.aa", "project.zz"]);
    expect(precedence).toEqual(["project.zz", "project.aa"]);
    // Storage order and precedence order genuinely differ here, which is the
    // reason a reader must never read precedence off the array.
    expect(precedence).not.toEqual(storage);
  });
});

describe("predicate equality", () => {
  const provenance = {
    rule_id: "project.a",
    origin: "local_project",
    layer: "project",
    priority: 0,
  } as const;

  function predicateOf(raw: Record<string, unknown>) {
    return ProjectPolicyRuleSchema.parse({ predicate: raw, decision: "WARN", provenance })
      .predicate;
  }

  it("has one tuple slot per predicate key", () => {
    expect(CANONICAL_PREDICATE_TUPLE_WIDTH).toBe(POLICY_PREDICATE_KEYS.length);
  });

  it("compares equal predicates built in different key orders", () => {
    // The reason this is not `JSON.stringify`: object key order would make
    // equality depend on construction order.
    const left = predicateOf({ paths: ["a/**"], change_types: ["added"] });
    const right = predicateOf({ change_types: ["added"], paths: ["a/**"] });
    expect(predicatesEqual(left, right)).toBe(true);
  });

  it("distinguishes a present false from an absent field", () => {
    expect(
      predicatesEqual(predicateOf({ adds_dependency: false }), predicateOf({ paths: ["a/**"] })),
    ).toBe(false);
    expect(
      predicatesEqual(
        predicateOf({ adds_dependency: false }),
        predicateOf({ adds_dependency: true }),
      ),
    ).toBe(false);
    expect(
      predicatesEqual(
        predicateOf({ adds_dependency: false }),
        predicateOf({ adds_dependency: false }),
      ),
    ).toBe(true);
  });

  it("compares arrays element by element", () => {
    expect(
      predicatesEqual(predicateOf({ paths: ["a/**", "b/**"] }), predicateOf({ paths: ["a/**"] })),
    ).toBe(false);
    expect(
      predicatesEqual(
        predicateOf({ paths: ["a/**", "b/**"] }),
        predicateOf({ paths: ["a/**", "b/**"] }),
      ),
    ).toBe(true);
  });

  it("distinguishes match_all from everything else", () => {
    expect(
      predicatesEqual(predicateOf({ match_all: true }), predicateOf({ paths: ["a/**"] })),
    ).toBe(false);
    expect(
      predicatesEqual(predicateOf({ match_all: true }), predicateOf({ match_all: true })),
    ).toBe(true);
  });
});

describe("explainResolvedPolicy", () => {
  it("reports every rule in precedence order with its resolver-assigned facts", () => {
    const explanation = explainResolvedPolicy(resolveProjectPolicy(SIMPLE));
    expect(explanation.rules.map((rule) => rule.rule_id)).toEqual([
      "project.deny-secret-writes",
      "project.baseline",
    ]);
    expect(explanation.rules[0]?.priority).toBe(10);
    expect(explanation.rules[0]?.origin).toBe("local_project");
    expect(explanation.rules[0]?.layer).toBe("project");
    expect(explanation.rules[0]?.decision).toBe("DENY");
    expect(explanation.rules[0]?.matches_on).toEqual(["protected groups project.secrets"]);
    expect(explanation.rules[1]?.matches_on).toEqual(["every change (match_all)"]);
  });

  it("flags an exact duplicate with the SAME decision as redundant", () => {
    const explanation = explainResolvedPolicy(
      resolveProjectPolicy(
        input({
          rules: [
            { id: "a-first", priority: 1, when: { paths: ["src/**"] }, decision: "WARN" },
            { id: "b-second", priority: 2, when: { paths: ["src/**"] }, decision: "WARN" },
          ],
        }),
      ),
    );
    expect(explanation.rules[1]?.redundant_with).toBe("project.a-first");
    expect(explanation.rules[1]?.conflicts_with).toBeUndefined();
  });

  it("flags an exact duplicate with a DIFFERENT decision as conflicting", () => {
    const explanation = explainResolvedPolicy(
      resolveProjectPolicy(
        input({
          rules: [
            { id: "a-first", priority: 1, when: { paths: ["src/**"] }, decision: "ALLOW" },
            { id: "b-second", priority: 2, when: { paths: ["src/**"] }, decision: "DENY" },
          ],
        }),
      ),
    );
    expect(explanation.rules[1]?.conflicts_with).toBe("project.a-first");
    expect(explanation.rules[1]?.redundant_with).toBeUndefined();
  });

  it("flags conflict regardless of whether the priorities are EQUAL", () => {
    // Under first-match-wins the earlier rule in precedence order always wins,
    // so an exact predicate repeated later can never fire whether the
    // priorities tie or not. Equal priorities are the case most likely to be
    // mistaken for a draw.
    const explanation = explainResolvedPolicy(
      resolveProjectPolicy(
        input({
          rules: [
            { id: "a-first", priority: 5, when: { paths: ["src/**"] }, decision: "ALLOW" },
            { id: "b-second", priority: 5, when: { paths: ["src/**"] }, decision: "DENY" },
          ],
        }),
      ),
    );
    expect(explanation.rules[0]?.conflicts_with).toBeUndefined();
    expect(explanation.rules[1]?.conflicts_with).toBe("project.a-first");
  });

  it("flags everything after an earlier match_all as unreachable", () => {
    const explanation = explainResolvedPolicy(
      resolveProjectPolicy(
        input({
          rules: [
            { id: "kill-switch", priority: 0, when: { match_all: true }, decision: "DENY" },
            { id: "later", priority: 10, when: { paths: ["src/**"] }, decision: "ALLOW" },
          ],
        }),
      ),
    );
    expect(explanation.rules[0]?.unreachable_after).toBeUndefined();
    expect(explanation.rules[1]?.unreachable_after).toBe("project.kill-switch");
  });

  it("does NOT flag a catch-all placed last", () => {
    // A trailing catch-all is the normal shape, so flagging it would make the
    // explanation noise. Only rules AFTER one are unreachable.
    const explanation = explainResolvedPolicy(resolveProjectPolicy(SIMPLE));
    for (const rule of explanation.rules) {
      expect(rule.unreachable_after).toBeUndefined();
    }
  });

  it("reports unreachable and conflicting independently", () => {
    // A rule can be both, and collapsing the two into one enum would hide one
    // of them. Two match_all rules with different decisions are exactly that.
    const explanation = explainResolvedPolicy(
      resolveProjectPolicy(
        input({
          rules: [
            { id: "a-first", priority: 1, when: { match_all: true }, decision: "ALLOW" },
            { id: "b-second", priority: 2, when: { match_all: true }, decision: "DENY" },
          ],
        }),
      ),
    );
    expect(explanation.rules[1]?.conflicts_with).toBe("project.a-first");
    expect(explanation.rules[1]?.unreachable_after).toBe("project.a-first");
  });

  it("explains the policy IN FORCE, and names no winner for any change", () => {
    // Guard against scope creep into step 8. A PolicyRuleExplanation carries
    // no subject, no change group and no verdict, so nothing can read it as
    // "this rule won".
    const explanation = explainResolvedPolicy(resolveProjectPolicy(SIMPLE));
    const keys = Object.keys(explanation.rules[0] ?? {}).sort();
    expect(keys).toEqual(["decision", "layer", "matches_on", "origin", "priority", "rule_id"]);
    expect(Object.keys(explanation).sort()).toEqual(["rules"]);
  });
});

// =============================================================================
// The classification invariant
// =============================================================================

interface ObjectNodeLike {
  readonly shape: Record<string, unknown>;
}
interface OptionalNodeLike {
  unwrap(): unknown;
}
interface ArrayNodeLike {
  readonly element: unknown;
}

function nameOf(node: unknown): string {
  if (
    node === null ||
    (typeof node !== "object" && typeof node !== "function") ||
    typeof (node as { constructor?: { name?: unknown } }).constructor?.name !== "string"
  ) {
    return typeof node;
  }
  return (node as { constructor: { name: string } }).constructor.name;
}

/**
 * Every key path in a schema, containers included, with `[]` marking an array
 * element's own fields.
 *
 * Containers are emitted because the classification has to account for them:
 * `rules[].when` is renamed and `rules[].provenance` is resolver-owned, and
 * neither is a leaf. Fails loud on an unhandled node so a future shape cannot
 * silently drop out of the oracle.
 */
function schemaPaths(node: unknown, prefix: string, out: string[]): void {
  if (nameOf(node) !== "ZodObject") {
    throw new Error(`expected a ZodObject at ${prefix || "<root>"}, got ${nameOf(node)}`);
  }
  for (const [key, field] of Object.entries((node as ObjectNodeLike).shape)) {
    const path = prefix ? `${prefix}.${key}` : key;
    out.push(path);
    const inner: unknown =
      nameOf(field) === "ZodOptional" ? (field as OptionalNodeLike).unwrap() : field;
    const innerName = nameOf(inner);
    if (innerName === "ZodObject") {
      schemaPaths(inner, path, out);
    } else if (innerName === "ZodArray") {
      const element = (inner as ArrayNodeLike).element;
      if (nameOf(element) === "ZodObject") {
        schemaPaths(element, `${path}[]`, out);
      }
    }
  }
}

function pathsOf(schema: unknown): string[] {
  const out: string[] = [];
  schemaPaths(schema, "", out);
  return out;
}

describe("INPUT_TO_RESOLVED_CLASSIFICATION", () => {
  const inputPaths = pathsOf(ProjectPolicyInputSchema);
  const resolvedPaths = pathsOf(ResolvedProjectPolicySchema);

  it("derives both key sets without duplicates", () => {
    expect(new Set(inputPaths).size).toBe(inputPaths.length);
    expect(new Set(resolvedPaths).size).toBe(resolvedPaths.length);
    expect(inputPaths).toHaveLength(15);
    expect(resolvedPaths).toHaveLength(19);
  });

  it("classifies every INPUT key exactly once", () => {
    const classified = INPUT_TO_RESOLVED_CLASSIFICATION.map((entry) => entry.input).filter(
      (value): value is string => value !== undefined,
    );
    expect(new Set(classified).size).toBe(classified.length);
    expect([...classified].sort()).toEqual([...inputPaths].sort());
  });

  it("classifies every RESOLVED key exactly once", () => {
    const classified = INPUT_TO_RESOLVED_CLASSIFICATION.map((entry) => entry.resolved);
    expect(new Set(classified).size).toBe(classified.length);
    expect([...classified].sort()).toEqual([...resolvedPaths].sort());
  });

  it("gives an input path to exactly the treatments that have one", () => {
    // The asymmetry a bidirectional map could not express: some resolved keys
    // have no written form at all.
    for (const entry of INPUT_TO_RESOLVED_CLASSIFICATION) {
      const expectsInput =
        entry.treatment === "direct" ||
        entry.treatment === "renamed" ||
        entry.treatment === "folded_into_provenance";
      expect(entry.input !== undefined, `${entry.treatment} ${entry.resolved}`).toBe(expectsInput);
    }
  });

  it("uses FULL paths on both sides, so an ancestor rename is visible", () => {
    const whenPaths = INPUT_TO_RESOLVED_CLASSIFICATION.find(
      (entry) => entry.input === "rules[].when.paths",
    );
    expect(whenPaths?.resolved).toBe("rules[].predicate.paths");
    expect(whenPaths?.treatment).toBe("direct");
  });

  it("records the group-reference value rewrite as a note on a direct key", () => {
    const groups = INPUT_TO_RESOLVED_CLASSIFICATION.find(
      (entry) => entry.input === "rules[].when.protected_groups",
    );
    expect(groups?.treatment).toBe("direct");
    expect(groups?.note).toContain("namespaced");
  });

  it("names step 8 as the owner of the unavailable key", () => {
    const unavailable = INPUT_TO_RESOLVED_CLASSIFICATION.filter(
      (entry) => entry.treatment === "intentionally_unavailable",
    );
    expect(unavailable.map((entry) => entry.resolved)).toEqual([
      "rules[].predicate.risk_categories",
    ]);
    expect(unavailable[0]?.note).toContain("step 8");
  });
});

describe("the resolved schemas the resolver targets", () => {
  it("refuses a bare id, so the resolver's namespacing is load-bearing", () => {
    expect(
      ProtectedPathGroupSchema.safeParse({ group_id: "secrets", patterns: [".env"] }).success,
    ).toBe(false);
    expect(
      ProtectedPathGroupSchema.safeParse({ group_id: "project.secrets", patterns: [".env"] })
        .success,
    ).toBe(true);
  });
});
