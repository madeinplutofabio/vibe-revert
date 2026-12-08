// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 0B: the reason-code registry and its coverage classification.
//
// The coverage assertions are the substance here. A registry that merely exists
// drifts from the constraints it is supposed to explain, and the drift is
// silent: a new constraint field ships, no code describes it, and a decision
// record cites `policy.rule_matched` for something far more specific.
//
// So the classification is checked in BOTH directions against the constraint
// fields the schemas themselves derive, and the registry is partitioned so
// neither direction has an escape hatch.

import { describe, expect, it } from "vitest";

import {
  CLASSIFIED_CONSTRAINT_FIELDS,
  CONSTRAINT_MODIFIERS,
  DIRECTLY_EVALUATED,
  EXPANSION_OUTCOME_CODES,
  NON_CONSTRAINT_CODES,
  NOT_EVALUABLE_WITHOUT_SCOPE,
  nonEmptySortedUniqueReasonCodes,
  PROHIBITED_EFFECT_TERMS,
  REASON_CODES,
  type ReasonCode,
  ReasonCodeSchema,
  SCOPE_CONSTRAINT_FIELDS,
} from "../src/index.js";

const CODES: readonly string[] = REASON_CODES;

describe("the registry itself", () => {
  it("is sorted and free of duplicates", () => {
    expect([...CODES]).toEqual([...new Set(CODES)].sort());
  });

  it("is non-trivial, so the assertions below are not vacuous", () => {
    expect(CODES.length).toBeGreaterThan(10);
  });

  it("namespaces every code as <subject>.<suffix>", () => {
    // The namespace is load-bearing, not decoration: the expansion-outcome set
    // is derived from it.
    for (const code of CODES) {
      expect(code, `${code} must be <subject>.<suffix>`).toMatch(/^[a-z][a-z_]*\.[a-z][a-z_]*$/);
    }
  });

  it("claims no prevention in any code name", () => {
    // Reused from 0A rather than restated. Principle 12 applies to a reason
    // code as much as to an enforcement effect: no 0.9 surface blocks a write,
    // so no code may say it did.
    for (const code of CODES) {
      for (const term of PROHIBITED_EFFECT_TERMS) {
        expect(code.includes(term), `${code} must not contain "${term}"`).toBe(false);
      }
    }
  });

  it("rejects an unknown code", () => {
    expect(ReasonCodeSchema.safeParse("scope.made_up").success).toBe(false);
  });
});

describe("the plural code list", () => {
  it("requires at least one code", () => {
    // A decision with no evidence is not a decision anyone can act on.
    expect(nonEmptySortedUniqueReasonCodes.safeParse([]).success).toBe(false);
  });

  it("accepts several codes, which is the normal case", () => {
    // One change group can violate more than one constraint at once, and a
    // record that could hold only one would be discarding evidence.
    expect(
      nonEmptySortedUniqueReasonCodes.safeParse([
        "scope.deletion_limit_exceeded",
        "scope.path_outside_declared_scope",
      ]).success,
    ).toBe(true);
  });

  it("refuses an unsorted or duplicated list", () => {
    expect(
      nonEmptySortedUniqueReasonCodes.safeParse([
        "scope.path_outside_declared_scope",
        "scope.deletion_limit_exceeded",
      ]).success,
    ).toBe(false);
    expect(
      nonEmptySortedUniqueReasonCodes.safeParse(["scope.path_denied", "scope.path_denied"]).success,
    ).toBe(false);
  });
});

