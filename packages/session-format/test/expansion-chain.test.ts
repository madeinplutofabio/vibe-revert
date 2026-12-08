// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 0B: expansion-chain coherence.
//
// Two things here are not ordinary schema tests.
//
// The PERMUTATION tests exist because the chain is persisted as separate
// records, so a reader obtains them in whatever order the filesystem
// enumerated. If validity depended on that order, directory order would decide
// whether authority is valid. Every permutation of a chain must produce an
// identical result, failure reasons included.
//
// The EXHAUSTIVENESS test at the bottom asserts which refusal reasons are
// actually reachable, and names the ones that are defensive. A refusal enum
// nobody checks accumulates members that cannot fire, and then nobody knows
// which ones are real.

import { describe, expect, it } from "vitest";

import {
  type AuthorityExpansionEvent,
  AuthorityExpansionEventSchema,
  EXPANSION_CHAIN_INVALID_REASONS,
  type ExpansionChainInvalidReason,
  expansionEventDigest,
  validateExpansionChain,
} from "../src/index.js";

const AT = "2026-11-30T12:00:00Z";
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const AUTH = "c".repeat(64);
const SESSION = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const OTHER_SESSION = "sess_01HZZZZZZZZZZZZZZZZZZZZZZY";

const CONTRACT = { paths: { allowed: ["db/**", "src/**"], denied: [], protected: [] } };

/** A payload built from the digests of the events already in the chain. */
type PayloadFactory = (digests: readonly string[]) => Record<string, unknown>;

interface EnvelopeOverride {
  readonly at: number;
  readonly fields: Record<string, unknown>;
}

/**
 * Build a chain, computing each predecessor digest as it goes.
 *
 * Returns events in SEQUENCE order. Every test that cares about input order
 * shuffles the result explicitly, so no test accidentally depends on the
 * builder's output order.
 */
function build(
  payloads: readonly PayloadFactory[],
  overrides: readonly EnvelopeOverride[] = [],
): AuthorityExpansionEvent[] {
  const events: AuthorityExpansionEvent[] = [];
  const digests: string[] = [];
  for (let i = 0; i < payloads.length; i++) {
    const factory = payloads[i];
    if (factory === undefined) throw new Error("missing payload factory");
    const previous = digests[i - 1];
    const override = overrides.find((o) => o.at === i + 1);
    const raw: Record<string, unknown> = {
      schema_version: "1.0",
      session_id: SESSION,
      sequence: i + 1,
      initial_authority_digest: AUTH,
      event: factory(digests),
      ...(previous === undefined ? {} : { previous_event_digest: previous }),
      ...(override?.fields ?? {}),
    };
    const parsed = AuthorityExpansionEventSchema.parse(raw);
    events.push(parsed);
    digests.push(expansionEventDigest(parsed));
  }
  return events;
}

const request: PayloadFactory = () => ({
  kind: "request",
  source: { kind: "cli" },
  requested_at: AT,
  base_effective_scope_digest: HEX_B,
  proposed_scope: CONTRACT,
});

/**
 * A decision, always CLI-captured.
 *
 * M 0.9.0 step 10a: `WARN` and `REQUIRE_APPROVAL` are no longer producible, so
 * only ALLOW and DENY appear here. The schema refuses the other two outright.
 */
function decision(
  requestIndex: number,
  value: "ALLOW" | "DENY",
  mode: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE" = "EXPAND_SESSION_SCOPE",
): PayloadFactory {
  return (digests) => ({
    kind: "decision",
    request_digest: digests[requestIndex] ?? HEX_A,
    decided_at: AT,
    decision: value,
    reason_codes: [value === "DENY" ? "expansion.cli_denied" : "expansion.cli_allowed"],
    source: { kind: "cli" },
    // M 0.9.0 step 10b: an ALLOW carries the COMPLETE intended application, so
    // a retry can rebuild the application from the decision alone.
    ...(value === "ALLOW"
      ? {
          intended_application:
            mode === "ALLOW_ONCE"
              ? { application: "ALLOW_ONCE", allow_once: ALLOW_ONCE_BINDING }
              : { application: "EXPAND_SESSION_SCOPE" },
        }
      : {}),
  });
}

const ALLOW_ONCE_BINDING = {
  report_id: SESSION,
  source_report_sha256: "e".repeat(64),
  source_contribution_sha256: "d".repeat(64),
  change_group_ids: [`cg_${"1".repeat(64)}`],
};

function application(
  decisionIndex: number,
  mode: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE" = "EXPAND_SESSION_SCOPE",
): PayloadFactory {
  return (digests) => ({
    kind: "application",
    decision_digest: digests[decisionIndex] ?? HEX_A,
    applied_at: AT,
    application: mode,
    ...(mode === "ALLOW_ONCE" ? { allow_once: ALLOW_ONCE_BINDING } : {}),
    resulting_effective_scope_digest: HEX_A,
  });
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const head = items[i];
    if (head === undefined) continue;
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) {
      out.push([head, ...tail]);
    }
  }
  return out;
}

const exercised = new Set<ExpansionChainInvalidReason>();

