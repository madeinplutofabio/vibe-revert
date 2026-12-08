// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10a: the effective scope, derived from the initial contract plus
// the accepted expansion chain.
//
// Three of the obligations `expansion-chain.ts` recorded for step 10 are
// properties of this fold rather than of the write path, which is the point:
// they hold on every READ of a session's authority, not only at the moment a
// record was created. A record that slipped past a writer is still refused.

import { describe, expect, it } from "vitest";

import {
  type AuthorityExpansionEvent,
  AuthorityExpansionEventSchema,
  EFFECTIVE_SCOPE_FOLD_INVALID_REASONS,
  effectiveScopeDigest,
  expansionEventDigest,
  foldEffectiveScope,
  type SessionScopeContract,
} from "../src/index.js";

const SESSION = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-30T12:00:00Z";
const AUTH = "c".repeat(64);
const CONTRIBUTION = "d".repeat(64);
const GROUP = `cg_${"1".repeat(64)}`;

const INITIAL: SessionScopeContract = {
  paths: { allowed: ["src/**"], denied: [], protected: [] },
};
const WIDER: SessionScopeContract = {
  paths: { allowed: ["docs/**", "src/**"], denied: [], protected: [] },
};
const WIDER_STILL: SessionScopeContract = {
  paths: { allowed: ["docs/**", "infra/**", "src/**"], denied: [], protected: [] },
};

type PayloadFactory = (digests: readonly string[]) => Record<string, unknown>;

/** Build a chain, computing each predecessor digest as it goes. */
function build(payloads: readonly PayloadFactory[]): AuthorityExpansionEvent[] {
  const events: AuthorityExpansionEvent[] = [];
  const digests: string[] = [];
  for (const [index, factory] of payloads.entries()) {
    const previous = digests[index - 1];
    const parsed = AuthorityExpansionEventSchema.parse({
      schema_version: "1.0",
      session_id: SESSION,
      sequence: index + 1,
      ...(previous === undefined ? {} : { previous_event_digest: previous }),
      initial_authority_digest: AUTH,
      event: factory(digests),
    });
    events.push(parsed);
    digests.push(expansionEventDigest(parsed));
  }
  return events;
}

function request(base: SessionScopeContract, proposed: SessionScopeContract): PayloadFactory {
  return () => ({
    kind: "request",
    source: { kind: "cli" },
    requested_at: AT,
    base_effective_scope_digest: effectiveScopeDigest(base),
    proposed_scope: proposed,
  });
}

const ALLOW_ONCE_BINDING = {
  report_id: SESSION,
  source_report_sha256: "e".repeat(64),
  source_contribution_sha256: CONTRIBUTION,
  change_group_ids: [GROUP],
};