describe("constraint coverage is exact in both directions", () => {
  const direct = Object.keys(DIRECTLY_EVALUATED);
  const modifiers = Object.keys(CONSTRAINT_MODIFIERS);

  it("classifies every constraint field exactly once", () => {
    expect([...direct, ...modifiers].sort()).toEqual([...SCOPE_CONSTRAINT_FIELDS].sort());
  });

  it("classifies no field twice", () => {
    const overlap = direct.filter((field) => modifiers.includes(field));
    expect(overlap).toEqual([]);
  });

  it("re-exports the same field list it classifies", () => {
    expect([...CLASSIFIED_CONSTRAINT_FIELDS]).toEqual([...SCOPE_CONSTRAINT_FIELDS]);
  });

  it("points every modifier at a directly evaluated field", () => {
    // A modifier whose target is itself a modifier, or absent, would describe
    // nothing. `addition_allowlist` modifies `additions`, which is evaluated.
    for (const modifier of modifiers) {
      const target = CONSTRAINT_MODIFIERS[modifier];
      expect(target, `${modifier} must name a target`).toBeDefined();
      expect(direct, `${modifier} must modify a directly evaluated field`).toContain(target);
    }
  });

  it("gives every directly evaluated field at least one code", () => {
    for (const field of direct) {
      const codes = DIRECTLY_EVALUATED[field] ?? [];
      expect(codes.length, `${field} must have at least one reason code`).toBeGreaterThan(0);
    }
  });

  it("uses only registered codes in the classification", () => {
    for (const field of direct) {
      for (const code of DIRECTLY_EVALUATED[field] ?? []) {
        expect(CODES, `${field} cites ${code}`).toContain(code);
      }
    }
  });

  it("partitions the registry into constraint-derived and non-constraint codes", () => {
    // The reverse direction, and the one a single map could not express. Without
    // the explicit non-constraint list there would be nothing to subtract, and
    // this could only have been written as a weaker check.
    const fromConstraints = new Set<ReasonCode>();
    for (const field of direct) {
      for (const code of DIRECTLY_EVALUATED[field] ?? []) {
        fromConstraints.add(code);
      }
    }
    const partition = [...fromConstraints, ...NON_CONSTRAINT_CODES].sort();
    expect(partition).toEqual([...CODES].sort());
  });

  it("does NOT claim a one-to-one field-to-code mapping", () => {
    // Recorded as an assertion because an earlier design did claim it.
    // `paths.allowed` yields THREE codes, which is enough on its own to make
    // the mapping not one-to-one.
    expect((DIRECTLY_EVALUATED["paths.allowed"] ?? []).length).toBeGreaterThan(1);
    // The second supporting fact was `addition_allowlist`, a field that
    // produced no code of its own. M 0.9.0 removed the dependency authority
    // axis, so the modifier table is now EMPTY, and that is asserted rather
    // than left as an untested side effect: an entry reappearing here is a new
    // classification that the coverage partition above must account for.
    expect(CONSTRAINT_MODIFIERS).toEqual({});
  });
});

describe("expansion outcome codes", () => {
  it("are exactly the expansion namespace", () => {
    expect([...EXPANSION_OUTCOME_CODES].sort()).toEqual(
      CODES.filter((c) => c.startsWith("expansion.")).sort(),
    );
  });

  it("cover the two outcomes a decision can express", () => {
    // CORRECTED in M 0.9.0 step 10a, from five. Three codes required a
    // POLICY-decided expansion, and that source was unsound: no predicate in
    // the vocabulary describes a proposed contract, and the natural reading
    // needs glob containment, which this project has deliberately not
    // implemented. `expansion.approval_required` went with them, because the
    // state it named is now simply a request with no decision.
    //
    // The two survivors are named for the CHANNEL that captured the decision
    // rather than for a person: nothing authenticates whoever ran the command.
    expect([...EXPANSION_OUTCOME_CODES].sort()).toEqual([
      "expansion.cli_allowed",
      "expansion.cli_denied",
    ]);
  });

  it("have no code for an outcome nothing can produce", () => {
    // The anti-rot direction. A reinstated `policy_*` or `approval_required`
    // code would be vocabulary with no producer, which this release has now
    // deleted four times.
    for (const absent of [
      "expansion.policy_allowed",
      "expansion.policy_denied",
      "expansion.approval_required",
      "expansion.user_approved",
      "expansion.user_refused",
    ]) {
      expect(CODES, absent).not.toContain(absent);
    }
  });
});

describe("the not-evaluable code", () => {
  it("is registered and names the state it describes", () => {
    // Mode 2 of the three evaluation modes: a scope-dependent predicate with no
    // bound scope reports this and is never read as satisfied.
    expect(CODES).toContain(NOT_EVALUABLE_WITHOUT_SCOPE);
    expect(NOT_EVALUABLE_WITHOUT_SCOPE).toBe("policy.not_evaluable_without_scope");
  });
});

describe("the dependency reason codes are gone (M 0.9.0)", () => {
  it("refuses both codes, rather than keeping them unproduced", () => {
    expect(ReasonCodeSchema.safeParse("dependency.addition_allowed").success).toBe(false);
    expect(ReasonCodeSchema.safeParse("dependency.addition_denied").success).toBe(false);
  });

  it("leaves no code in the dependency namespace at all", () => {
    expect(CODES.filter((code) => code.startsWith("dependency."))).toEqual([]);
  });
});