function expectInvalid(
  events: readonly AuthorityExpansionEvent[],
  reason: ExpansionChainInvalidReason,
  atSequence: number | null,
): void {
  const result = validateExpansionChain(events);
  expect(result.kind).toBe("invalid");
  if (result.kind !== "invalid") return;
  expect(result.reason).toBe(reason);
  expect(result.at_sequence).toBe(atSequence);
  exercised.add(reason);
}

describe("the valid shapes", () => {
  it("accepts request, ALLOW decision, application", () => {
    const chain = build([request, decision(0, "ALLOW"), application(1)]);
    const result = validateExpansionChain(chain);
    expect(result.kind).toBe("valid");
    if (result.kind === "valid") {
      expect(result.indexed.map((e) => e.event.sequence)).toEqual([1, 2, 3]);
    }
  });

  it("accepts a chain that STOPS at a PENDING REQUEST", () => {
    // The state the approval record used to express. M 0.9.0 step 10a removed
    // that record, and nothing was lost: a request nobody has answered is a
    // chain whose last event is a request, and it cannot be applied because an
    // application must reference a decision.
    const chain = build([request]);
    expect(validateExpansionChain(chain).kind).toBe("valid");
  });

  it("accepts ALLOW_ONCE, which the fold later skips", () => {
    const chain = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    expect(validateExpansionChain(chain).kind).toBe("valid");
  });

  it("accepts a DENY decision with no application after it", () => {
    const chain = build([request, decision(0, "DENY")]);
    expect(validateExpansionChain(chain).kind).toBe("valid");
  });
});

describe("input order is irrelevant", () => {
  it("validates a four-event chain identically under all 24 permutations", () => {
    // Two complete operations rather than one, so the permutation space still
    // has four events after M 0.9.0 step 10a removed the approval record.
    const chain = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
      request,
    ]);
    const orders = permutations(chain);
    expect(orders.length).toBe(24);
    for (const order of orders) {
      const result = validateExpansionChain(order);
      expect(result.kind, `order ${order.map((e) => e.sequence).join(",")}`).toBe("valid");
      if (result.kind === "valid") {
        // The returned view is always sequence-ordered, whatever came in.
        expect(result.indexed.map((e) => e.event.sequence)).toEqual([1, 2, 3, 4]);
      }
    }
  });

  it("refuses an invalid chain identically under all permutations, same reason and sequence", () => {
    // The direction that actually matters. A validator could be order-agnostic
    // about valid chains and still report different faults depending on which
    // record it happened to inspect first.
    const chain = build([request, decision(0, "DENY"), application(1)]);
    for (const order of permutations(chain)) {
      const result = validateExpansionChain(order);
      expect(result.kind).toBe("invalid");
      if (result.kind !== "invalid") continue;
      expect(result.reason).toBe("APPLICATION_AFTER_DENY");
      expect(result.at_sequence).toBe(3);
    }
    exercised.add("APPLICATION_AFTER_DENY");
  });

  it("reports at_sequence, never an input index", () => {
    // Reversed input: an index-based report would say 0 where the sequence is 3.
    const chain = build([request, decision(0, "DENY"), application(1)]);
    const result = validateExpansionChain([...chain].reverse());
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") {
      expect(result.at_sequence).toBe(3);
    }
  });
});

describe("structural refusals", () => {
  it("refuses an empty chain", () => {
    expectInvalid([], "EMPTY_CHAIN", null);
  });

  it("refuses a duplicate sequence rather than picking one", () => {
    // Choosing would make the effective scope depend on which copy won.
    const chain = build([request, decision(0, "ALLOW")]);
    const first = chain[0];
    if (first === undefined) throw new Error("fixture");
    expectInvalid([...chain, first], "DUPLICATE_SEQUENCE", 1);
  });

  it("refuses a chain that does not start at 1", () => {
    const chain = build([request, decision(0, "ALLOW")]);
    expectInvalid(chain.slice(1), "MISSING_FIRST_SEQUENCE", 2);
  });

  it("refuses a gap", () => {
    const chain = build([request, decision(0, "ALLOW"), application(1)]);
    const [one, , three] = chain;
    if (one === undefined || three === undefined) throw new Error("fixture");
    expectInvalid([one, three], "SEQUENCE_GAP", 3);
  });

  it("refuses a session mismatch", () => {
    const chain = build(
      [request, decision(0, "ALLOW")],
      [{ at: 2, fields: { session_id: OTHER_SESSION } }],
    );
    expectInvalid(chain, "SESSION_MISMATCH", 2);
  });

  it("refuses an authority mismatch", () => {
    // An event evaluated against a different session-start authority cannot be
    // folded into this chain.
    const chain = build(
      [request, decision(0, "ALLOW")],
      [{ at: 2, fields: { initial_authority_digest: HEX_A } }],
    );
    expectInvalid(chain, "AUTHORITY_MISMATCH", 2);
  });

  it("refuses a broken predecessor, which is how a reorder or a fork shows up", () => {
    const chain = build(
      [request, decision(0, "ALLOW")],
      [{ at: 2, fields: { previous_event_digest: HEX_A } }],
    );
    expectInvalid(chain, "BROKEN_PREDECESSOR", 2);
  });

  it("refuses a reference to an event not in the chain", () => {
    const chain = build([request, decision(5, "ALLOW")]);
    expectInvalid(chain, "UNKNOWN_REFERENCE", 2);
  });

  it("refuses a reference to the wrong kind of event", () => {
    const chain = build([request, decision(0, "ALLOW"), decision(1, "ALLOW")]);
    expectInvalid(chain, "WRONG_REFERENCE_KIND", 3);
  });
});

