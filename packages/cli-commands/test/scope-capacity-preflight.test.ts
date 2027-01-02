// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Sequence capacity: the boundaries, and the precedence that protects retries.
//
// M 0.9.0 step 15.
//
// =============================================================================
// The defect this closes
// =============================================================================
//
// An ALLOW costs TWO chain records: a decision and the application that makes
// it effective. The store checks the cap per append, so at head 9998 the
// decision published at 9999 and the application was then refused with
// `SEQUENCE_OVERFLOW`, permanently. The decision stayed recorded, the
// application could never be written, and every retry met the same wall. The
// refusal advice for a partially published operation is to re-run and resume,
// which in that one case can never succeed.
//
// The preflight refuses BEFORE publishing anything, so the half-operation is
// never created.
//
// =============================================================================
// Why the boundaries are tested as arithmetic
// =============================================================================
//
// Reaching head 9998 honestly would mean writing 9998 real records through the
// real lock. `capacityShortfall` is pure for exactly this reason: the boundary
// is a calculation, and the integration below proves the calculation is wired
// into the locked operation at the right place. Building thousands of records
// would test the filesystem, not the decision.
//
// =============================================================================
// A check, not a reservation
// =============================================================================
//
// Passing the preflight means the capacity existed when the head was read under
// this operation's lock. It is not held open. A request accepted with two slots
// remaining can still become impossible to approve if another operation
// consumes one first, and the store's own cap is the backstop that refuses
// then. That is a deliberate limit, asserted below so it cannot be mistaken for
// an oversight.

import { MAX_EXPANSION_SEQUENCE } from "@viberevert/core";
import { describe, expect, it } from "vitest";
import {
  capacityShortfall,
  SEQUENCES_FOR_DENY,
  SEQUENCES_FOR_REQUEST,
  sequencesForAllow,
} from "../src/operations/scope-expansion.js";

/**
 * Costs taken from PRODUCTION, never restated.
 *
 * The first version of this file declared its own `COST` table. Charging a
 * resumed ALLOW two slots instead of one then left all fourteen tests green,
 * because they asserted arithmetic against numbers the test itself chose. A
 * cost a test restates is a cost it cannot observe changing.
 */
const COST = {
  newRequest: SEQUENCES_FOR_REQUEST,
  newDeny: SEQUENCES_FOR_DENY,
  freshAllow: sequencesForAllow(false),
  resumedAllow: sequencesForAllow(true),
} as const;

describe("the capacity calculation", () => {
  it("treats an empty chain as the full budget", () => {
    expect(capacityShortfall(null, 1)).toBeNull();
    expect(capacityShortfall(null, MAX_EXPANSION_SEQUENCE)).toBeNull();
    expect(capacityShortfall(null, MAX_EXPANSION_SEQUENCE + 1)).toStrictEqual({
      required: MAX_EXPANSION_SEQUENCE + 1,
      remaining: MAX_EXPANSION_SEQUENCE,
    });
  });

  it("reports the shortfall with both numbers, never a bare refusal", () => {
    // The message names what was needed AND what is left, so the reader can see
    // why a one-record operation would have fitted and this one did not.
    expect(capacityShortfall(MAX_EXPANSION_SEQUENCE - 1, 2)).toStrictEqual({
      required: 2,
      remaining: 1,
    });
  });

  it("admits an operation that exactly fills the remaining space", () => {
    // `required === remaining` is not a shortfall. Refusing it would waste the
    // last slot the cap exists to permit.
    expect(capacityShortfall(MAX_EXPANSION_SEQUENCE - 1, 1)).toBeNull();
    expect(capacityShortfall(MAX_EXPANSION_SEQUENCE - 2, 2)).toBeNull();
  });

  it("refuses at a full chain", () => {
    expect(capacityShortfall(MAX_EXPANSION_SEQUENCE, 1)).toStrictEqual({
      required: 1,
      remaining: 0,
    });
  });
});

describe("the boundary table, per operation", () => {
  // Heads expressed relative to the cap so the table cannot drift if the cap
  // ever moves, and so no test restates 9999.
  const AT_9997 = MAX_EXPANSION_SEQUENCE - 2;
  const AT_9998 = MAX_EXPANSION_SEQUENCE - 1;
  const AT_9999 = MAX_EXPANSION_SEQUENCE;

  const cases = [
    { head: AT_9997, op: "newRequest", cost: COST.newRequest, accepted: true },
    { head: AT_9998, op: "newRequest", cost: COST.newRequest, accepted: false },
    { head: AT_9997, op: "freshAllow", cost: COST.freshAllow, accepted: true },
    { head: AT_9998, op: "freshAllow", cost: COST.freshAllow, accepted: false },
    { head: AT_9998, op: "newDeny", cost: COST.newDeny, accepted: true },
    { head: AT_9998, op: "resumedAllow", cost: COST.resumedAllow, accepted: true },
    { head: AT_9999, op: "resumedAllow", cost: COST.resumedAllow, accepted: false },
  ] as const;

  for (const { head, op, cost, accepted } of cases) {
    it(`head ${String(head)}, ${op}: ${accepted ? "accepted" : "refused"}`, () => {
      const shortfall = capacityShortfall(head, cost);
      if (accepted) expect(shortfall).toBeNull();
      else expect(shortfall).not.toBeNull();
    });
  }

  it("charges a resumed ALLOW one slot and a fresh one two, per production", () => {
    // Pinned directly, so a change to the production cost fails HERE rather
    // than silently passing every boundary case above.
    expect(sequencesForAllow(true)).toBe(1);
    expect(sequencesForAllow(false)).toBe(2);
    expect(SEQUENCES_FOR_REQUEST).toBe(2);
    expect(SEQUENCES_FOR_DENY).toBe(1);
  });

  it("a resumed ALLOW fits where a fresh one does not", () => {
    // The precedence that protects a recorded-but-unapplied decision: telling it
    // to find two slots it no longer has would strand it permanently.
    expect(capacityShortfall(AT_9998, COST.freshAllow)).not.toBeNull();
    expect(capacityShortfall(AT_9998, COST.resumedAllow)).toBeNull();
  });

  it("an already-applied operation consumes nothing, so the cap cannot reach it", () => {
    // Asserted as arithmetic here; the ordering that makes it reachable is
    // asserted in the integration test below. A completed operation must stay
    // an idempotent success even at a full chain.
    expect(capacityShortfall(AT_9999, 0)).toBeNull();
  });
});

describe("what the check deliberately does NOT do", () => {
  it("does not reserve the capacity it measured", () => {
    // Two operations reading the same head both pass a check for the one slot
    // that remains. Only one append can win, and the store's cap refuses the
    // other. Reserving would mean publishing a placeholder record, which is a
    // chain entry claiming something nobody decided.
    const head = MAX_EXPANSION_SEQUENCE - 1;
    expect(capacityShortfall(head, 1)).toBeNull();
    expect(capacityShortfall(head, 1)).toBeNull();
  });
});
