// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 0B: scope expansion as four chained events.
//
// The eight-cell coupling is checked EXHAUSTIVELY over the cross product of
// decision source and decision rather than by spot-checking remembered cases,
// because an unspecified cell is a state the product would accept without
// anyone having decided it should exist.

import { describe, expect, it } from "vitest";

import {
  AUTHORITY_EXPANSION_EVENT_KEYS,
  AUTHORITY_EXPANSION_SCHEMA_VERSION,
  AuthorityExpansionEventSchema,
  EXPANSION_DECISION_CELLS,
  ExpansionApplicationSchema,
  PolicyDecisionSchema,
  requiredExpansionCode,
} from "../src/index.js";

const NUL = "\u0000";
const AT = "2026-11-30T12:00:00Z";
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const SESSION = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";

const CONTRACT = {
  paths: { allowed: ["src/**"], denied: [], protected: [] },
};

const PROVENANCE = {
  rule_id: "ci.protect",
  origin: "local_project",
  layer: "project",
  priority: 0,
} as const;

function envelope(event: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    schema_version: AUTHORITY_EXPANSION_SCHEMA_VERSION,
    session_id: SESSION,
    sequence: 1,
    initial_authority_digest: HEX_A,
    event,
    ...overrides,
  };
}

const REQUEST = {
  kind: "request",
  source: { kind: "agent", id: "claude" },
  requested_at: AT,
  base_effective_scope_digest: HEX_B,
  proposed_scope: CONTRACT,
};

function decisionEvent(
  sourceKind: "policy_rule" | "user",
  decision: string,
  reasonCodes: readonly string[],
): Record<string, unknown> {
  return {
    kind: "decision",
    request_digest: HEX_B,
    decided_at: AT,
    decision,
    reason_codes: reasonCodes,
    source:
      sourceKind === "policy_rule" ? { kind: "policy_rule", rule: PROVENANCE } : { kind: "user" },
  };
}

describe("the artifact family", () => {
  it("starts at 1.0, because nothing older ever wrote one", () => {
    expect(AUTHORITY_EXPANSION_SCHEMA_VERSION).toBe("1.0");
  });

  it("refuses a schema_version it does not know", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope(REQUEST, { schema_version: "1.1" })).success,
    ).toBe(false);
  });

  it("exposes the envelope keys the digest coverage test compares against", () => {
    expect(AUTHORITY_EXPANSION_EVENT_KEYS).toEqual([
      "event",
      "initial_authority_digest",
      "previous_event_digest",
      "schema_version",
      "sequence",
      "session_id",
    ]);
  });
});

describe("the envelope", () => {
  it("accepts a first event with no predecessor", () => {
    expect(AuthorityExpansionEventSchema.safeParse(envelope(REQUEST)).success).toBe(true);
  });

  it("refuses sequence 1 WITH a predecessor", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope(REQUEST, { previous_event_digest: HEX_B }))
        .success,
    ).toBe(false);
  });

  it("refuses a later sequence WITHOUT a predecessor", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope(REQUEST, { sequence: 2 })).success,
    ).toBe(false);
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(REQUEST, { sequence: 2, previous_event_digest: HEX_B }),
      ).success,
    ).toBe(true);
  });

  it("refuses sequence 0 and a fractional sequence", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope(REQUEST, { sequence: 0 })).success,
    ).toBe(false);
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope(REQUEST, { sequence: 1.5 })).success,
    ).toBe(false);
  });

  it("refuses a session id that is not a prefixed ULID", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope(REQUEST, { session_id: "sess_nope" }))
        .success,
    ).toBe(false);
  });

  it("refuses an unknown envelope key", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope(REQUEST, { written_by: "claude" })).success,
    ).toBe(false);
  });
});

describe("the request event", () => {
  it("carries a COMPLETE proposed contract, not a path list", () => {
    // A path-only request cannot express a budget or a dependency relaxation,
    // and both are first-class scope constraints.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({ ...REQUEST, proposed_scope: undefined, requested_paths: ["db/**"] }),
      ).success,
    ).toBe(false);
  });

  it("requires the base effective-scope digest", () => {
    // The staleness guard: without it a request computed before another
    // expansion landed could still be applied.
    const { base_effective_scope_digest: _omitted, ...withoutBase } = REQUEST;
    expect(AuthorityExpansionEventSchema.safeParse(envelope(withoutBase)).success).toBe(false);
  });

  it("accepts an optional display-only reason and refuses NUL in it", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({ ...REQUEST, reason: "the fix needs a workflow change" }),
      ).success,
    ).toBe(true);
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope({ ...REQUEST, reason: `a${NUL}b` })).success,
    ).toBe(false);
  });

  it("refuses a proposed scope that declares nothing", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({
          ...REQUEST,
          proposed_scope: { paths: { allowed: [], denied: [], protected: [] } },
        }),
      ).success,
    ).toBe(false);
  });
});

