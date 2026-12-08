// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: whether a persisted report still describes applied
// authority.
//
// The asymmetry is the design, so it is the test: a request and a denial CANNOT
// make a report stale, and an applied expansion or waiver can. Neither request
// nor denial changes what an evaluation is judged against, so a report that
// predates one still describes the authority a reader holds.

import { describe, expect, it } from "vitest";

import {
  type AuthorityExpansionEvent,
  AuthorityExpansionEventSchema,
  appliedAuthorityEvents,
  effectiveScopeDigest,
  expansionEventDigest,
  REPORT_FILE_SCHEMA_VERSION,
  type ReportFile,
  ReportFileSchema,
  reportAuthorityStaleness,
  reportChangeGroups,
  reportViolationCandidateGroups,
  type SessionScopeContract,
  waiversForContribution,
} from "../src/index.js";

const SESSION = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const AT = "2026-12-08T10:00:00Z";
const AUTHORITY_DIGEST = "a".repeat(64);
const CONTRIBUTION = "d".repeat(64);
const OTHER_CONTRIBUTION = "c".repeat(64);
const REPORT_SHA = "e".repeat(64);
const GROUP_A = `cg_${"1".repeat(64)}`;
const GROUP_B = `cg_${"2".repeat(64)}`;

const CONTRACT: SessionScopeContract = {
  paths: { allowed: ["src/**"], denied: [], protected: [] },
};
const WIDER: SessionScopeContract = {
  paths: { allowed: ["docs/**", "src/**"], denied: [], protected: [] },
};

const BINDING = {
  report_id: SESSION,
  source_report_sha256: REPORT_SHA,
  source_contribution_sha256: CONTRIBUTION,
  change_group_ids: [GROUP_A],
};

type Payload = (digests: readonly string[]) => Record<string, unknown>;

function build(payloads: readonly Payload[]): AuthorityExpansionEvent[] {
  const events: AuthorityExpansionEvent[] = [];
  const digests: string[] = [];
  for (const [index, factory] of payloads.entries()) {
    const previous = index === 0 ? undefined : digests[index - 1];
    const parsed = AuthorityExpansionEventSchema.parse({
      schema_version: "1.0",
      session_id: SESSION,
      sequence: index + 1,
      initial_authority_digest: AUTHORITY_DIGEST,
      ...(previous === undefined ? {} : { previous_event_digest: previous }),
      event: factory(digests),
    });
    events.push(parsed);
    digests.push(expansionEventDigest(parsed));
  }
  return events;
}

const request: Payload = () => ({
  kind: "request",
  source: { kind: "cli" },
  requested_at: AT,
  base_effective_scope_digest: effectiveScopeDigest(CONTRACT),
  proposed_scope: WIDER,
});

function decision(
  requestIndex: number,
  value: "ALLOW" | "DENY",
  mode: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE" = "EXPAND_SESSION_SCOPE",
): Payload {
  return (digests) => ({
    kind: "decision",
    request_digest: digests[requestIndex] ?? "",
    decided_at: AT,
    decision: value,
    reason_codes: [value === "DENY" ? "expansion.cli_denied" : "expansion.cli_allowed"],
    source: { kind: "cli" },
    ...(value === "ALLOW"
      ? {
          intended_application:
            mode === "ALLOW_ONCE"
              ? { application: "ALLOW_ONCE", allow_once: BINDING }
              : { application: "EXPAND_SESSION_SCOPE" },
        }
      : {}),
  });
}

function application(decisionIndex: number, mode: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE"): Payload {
  return (digests) => ({
    kind: "application",
    decision_digest: digests[decisionIndex] ?? "",
    applied_at: AT,
    application: mode,
    ...(mode === "ALLOW_ONCE" ? { allow_once: BINDING } : {}),
    resulting_effective_scope_digest: effectiveScopeDigest(
      mode === "ALLOW_ONCE" ? CONTRACT : WIDER,
    ),
  });
}

function report(
  events: readonly AuthorityExpansionEvent[],
  overrides: Record<string, unknown> = {},
): ReportFile {
  const groups = [
    {
      change_group_id: GROUP_A,
      paths: [{ path: "docs/a.md", reason_codes: ["scope.path_outside_declared_scope"] }],
    },
    {
      change_group_id: GROUP_B,
      paths: [{ path: "src/b.ts", reason_codes: ["scope.path_within_declared_scope"] }],
    },
  ];
  return ReportFileSchema.parse({
    schema_version: REPORT_FILE_SCHEMA_VERSION,
    kind: "session_bound",
    report_id: SESSION,
    since_kind: "session_id",
    since_ref: SESSION,
    since_resolved_sha: "0".repeat(40),
    source_contribution_sha256: CONTRIBUTION,
    written_at: AT,
    report: {
      schema_version: "1.0",
      session_id: SESSION,
      started_at: AT,
      ended_at: AT,
      detected_frameworks: [],
      risk_level: "low",
      changed_files: [],
      results: [],
      rollback_available: false,
    },
    rule_provenance: [],
    integrity_events: [
      {
        report_id: SESSION,
        source_contribution_sha256: CONTRIBUTION,
        initial_authority_digest: AUTHORITY_DIGEST,
        evaluated_at: AT,
        capability_timing: "post_write",
        enforcement_effect: "detected_after_write",
        reason_codes: ["scope.path_outside_declared_scope"],
        subject: { kind: "change_groups", groups },
        outcome: { kind: "no_policy_configured" },
        findings: [],
      },
    ],
    authority_evaluation_binding: {
      initial_authority_digest: AUTHORITY_DIGEST,
      applied_authority_events: appliedAuthorityEvents(events),
    },
    ...overrides,
  });
}

