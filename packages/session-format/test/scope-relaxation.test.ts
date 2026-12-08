// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: permitted relaxation.
//
// One positive per permitted move and one negative per refusal reason, which is
// the detector-predictability pattern applied to an authority check: the
// positives are what stop the negatives passing vacuously against a function
// that can no longer permit anything.
//
// The redundant-pattern case is asserted ACCEPTED on purpose. Without glob
// containment the only sound position is that an added pattern is never claimed
// to be non-redundant, and pinning that keeps it a recorded decision rather
// than an accident of the implementation.

import { describe, expect, it } from "vitest";

import {
  permittedRelaxation,
  RELAXATION_REFUSAL_REASONS,
  type RelaxationRefusalReason,
  type SessionScopeContract,
} from "../src/index.js";

const BASE: SessionScopeContract = {
  paths: { allowed: ["src/**"], denied: ["src/secret/**"], protected: [".github/**"] },
  limits: { max_files: 10, max_deletions: 2, deletion_denied: ["src/keep/**"] },
};

function withPaths(overrides: Partial<SessionScopeContract["paths"]>): SessionScopeContract {
  return { ...BASE, paths: { ...BASE.paths, ...overrides } };
}

function withLimits(
  overrides: Partial<NonNullable<SessionScopeContract["limits"]>>,
): SessionScopeContract {
  return { ...BASE, limits: { ...BASE.limits, ...overrides } };
}

const exercised = new Set<RelaxationRefusalReason>();

function expectRefused(
  proposed: SessionScopeContract,
  reason: RelaxationRefusalReason,
  field?: string,
): void {
  const verdict = permittedRelaxation(BASE, proposed);
  expect(verdict.kind).toBe("refused");
  if (verdict.kind !== "refused") return;
  expect(verdict.reason).toBe(reason);
  if (field !== undefined) expect(verdict.field).toBe(field);
  exercised.add(reason);
}

describe("permitted widenings", () => {
  it("accepts an added allowed pattern", () => {
    expect(permittedRelaxation(BASE, withPaths({ allowed: ["docs/**", "src/**"] })).kind).toBe(
      "permitted",
    );
  });

  it("accepts a RAISED numeric budget", () => {
    expect(permittedRelaxation(BASE, withLimits({ max_files: 11 })).kind).toBe("permitted");
  });

  it("accepts a budget LIFTED entirely", () => {
    const { max_files: _dropped, ...rest } = BASE.limits ?? {};
    expect(permittedRelaxation(BASE, { ...BASE, limits: rest }).kind).toBe("permitted");
  });

  it("accepts a REDUNDANT added pattern, and claims nothing about redundancy", () => {
    // `src/a/**` adds nothing semantically beside `src/**`. Proving that needs
    // glob containment, which is deliberately not implemented, so the honest
    // answer is to accept it: an added pattern cannot narrow anything.
    expect(permittedRelaxation(BASE, withPaths({ allowed: ["src/**", "src/a/**"] })).kind).toBe(
      "permitted",
    );
  });
});

describe("refusals", () => {
  it("refuses a removed allowed pattern", () => {
    expectRefused(withPaths({ allowed: [] }), "ALLOWED_PATTERN_REMOVED", "paths.allowed");
  });

  it("refuses ANY change to paths.denied, in either direction", () => {
    expectRefused(withPaths({ denied: [] }), "NEGATIVE_RULES_CHANGED", "paths.denied");
    expectRefused(
      withPaths({ denied: ["src/other/**", "src/secret/**"] }),
      "NEGATIVE_RULES_CHANGED",
      "paths.denied",
    );
  });

  it("refuses ANY change to paths.protected", () => {
    expectRefused(withPaths({ protected: [] }), "NEGATIVE_RULES_CHANGED", "paths.protected");
  });

  it("refuses a change to limits.deletion_denied", () => {
    expectRefused(
      withLimits({ deletion_denied: undefined }),
      "DELETION_DENIED_CHANGED",
      "limits.deletion_denied",
    );
  });

  it("refuses a lowered budget", () => {
    expectRefused(withLimits({ max_files: 9 }), "LIMIT_TIGHTENED", "limits.max_files");
  });

  it("refuses a budget the base does not declare", () => {
    expectRefused(
      withLimits({ max_change_groups: 5 }),
      "LIMIT_INTRODUCED",
      "limits.max_change_groups",
    );
  });

  it("refuses a no-op", () => {
    expectRefused(BASE, "NO_OP");
  });
});

describe("the three negative declarations have NO expansion route", () => {
  it("which is the capability boundary, not an oversight", () => {
    // A `scope.path_denied`, `scope.path_protected` or
    // `scope.deletion_denied_path` violation cannot be expanded or waived,
    // because the only contract change that would cover it is a change to a
    // prohibition. Protected means protected.
    for (const proposed of [
      withPaths({ denied: [] }),
      withPaths({ protected: [] }),
      withLimits({ deletion_denied: undefined }),
    ]) {
      expect(permittedRelaxation(BASE, proposed).kind).toBe("refused");
    }
  });
});

describe("coverage", () => {
  it("exercises every refusal reason", () => {
    // A closed enum with an unexercised member is a refusal nobody has seen.
    const missing = RELAXATION_REFUSAL_REASONS.filter((reason) => !exercised.has(reason));
    expect(missing).toEqual([]);
  });
});
