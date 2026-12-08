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
  ExpansionEventSchema,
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
  source: { kind: "cli" },
  requested_at: AT,
  base_effective_scope_digest: HEX_B,
  proposed_scope: CONTRACT,
};

function decisionEvent(
  sourceKind: "cli",
  decision: string,
  reasonCodes: readonly string[],
): Record<string, unknown> {
  return {
    kind: "decision",
    request_digest: HEX_B,
    decided_at: AT,
    decision,
    reason_codes: reasonCodes,
    source: { kind: sourceKind },
    // M 0.9.0 step 10b: required on an ALLOW, forbidden on anything else.
    ...(decision === "ALLOW"
      ? { intended_application: { application: "EXPAND_SESSION_SCOPE" } }
      : {}),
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

describe("the four decision cells, exhaustively", () => {
  // CORRECTED in M 0.9.0 step 10a, from eight. The `policy_rule` source was
  // UNSOUND: no predicate in the project-policy vocabulary describes a proposed
  // CONTRACT, and the natural reading needs glob containment, which this
  // project deliberately does not implement. A configured default was
  // considered and rejected on the stronger objection: with nothing
  // constraining what a request may propose, an unconditional ALLOW would
  // authorize whatever contract the requester wrote.
  const SOURCES = ["cli"] as const;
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

  it("forbids exactly the two cells that are policy outcomes", () => {
    // Whoever answers a request either permits it or does not. `WARN` and
    // `REQUIRE_APPROVAL` are outcomes a POLICY produces about a change, and
    // with no sound policy source for an expansion neither has a producer. The
    // state REQUIRE_APPROVAL named is now simply a request with no decision.
    const forbidden = EXPANSION_DECISION_CELLS.filter((c) => c.required_code === null).map(
      (c) => `${c.source_kind}/${c.decision}`,
    );
    expect(forbidden.sort()).toEqual(["cli/REQUIRE_APPROVAL", "cli/WARN"]);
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
        envelope(decisionEvent("cli", "DENY", ["expansion.cli_denied"])),
      ).success,
    ).toBe(true);
  });

  it("accepts the required code beside other evidence", () => {
    // Other namespaces explain WHY, and a decision should carry as much of that
    // as it evaluated.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("cli", "DENY", ["expansion.cli_denied", "scope.path_protected"])),
      ).success,
    ).toBe(true);
  });

  it("refuses a CONTRADICTORY second expansion code", () => {
    // The third correction. "Includes the required code" was not enough: a
    // record carrying both allowed and denied is self-contradictory evidence
    // about one decision.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("cli", "ALLOW", ["expansion.cli_allowed", "expansion.cli_denied"])),
      ).success,
    ).toBe(false);
  });

  it("refuses the wrong expansion code for the cell", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("cli", "DENY", ["expansion.cli_allowed"])),
      ).success,
    ).toBe(false);
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("cli", "ALLOW", ["expansion.cli_denied"])),
      ).success,
    ).toBe(false);
  });

  it("refuses no expansion code at all", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope(decisionEvent("cli", "ALLOW", ["policy.rule_matched"])),
      ).success,
    ).toBe(false);
  });

  it("REFUSES a REQUIRE_APPROVAL decision outright", () => {
    // It has no producer: the cell is forbidden, so no code can satisfy it.
    for (const codes of [["expansion.cli_allowed"], ["policy.rule_matched"]]) {
      expect(
        AuthorityExpansionEventSchema.safeParse(
          envelope(decisionEvent("cli", "REQUIRE_APPROVAL", codes)),
        ).success,
      ).toBe(false);
    }
  });
});

describe("there is no approval record", () => {
  it("REFUSES one", () => {
    // REMOVED in M 0.9.0 step 10a with the policy source that was its only
    // reason to exist. An approval answered a `REQUIRE_APPROVAL` decision,
    // which only a policy could produce.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({
          kind: "approval",
          decision_digest: HEX_B,
          responded_at: AT,
          outcome: "granted",
        }),
      ).success,
    ).toBe(false);
  });

  it("and a PENDING request is still representable, which is what it was for", () => {
    // The state the approval record existed to express is now simply a chain
    // whose last event is a request. Nothing was lost by deleting the record.
    const pending = AuthorityExpansionEventSchema.safeParse(envelope(REQUEST));
    expect(pending.success).toBe(true);
  });

  it("exposes exactly three event kinds", () => {
    expect(ExpansionEventSchema.options.length).toBe(3);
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

  const ALLOW_ONCE = {
    report_id: SESSION,
    source_report_sha256: "e".repeat(64),
    source_contribution_sha256: "d".repeat(64),
    change_group_ids: [`cg_${"1".repeat(64)}`],
  };

  it("accepts both application modes", () => {
    expect(AuthorityExpansionEventSchema.safeParse(envelope(APPLICATION)).success).toBe(true);
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({ ...APPLICATION, application: "ALLOW_ONCE", allow_once: ALLOW_ONCE }),
      ).success,
    ).toBe(true);
    expect(ExpansionApplicationSchema.options).toEqual(["ALLOW_ONCE", "EXPAND_SESSION_SCOPE"]);
  });

  it("REFUSES an approval reference, which no longer exists", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope({ ...APPLICATION, approval_digest: HEX_A }))
        .success,
    ).toBe(false);
  });

  it("requires ALLOW_ONCE to name what it permits", () => {
    // The hole this closes: ALLOW_ONCE used to be specified only by what it
    // does NOT do, leave the effective scope unchanged, which never said which
    // changes were waived.
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({ ...APPLICATION, application: "ALLOW_ONCE" }),
      ).success,
    ).toBe(false);
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({ ...APPLICATION, application: "ALLOW_ONCE", allow_once: ALLOW_ONCE }),
      ).success,
    ).toBe(true);
  });

  it("REFUSES the binding on an EXPAND_SESSION_SCOPE application", () => {
    // The converse, so a binding cannot sit on an application it does not
    // describe: expanding the envelope applies to everything, not to a list.
    expect(
      AuthorityExpansionEventSchema.safeParse(envelope({ ...APPLICATION, allow_once: ALLOW_ONCE }))
        .success,
    ).toBe(false);
  });

  it("requires the binding to name at least one change group", () => {
    expect(
      AuthorityExpansionEventSchema.safeParse(
        envelope({
          ...APPLICATION,
          application: "ALLOW_ONCE",
          allow_once: { ...ALLOW_ONCE, change_group_ids: [] },
        }),
      ).success,
    ).toBe(false);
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
          ...decisionEvent("cli", "ALLOW", ["expansion.cli_allowed"]),
          decided_at: "2020-01-01T00:00:00Z",
        },
        { sequence: 2, previous_event_digest: HEX_B },
      ),
    );
    expect(backwards.success).toBe(true);
  });
});