describe("applied events are the only thing compared", () => {
  it("lists applications only, sorted by sequence", () => {
    const events = build([
      request,
      decision(0, "ALLOW"),
      application(1, "EXPAND_SESSION_SCOPE"),
      request,
    ]);
    const applied = appliedAuthorityEvents(events);
    expect(applied.map((e) => e.sequence)).toEqual([3]);
    expect(applied[0]?.event_digest).toBe(
      expansionEventDigest(events[2] as AuthorityExpansionEvent),
    );
  });

  it("is order-independent", () => {
    const events = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    const shuffled = [events[2], events[0], events[1]] as AuthorityExpansionEvent[];
    expect(appliedAuthorityEvents(shuffled)).toEqual(appliedAuthorityEvents(events));
  });
});

describe("staleness", () => {
  it("is current when nothing has been applied since", () => {
    const events = build([request, decision(0, "ALLOW")]);
    expect(reportAuthorityStaleness(report(events), events).kind).toBe("current");
  });

  it("is current on an empty chain", () => {
    expect(reportAuthorityStaleness(report([]), []).kind).toBe("current");
  });

  it("a REQUEST does not make a report stale", () => {
    const before = build([request]);
    const after = build([request, request]);
    expect(reportAuthorityStaleness(report(before), after).kind).toBe("current");
  });

  it("a DENIAL does not make a report stale", () => {
    const before = build([request]);
    const after = build([request, decision(0, "DENY")]);
    expect(reportAuthorityStaleness(report(before), after).kind).toBe("current");
  });

  it("an applied EXPANSION does", () => {
    const before = build([request]);
    const after = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    const staleness = reportAuthorityStaleness(report(before), after);
    expect(staleness.kind).toBe("stale");
    if (staleness.kind === "stale") {
      expect(staleness.added).toHaveLength(1);
      expect(staleness.missing).toEqual([]);
    }
  });

  it("an applied WAIVER does", () => {
    const before = build([request]);
    const after = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    expect(reportAuthorityStaleness(report(before), after).kind).toBe("stale");
  });

  it("reports MISSING separately, because an altered chain is not ordinary staleness", () => {
    const after = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    const staleness = reportAuthorityStaleness(report(after), []);
    expect(staleness.kind).toBe("stale");
    if (staleness.kind === "stale") {
      expect(staleness.added).toEqual([]);
      expect(staleness.missing).toHaveLength(1);
    }
  });

  it("answers no_authority for a report with no binding", () => {
    const {
      integrity_events: _events,
      authority_evaluation_binding: _binding,
      ...rest
    } = report([]);
    const without = ReportFileSchema.parse(rest);
    expect(reportAuthorityStaleness(without, []).kind).toBe("no_authority");
  });
});

describe("waivers are keyed on the contribution, not the report", () => {
  it("returns a waiver whose contribution matches", () => {
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    const waivers = waiversForContribution(events, CONTRIBUTION);
    expect(waivers).toHaveLength(1);
    expect(waivers[0]?.sequence).toBe(3);
    expect(waivers[0]?.binding.change_group_ids).toEqual([GROUP_A]);
  });

  it("skips a waiver granted against ANOTHER contribution", () => {
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    expect(waiversForContribution(events, OTHER_CONTRIBUTION)).toEqual([]);
  });

  it("skips an EXPAND_SESSION_SCOPE application, which waives nothing", () => {
    const events = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    expect(waiversForContribution(events, CONTRIBUTION)).toEqual([]);
  });
});

describe("what a report says about its groups", () => {
  it("names every group", () => {
    expect([...reportChangeGroups(report([]))].sort()).toEqual([GROUP_A, GROUP_B].sort());
  });

  it("names only the FAULTED ones as violation candidates", () => {
    // Derived from the stored codes, because classification is deliberately not
    // stored. `GROUP_B` is within scope, so it is named but not faulted.
    expect([...reportViolationCandidateGroups(report([]))]).toEqual([GROUP_A]);
  });
});