function decision(
  requestIndex: number,
  value: "ALLOW" | "DENY" = "ALLOW",
  mode: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE" = "EXPAND_SESSION_SCOPE",
): PayloadFactory {
  return (digests) => ({
    kind: "decision",
    request_digest: digests[requestIndex] ?? "",
    decided_at: AT,
    decision: value,
    reason_codes: [value === "DENY" ? "expansion.cli_denied" : "expansion.cli_allowed"],
    source: { kind: "cli" },
    // M 0.9.0 step 10b: the COMPLETE intended application, so the chain can
    // prove the application is what the decision said it would be.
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

function application(
  decisionIndex: number,
  mode: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE",
  resulting: SessionScopeContract,
): PayloadFactory {
  return (digests) => ({
    kind: "application",
    decision_digest: digests[decisionIndex] ?? "",
    applied_at: AT,
    application: mode,
    ...(mode === "ALLOW_ONCE" ? { allow_once: ALLOW_ONCE_BINDING } : {}),
    resulting_effective_scope_digest: effectiveScopeDigest(resulting),
  });
}

function folded(events: readonly AuthorityExpansionEvent[], initial = INITIAL) {
  const out = foldEffectiveScope(initial, events);
  if (out.kind !== "folded") {
    throw new Error(`expected a fold, got ${out.reason}`);
  }
  return out;
}

function invalidReason(events: readonly AuthorityExpansionEvent[], initial = INITIAL): string {
  const out = foldEffectiveScope(initial, events);
  if (out.kind !== "invalid") throw new Error("expected a refusal");
  return out.reason;
}

// =============================================================================
// The common cases
// =============================================================================

describe("the effective scope", () => {
  it("is the initial contract when nothing was requested", () => {
    // Not a special case: a session that never asked for more has the scope it
    // started with, and that is the overwhelmingly common state.
    const out = folded([]);
    expect(out.contract).toEqual(INITIAL);
    expect(out.digest).toBe(effectiveScopeDigest(INITIAL));
    expect(out.moved_at_sequences).toEqual([]);
  });

  it("is the initial contract while a request is still PENDING", () => {
    // Fails closed by construction: an application must reference a decision,
    // so an unanswered request cannot move anything. This is the state the
    // removed approval record used to represent.
    const out = folded(build([request(INITIAL, WIDER)]));
    expect(out.contract).toEqual(INITIAL);
  });

  it("is the initial contract after a DENY", () => {
    const out = folded(build([request(INITIAL, WIDER), decision(0, "DENY")]));
    expect(out.contract).toEqual(INITIAL);
  });

  it("MOVES to the proposed scope after an EXPAND_SESSION_SCOPE application", () => {
    const out = folded(
      build([request(INITIAL, WIDER), decision(0), application(1, "EXPAND_SESSION_SCOPE", WIDER)]),
    );
    expect(out.contract).toEqual(WIDER);
    expect(out.digest).toBe(effectiveScopeDigest(WIDER));
    expect(out.moved_at_sequences).toEqual([3]);
  });

  it("does NOT move for an ALLOW_ONCE application", () => {
    const out = folded(
      build([
        request(INITIAL, WIDER),
        decision(0, "ALLOW", "ALLOW_ONCE"),
        application(1, "ALLOW_ONCE", INITIAL),
      ]),
    );
    expect(out.contract).toEqual(INITIAL);
    expect(out.moved_at_sequences).toEqual([]);
  });

  it("composes two expansions, each computed against the previous result", () => {
    const out = folded(
      build([
        request(INITIAL, WIDER),
        decision(0),
        application(1, "EXPAND_SESSION_SCOPE", WIDER),
        request(WIDER, WIDER_STILL),
        decision(3),
        application(4, "EXPAND_SESSION_SCOPE", WIDER_STILL),
      ]),
    );
    expect(out.contract).toEqual(WIDER_STILL);
    expect(out.moved_at_sequences).toEqual([3, 6]);
  });
});

// =============================================================================
// Staleness
// =============================================================================

describe("a request is bound to the base it was computed against", () => {
  it("REFUSES a request whose base is not what it applied onto", () => {
    // The staleness guard. This chain's request was computed against the
    // already-widened scope while nothing had widened it yet.
    expect(
      invalidReason(
        build([
          request(WIDER, WIDER_STILL),
          decision(0),
          application(1, "EXPAND_SESSION_SCOPE", WIDER_STILL),
        ]),
      ),
    ).toBe("STALE_REQUEST_BASE");
  });

  it("REFUSES a second request built against the SAME base as the first", () => {
    // The case the guard exists for, and the one a writer alone could not
    // prevent: both requests were legitimate when written, and the second's
    // base went stale the moment the first one landed. Applying both would
    // silently discard the first expansion.
    expect(
      invalidReason(
        build([
          request(INITIAL, WIDER),
          decision(0),
          application(1, "EXPAND_SESSION_SCOPE", WIDER),
          request(INITIAL, WIDER_STILL),
          decision(3),
          application(4, "EXPAND_SESSION_SCOPE", WIDER_STILL),
        ]),
      ),
    ).toBe("STALE_REQUEST_BASE");
  });

  it("accepts an ALLOW_ONCE that does not disturb a later request's base", () => {
    // A one-time waiver leaves the envelope alone, so a request built against
    // the pre-waiver base is still current afterwards.
    const out = folded(
      build([
        request(INITIAL, WIDER),
        decision(0, "ALLOW", "ALLOW_ONCE"),
        application(1, "ALLOW_ONCE", INITIAL),
        request(INITIAL, WIDER),
        decision(3),
        application(4, "EXPAND_SESSION_SCOPE", WIDER),
      ]),
    );
    expect(out.contract).toEqual(WIDER);
  });
});

// =============================================================================
// The recorded result
// =============================================================================

describe("an application's recorded result must be what it produced", () => {
  it("REFUSES an EXPAND_SESSION_SCOPE whose resulting digest is wrong", () => {
    expect(
      invalidReason(
        build([
          request(INITIAL, WIDER),
          decision(0),
          // Claims the result is the initial scope while expanding to WIDER.
          application(1, "EXPAND_SESSION_SCOPE", INITIAL),
        ]),
      ),
    ).toBe("RESULTING_DIGEST_MISMATCH");
  });

  it("REFUSES an ALLOW_ONCE that claims the scope moved", () => {
    // The mirror case, and the one that makes "ALLOW_ONCE leaves the envelope
    // alone" a checked property rather than a comment.
    expect(
      invalidReason(
        build([
          request(INITIAL, WIDER),
          decision(0, "ALLOW", "ALLOW_ONCE"),
          application(1, "ALLOW_ONCE", WIDER),
        ]),
      ),
    ).toBe("RESULTING_DIGEST_MISMATCH");
  });

  it("carries a CHAIN_INVALID refusal through, with the chain's own reason", () => {
    const chain = build([request(INITIAL, WIDER), decision(0, "DENY")]);
    const applied = build([
      request(INITIAL, WIDER),
      decision(0, "DENY"),
      application(1, "EXPAND_SESSION_SCOPE", WIDER),
    ]);
    expect(foldEffectiveScope(INITIAL, chain).kind).toBe("folded");
    const out = foldEffectiveScope(INITIAL, applied);
    expect(out.kind).toBe("invalid");
    if (out.kind !== "invalid") return;
    expect(out.reason).toBe("CHAIN_INVALID");
    expect(out.chain_reason).toBe("APPLICATION_AFTER_DENY");
    expect(out.at_sequence).toBe(3);
  });

  it("declares every refusal reason it can produce", () => {
    expect([...EFFECTIVE_SCOPE_FOLD_INVALID_REASONS].sort()).toEqual([
      "CHAIN_INVALID",
      "RESULTING_DIGEST_MISMATCH",
      "STALE_REQUEST_BASE",
    ]);
  });
});

// =============================================================================
// Order independence
// =============================================================================

describe("the fold is order-independent", () => {
  const chain = build([
    request(INITIAL, WIDER),
    decision(0),
    application(1, "EXPAND_SESSION_SCOPE", WIDER),
    request(WIDER, WIDER_STILL),
    decision(3),
    application(4, "EXPAND_SESSION_SCOPE", WIDER_STILL),
  ]);

  function shuffled(items: readonly AuthorityExpansionEvent[], seed: number) {
    const out = [...items];
    let state = seed;
    for (let i = out.length - 1; i > 0; i -= 1) {
      state = (state * 1103515245 + 12345) % 2147483648;
      const j = state % (i + 1);
      const a = out[i];
      const b = out[j];
      if (a !== undefined && b !== undefined) {
        out[i] = b;
        out[j] = a;
      }
    }
    return out;
  }

  it("folds every shuffle to the same result, over ALL THREE record kinds", () => {
    // Not applications alone: a directory listing is just as likely to hand
    // back an out-of-order request, and a fold that read the input order would
    // compute a different base for it.
    const expected = JSON.stringify(folded(chain));
    for (const seed of [1, 7, 991, 20260101, 5]) {
      expect(JSON.stringify(folded(shuffled(chain, seed))), `seed ${seed}`).toBe(expected);
    }
  });

  it("refuses an invalid chain identically whatever the order", () => {
    const broken = build([
      request(WIDER, WIDER_STILL),
      decision(0),
      application(1, "EXPAND_SESSION_SCOPE", WIDER_STILL),
    ]);
    for (const seed of [1, 7, 991]) {
      const out = foldEffectiveScope(INITIAL, shuffled(broken, seed));
      expect(out.kind).toBe("invalid");
      if (out.kind !== "invalid") continue;
      expect(out.reason).toBe("STALE_REQUEST_BASE");
      expect(out.at_sequence).toBe(3);
    }
  });

  it("mutates neither the contract nor the events", () => {
    const before = JSON.stringify({ INITIAL, chain });
    folded(chain);
    expect(JSON.stringify({ INITIAL, chain })).toBe(before);
  });
});