describe("decision couplings", () => {
  it("refuses an application of a DENY decision", () => {
    const chain = build([request, decision(0, "DENY"), application(1)]);
    expectInvalid(chain, "APPLICATION_AFTER_DENY", 3);
  });

  it("refuses a second decision for one request", () => {
    const chain = build([request, decision(0, "ALLOW"), decision(0, "DENY")]);
    expectInvalid(chain, "DUPLICATE_DECISION_FOR_REQUEST", 3);
  });

  it("accepts an application after an ALLOW with NO approval record", () => {
    // M 0.9.0 step 10a removed six approval-specific refusals with the record
    // they guarded. A permitting decision is itself the answer, so nothing
    // stands between a non-DENY decision and its application.
    const chain = build([request, decision(0, "ALLOW"), application(1)]);
    expect(validateExpansionChain(chain).kind).toBe("valid");
  });

  it("refuses a second application for one decision", () => {
    // ALLOW_ONCE is consumed by exactly one application; a second use requires
    // a second request, decision and record.
    const chain = build([request, decision(0, "ALLOW"), application(1), application(1)]);
    expectInvalid(chain, "DUPLICATE_APPLICATION_FOR_DECISION", 4);
  });
});

describe("the application must be what the decision intended", () => {
  it("refuses an application whose MODE differs from the recorded intention", () => {
    // The decision says EXPAND_SESSION_SCOPE; the application claims a waiver.
    // Without this check a resumed application could be rebuilt as something
    // the decision never authorized.
    const chain = build([
      request,
      decision(0, "ALLOW", "EXPAND_SESSION_SCOPE"),
      application(1, "ALLOW_ONCE"),
    ]);
    expectInvalid(chain, "INTENDED_APPLICATION_MISMATCH", 3);
  });

  it("refuses an application whose BINDING differs from the recorded intention", () => {
    // Same mode, different group set. This is the case a mode-only check would
    // have missed, and it is exactly how a resumed waiver could widen.
    const widened: PayloadFactory = (digests) => ({
      kind: "application",
      decision_digest: digests[1] ?? HEX_A,
      applied_at: AT,
      application: "ALLOW_ONCE",
      allow_once: {
        ...ALLOW_ONCE_BINDING,
        change_group_ids: [`cg_${"1".repeat(64)}`, `cg_${"2".repeat(64)}`],
      },
      resulting_effective_scope_digest: HEX_A,
    });
    const chain = build([request, decision(0, "ALLOW", "ALLOW_ONCE"), widened]);
    expectInvalid(chain, "INTENDED_APPLICATION_MISMATCH", 3);
  });
});

describe("timestamps are not consulted", () => {
  it("accepts a chain whose clock moved backward", () => {
    // An NTP correction must not become an authority failure.
    const backwards: PayloadFactory = (digests) => ({
      kind: "decision",
      request_digest: digests[0] ?? HEX_A,
      decided_at: "2020-01-01T00:00:00Z",
      decision: "ALLOW",
      reason_codes: ["expansion.cli_allowed"],
      source: { kind: "cli" },
      intended_application: { application: "EXPAND_SESSION_SCOPE" },
    });
    const chain = build([request, backwards, application(1)]);
    expect(validateExpansionChain(chain).kind).toBe("valid");
  });
});

describe("every refusal reason is accounted for", () => {
  /**
   * Reasons that cannot be reached through a chain of valid records, kept as
   * defensive checks.
   *
   * `REFERENCE_NOT_EARLIER` is structurally unreachable once the predecessor
   * links validate: a later event's digest covers its predecessor's digest, so
   * referencing a later event would require a hash cycle. It stays because the
   * reference resolver should not depend on the predecessor pass having run
   * first.
   */
  const DEFENSIVE_ONLY: readonly ExpansionChainInvalidReason[] = ["REFERENCE_NOT_EARLIER"];

  it("exercises every reason that is reachable", () => {
    const missing = EXPANSION_CHAIN_INVALID_REASONS.filter(
      (reason) => !exercised.has(reason) && !DEFENSIVE_ONLY.includes(reason),
    );
    expect(missing).toEqual([]);
  });

  it("keeps the defensive set honest", () => {
    // If one of these becomes reachable, it must get a test rather than stay
    // listed here.
    for (const reason of DEFENSIVE_ONLY) {
      expect(exercised.has(reason), `${reason} is now reachable and needs a test`).toBe(false);
    }
  });

  it("has a sorted, duplicate-free reason enum", () => {
    expect([...EXPANSION_CHAIN_INVALID_REASONS]).toEqual(
      [...new Set(EXPANSION_CHAIN_INVALID_REASONS)].sort(),
    );
  });
});