describe("the eight decision cells, exhaustively", () => {
  const SOURCES = ["policy_rule", "user"] as const;
  const DECISIONS = PolicyDecisionSchema.options;

  it("declares exactly the cross product, with no cell unspecified", () => {
    const declared = EXPANSION_DECISION_CELLS.map((c) => `${c.source_kind}/${c.decision}`).sort();
    const expected = SOURCES.flatMap((s) => DECISIONS.map((d) => `${s}/${d}`)).sort();
    expect(declared).toEqual(expected);
  });

  it("declares each cell exactly once", () => {
    const keys = EXPANSION_DECISION_CELLS.map((c) => `${c.source_kind}/${c.decision}`);
    expect(keys.length).toBe(new Set(keys).size);
  });

  it("forbids exactly the two user cells that are policy outcomes", () => {
    // A human answering a request either permits it or does not. A human
    // emitting REQUIRE_APPROVAL would be requesting approval from themselves.
    const forbidden = EXPANSION_DECISION_CELLS.filter((c) => c.required_code === null).map(
      (c) => `${c.source_kind}/${c.decision}`,
    );
    expect(forbidden.sort()).toEqual(["user/REQUIRE_APPROVAL", "user/WARN"]);
  });

  it.each(EXPANSION_DECISION_CELLS)("enforces $source_kind / $decision", ({
    source_kind,
    decision,
    required_code,
  }) => {
    const codes = required_code === null ? ["policy.rule_matched"] : [required_code];
    const parsed = AuthorityExpansionEventSchema.safeParse(
      envelope(decisionEvent(source_kind, decision, codes)),
    );
    expect(parsed.success).toBe(required_code !== null);
  });

  it("agrees with requiredExpansionCode for every cell", () => {
    for (const cell of EXPANSION_DECISION_CELLS) {
      expect(requiredExpansionCode(cell.source_kind, cell.decision)).toBe(cell.required_code);
    }
  });
});

describe("the decision event carries EXACTLY one expansion outcome code", () => {
  it("accepts the required code alone", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("policy_rule", "DENY", ["expansion.policy_denied"])),
      ).success,
    ).toBe(true);
  });

  it("accepts the required code beside other evidence", () => {
    // Other namespaces explain WHY, and a decision should carry as much of that
    // as it evaluated.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(
          decisionEvent("policy_rule", "DENY", ["expansion.policy_denied", "scope.path_protected"]),
        ),
      ).success,
    ).toBe(true);
  });

  it("refuses a CONTRADICTORY second expansion code", () => {
    // The third correction. "Includes the required code" was not enough: a
    // record carrying both allowed and denied is self-contradictory evidence
    // about one decision.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(
          decisionEvent("policy_rule", "ALLOW", [
            "expansion.policy_allowed",
            "expansion.policy_denied",
          ]),
        ),
      ).success,
    ).toBe(false);
  });

  it("refuses the wrong expansion code for the cell", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("policy_rule", "DENY", ["expansion.policy_allowed"])),
      ).success,
    ).toBe(false);
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("user", "ALLOW", ["expansion.policy_allowed"])),
      ).success,
    ).toBe(false);
  });

  it("refuses no expansion code at all", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("policy_rule", "ALLOW", ["policy.rule_matched"])),
      ).success,
    ).toBe(false);
  });

  it("requires approval_required for a REQUIRE_APPROVAL decision", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("policy_rule", "REQUIRE_APPROVAL", ["expansion.approval_required"])),
      ).success,
    ).toBe(true);
  });
});

describe("the approval event", () => {
  const APPROVAL = {
    kind: "approval",
    decision_digest: HEX_B,
    responded_at: AT,
    outcome: "granted",
  };

  it("accepts granted and refused", () => {
    expect(AuthorityExpansionEventSchema.safeParse(envelope(APPROVAL)).success).toBe(true);
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope({ ...APPROVAL, outcome: "refused" }))
        .success,
    ).toBe(true);
  });

  it("stores NO reason codes", () => {
    // `reasonCodesForApproval` derives them. A stored copy is a second
    // serialization of one fact that could disagree with the outcome.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({ ...APPROVAL, reason_codes: ["expansion.user_approved"] }),
      ).success,
    ).toBe(false);
  });

  it("is its own record, so a pending approval is representable", () => {
    // A REQUIRE_APPROVAL decision with no approval event after it is exactly
    // "awaiting the human", and the bundled design could not express it.
    const pending = AuthorityExpansionEventSchema.safeParse(
      envelope(decisionEvent("policy_rule", "REQUIRE_APPROVAL", ["expansion.approval_required"])),
    );
    expect(pending.success).toBe(true);
  });
});

describe("the application event", () => {
  const APPLICATION = {
    kind: "application",
    decision_digest: HEX_B,
    applied_at: AT,
    application: "EXPAND_SESSION_SCOPE",
    resulting_effective_scope_digest: HEX_A,
  };

  it("accepts both application modes", () => {
    expect(AuthorityExpansionEventSchema.safeParse(envelope(APPLICATION)).success).toBe(true);
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({ ...APPLICATION, application: "ALLOW_ONCE" }),
      ).success,
    ).toBe(true);
    expect(ExpansionApplicationSchema.options).toEqual(["ALLOW_ONCE", "EXPAND_SESSION_SCOPE"]);
  });

  it("allows an approval reference, whose PRESENCE rule is the chain's to enforce", () => {
    // The record cannot see the decision it references, so "present iff
    // REQUIRE_APPROVAL" lives in `validateExpansionChain`. Asserted here so the
    // division of labour is explicit rather than assumed.
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope({ ...APPLICATION, approval_digest: HEX_A }))
        .success,
    ).toBe(true);
  });

  it("requires the resulting effective-scope digest", () => {
    const { resulting_effective_scope_digest: _omitted, ...withoutResult } = APPLICATION;
    expect(AuthorityExpansionEventSchema.safeParse(envelope(withoutResult)).success).toBe(false);
  });
});

describe("timestamps are descriptive", () => {
  it("accepts an event whose timestamp precedes the one it references", () => {
    // Sequence numbers and digests establish order. Rejecting this would turn a
    // clock correction into an authority failure.
    const backwards = AuthorityExpansionEventSchema.safeParse(
      envelope(
        {
          ...decisionEvent("policy_rule", "ALLOW", ["expansion.policy_allowed"]),
          decided_at: "2020-01-01T00:00:00Z",
        },
        { sequence: 2, previous_event_digest: HEX_B },
      ),
    );
    expect(backwards.success).toBe(true);
  });
});
