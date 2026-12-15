// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The preflight vocabulary and its shipped aliases (M 0.9.0).
//
// `DryRunPathOutcome*` and `DryRunPathResult*` shipped in the public barrel of
// `v0.8.0-beta.2`, so the rename to `Preflight*` keeps them as ALIASES rather
// than deleting a public surface. An alias is only an alias if something proves
// it: a second schema declared with the same members would satisfy every
// parsing test here and still drift the moment one gains a rule.

import { describe, expect, it } from "vitest";

import {
  type AssessmentBasis,
  AssessmentBasisSchema,
  DryRunPathOutcomeSchema,
  type DryRunPathResult,
  DryRunPathResultSchema,
  type PreflightPathOutcome,
  PreflightPathOutcomeSchema,
  type PreflightPathResult,
  PreflightPathResultSchema,
} from "../src/index.js";

const GROUP = `cg_${"a".repeat(64)}`;

describe("the shipped DryRun* names are true aliases", () => {
  it("are the SAME schema object, not a second declaration", () => {
    // `toBe`, not `toEqual`: two separately declared enums with identical
    // members are `toEqual` and would pass every other test in this file.
    expect(DryRunPathOutcomeSchema).toBe(PreflightPathOutcomeSchema);
    expect(DryRunPathResultSchema).toBe(PreflightPathResultSchema);
  });

  it("parse identically, member for member", () => {
    for (const member of [
      "restored",
      "already_at_before",
      "modified_since",
      "unsupported_state",
      "missing_evidence",
    ]) {
      expect(DryRunPathOutcomeSchema.safeParse(member).success, member).toBe(true);
      expect(PreflightPathOutcomeSchema.safeParse(member).success, member).toBe(true);
    }
    expect(DryRunPathOutcomeSchema.safeParse("refused_before_start").success).toBe(false);
    expect(PreflightPathOutcomeSchema.safeParse("refused_before_start").success).toBe(false);

    const result = { path: "src/a.ts", change_group_id: GROUP, outcome: "restored" };
    expect(DryRunPathResultSchema.safeParse(result)).toEqual(
      PreflightPathResultSchema.safeParse(result),
    );
  });

  it("are assignable in both directions, at compile time", () => {
    // The real guarantee for a consumer still importing the old TYPE. If these
    // ever became distinct types, this file would stop compiling, which is the
    // point: a runtime test cannot observe a type alias at all.
    const viaOld: DryRunPathResult = {
      path: "src/a.ts",
      change_group_id: GROUP,
      outcome: "unsupported_state",
      reason: "why",
    };
    const viaNew: PreflightPathResult = viaOld;
    const backAgain: DryRunPathResult = viaNew;
    expect(backAgain.outcome).toBe("unsupported_state");

    const outcomeOld: PreflightPathOutcome = "restored";
    const outcomeNew: PreflightPathOutcome = outcomeOld;
    expect(outcomeNew).toBe("restored");
  });
});

describe("assessment basis", () => {
  it("admits exactly the two bases, and nothing that sounds like one", () => {
    const valid: readonly AssessmentBasis[] = ["plan_only", "plan_and_oracle"];
    for (const basis of valid) {
      expect(AssessmentBasisSchema.safeParse(basis).success, basis).toBe(true);
    }
    for (const invalid of ["plan", "oracle", "plan_and_evidence", "", "PLAN_ONLY"]) {
      expect(AssessmentBasisSchema.safeParse(invalid).success, invalid).toBe(false);
    }
  });
});
