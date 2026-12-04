// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 8: every rule the registry can emit is classified, in both
// directions.
//
// The anti-rot property is the whole point. A new PATH RULE inherits its
// detector's classification with no decision required, which is correct: it
// reads the same inputs. A new DETECTOR fails this file until someone rules on
// it, which is the decision that matters, and failing here is how that decision
// gets made deliberately rather than by omission.

import { describe, expect, it } from "vitest";

import {
  ALL_RULE_IDS,
  BUILTIN_CHECKS,
  DETECTOR_POLICY_ELIGIBILITY,
  INTENT_READING_DETECTOR_IDS,
  policyEligibilityForRule,
  registeredDetectorIds,
  tryDetectorIdForRule,
} from "../src/index.js";

describe("the eligibility table covers the registry exactly", () => {
  it("every registered detector is classified", () => {
    const classified = new Set(Object.keys(DETECTOR_POLICY_ELIGIBILITY));
    const missing = BUILTIN_CHECKS.map((c) => c.id).filter((id) => !classified.has(id));
    expect(missing).toEqual([]);
  });

  it("every classified id is a registered detector", () => {
    const registered = new Set(BUILTIN_CHECKS.map((c) => c.id));
    const unknown = Object.keys(DETECTOR_POLICY_ELIGIBILITY).filter((id) => !registered.has(id));
    expect(unknown).toEqual([]);
  });

  it("every rule id in the registry resolves to a classification", () => {
    // The coverage that matters for the evaluator: it classifies findings by
    // rule id, so a rule whose detector is classified but which cannot be
    // mapped would be a hole the detector-level table could not show.
    const unresolved = ALL_RULE_IDS.filter((id) => policyEligibilityForRule(id) === undefined);
    expect(unresolved).toEqual([]);
    expect(ALL_RULE_IDS.length).toBeGreaterThan(50);
  });

  it("an unmappable rule id returns undefined rather than throwing", () => {
    // The evaluator turns this into a typed `unknown_finding_rule` failure. A
    // throw here would make a malformed programmatic input crash a command.
    expect(policyEligibilityForRule("nonexistent.detector.rule")).toBeUndefined();
    expect(
      tryDetectorIdForRule("nonexistent.detector.rule", registeredDetectorIds()),
    ).toBeUndefined();
  });
});

describe("the intent-reading allowlist", () => {
  it("names only registered detectors", () => {
    const registered = new Set(BUILTIN_CHECKS.map((c) => c.id));
    expect(INTENT_READING_DETECTOR_IDS.filter((id) => !registered.has(id))).toEqual([]);
    // Non-empty, or the obligation below would be vacuous.
    expect(INTENT_READING_DETECTOR_IDS.length).toBeGreaterThan(0);
  });

  it("classifies every intent-reading detector as context_only", () => {
    // Obligation 3 from `docs/project-policy-contract.md`. The AST discovery
    // that proves the allowlist is COMPLETE lives in
    // `packages/cli/test/intent-reading-detectors.test.ts`; this half asserts
    // that everything on it is excluded from authority.
    const table: Readonly<Record<string, string | undefined>> = DETECTOR_POLICY_ELIGIBILITY;
    for (const id of INTENT_READING_DETECTOR_IDS) {
      expect(table[id], id).toBe("context_only");
    }
  });

  it("classifies every OTHER detector as eligible, so exclusion is the exception", () => {
    // Stated as an assertion rather than left implicit: if a future ruling
    // makes a second detector context-only for a reason other than reading
    // intent, this fails and the reason has to be written down.
    const intentReading = new Set(INTENT_READING_DETECTOR_IDS);
    const table: Readonly<Record<string, string | undefined>> = DETECTOR_POLICY_ELIGIBILITY;
    for (const check of BUILTIN_CHECKS) {
      if (intentReading.has(check.id)) continue;
      expect(table[check.id], check.id).toBe("authoritative_policy_eligible");
    }
  });
});

describe("rule-to-eligibility mapping, by example", () => {
  it.each([
    ["path-classifier.generic.gh-actions", "authoritative_policy_eligible"],
    ["secrets.regex", "authoritative_policy_eligible"],
    ["dependencies.new-dependencies", "authoritative_policy_eligible"],
    ["migration.danger-term.rails.drop-table", "authoritative_policy_eligible"],
    ["test-gap.laravel.middleware", "authoritative_policy_eligible"],
    ["scope-expansion.payments", "context_only"],
    ["scope-expansion.auth", "context_only"],
  ])("%s is %s", (ruleId, expected) => {
    expect(policyEligibilityForRule(ruleId)).toBe(expected);
  });

  it("maps secrets.regex to ITSELF, not to `secrets`", () => {
    // The single-rule check whose id contains a dot. Splitting on the first dot
    // would answer `secrets`, which is not a registered detector, so this is
    // the case that makes the longest-prefix rule necessary.
    expect(tryDetectorIdForRule("secrets.regex", registeredDetectorIds())).toBe("secrets.regex");
  });
});
