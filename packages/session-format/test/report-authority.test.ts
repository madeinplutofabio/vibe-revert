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
  appliedWideningCount,
  effectiveScopeDigest,
  expansionEventDigest,
  REPORT_FILE_SCHEMA_VERSION,
  type ReportFile,
  ReportFileSchema,
  reportAuthorityStaleness,
  reportChangeGroups,
  reportViolationCandidateGroups,
  type SessionScopeContract,
  sameAppliedAuthority,
  unwaivedScopeViolationGroups,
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
    // M 0.9.0 step 12. The inner report carries no task, and the wrapper
    // admits `none` exactly then.
    task_provenance: { source: "none" },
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

// =============================================================================
// M 0.9.0 step 12: the application mode on an applied authority record
// =============================================================================
//
// Expansions and waivers are both applied events, and before step 12 the
// binding held `{ sequence, event_digest }` with no way to tell them apart. A
// report therefore could not say that the declared scope was widened, and
// subtracting the waivers it happened to cite would have been a LOWER bound
// rather than an answer: an `ALLOW_ONCE` covering groups absent from a report
// leaves no trace in that report.

describe("an applied record states its mode", () => {
  it("records EXPAND_SESSION_SCOPE on a widening", () => {
    const events = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    const applied = appliedAuthorityEvents(events);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.application).toBe("EXPAND_SESSION_SCOPE");
  });

  it("records ALLOW_ONCE on a waiver", () => {
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    const applied = appliedAuthorityEvents(events);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.application).toBe("ALLOW_ONCE");
  });

  it("reads the mode from the record rather than inferring it", () => {
    // Both modes in one chain, so an implementation that guessed from position,
    // from the resulting digest, or from the presence of `allow_once` on the
    // DECISION would get one of the two wrong.
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
      request,
      decision(3, "ALLOW"),
      application(4, "EXPAND_SESSION_SCOPE"),
    ]);
    expect(appliedAuthorityEvents(events).map((e) => [e.sequence, e.application])).toEqual([
      [3, "ALLOW_ONCE"],
      [6, "EXPAND_SESSION_SCOPE"],
    ]);
  });
});

describe("the widening count ignores ALLOW_ONCE", () => {
  it("counts a widening", () => {
    const events = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    const binding = report(events).authority_evaluation_binding;
    expect(binding).toBeDefined();
    if (binding === undefined) return;
    expect(appliedWideningCount(binding)).toBe(1);
  });

  it("does NOT count a waiver", () => {
    // The sentence "the declared scope was widened" must be false here. A
    // waiver clears a recovery candidate for one contribution and moves no
    // envelope, so counting it would make the report claim a widening that
    // never happened.
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    const binding = report(events).authority_evaluation_binding;
    expect(binding).toBeDefined();
    if (binding === undefined) return;
    expect(binding.applied_authority_events).toHaveLength(1);
    expect(appliedWideningCount(binding)).toBe(0);
  });

  it("separates the two in a mixed chain", () => {
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
      request,
      decision(3, "ALLOW"),
      application(4, "EXPAND_SESSION_SCOPE"),
    ]);
    const binding = report(events).authority_evaluation_binding;
    expect(binding).toBeDefined();
    if (binding === undefined) return;
    expect(binding.applied_authority_events).toHaveLength(2);
    expect(appliedWideningCount(binding)).toBe(1);
  });
});

describe("a waiver must cite an applied ALLOW_ONCE, not merely an applied event", () => {
  /** The faulted group, carrying a waiver that cites `sequence`. */
  function waivedGroups(sequence: number): readonly Record<string, unknown>[] {
    return [
      {
        change_group_id: GROUP_A,
        paths: [{ path: "docs/a.md", reason_codes: ["scope.path_outside_declared_scope"] }],
        waived_by_sequence: sequence,
      },
    ];
  }

  function reportWithWaiver(
    events: readonly AuthorityExpansionEvent[],
    sequence: number,
  ): { readonly success: boolean } {
    const base = report([]);
    return ReportFileSchema.safeParse({
      ...base,
      integrity_events: [
        {
          ...base.integrity_events?.[0],
          subject: { kind: "change_groups", groups: waivedGroups(sequence) },
        },
      ],
      authority_evaluation_binding: {
        initial_authority_digest: AUTHORITY_DIGEST,
        applied_authority_events: appliedAuthorityEvents(events),
      },
    });
  }

  it("accepts a waiver citing an applied ALLOW_ONCE", () => {
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    expect(reportWithWaiver(events, 3).success).toBe(true);
  });

  it("REFUSES a waiver citing an applied EXPAND_SESSION_SCOPE", () => {
    // The sequence IS in `applied_authority_events`, so the step-10b form of
    // this refine accepted it. An expansion waives nothing, so the citation
    // pointed at the wrong record rather than at none, and that was all the
    // schema could express while the applied list held no mode.
    const events = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    expect(appliedAuthorityEvents(events).map((e) => e.sequence)).toEqual([3]);
    expect(reportWithWaiver(events, 3).success).toBe(false);
  });

  it("still refuses a waiver citing a sequence that was never applied", () => {
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    expect(reportWithWaiver(events, 99).success).toBe(false);
  });
});

describe("staleness compares the COMPLETE record", () => {
  it("is stale when the stored mode disagrees with the chain", () => {
    // The digest already covers the mode, so a disagreement here means the
    // binding contradicts its own digest. Comparing two of three fields would
    // have accepted that silently, which is why `sameAppliedAuthority` owns
    // the comparison for both this check and the ALLOW_ONCE writer's.
    const events = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    const base = report(events);
    const applied = base.authority_evaluation_binding?.applied_authority_events ?? [];
    const tampered: ReportFile = {
      ...base,
      authority_evaluation_binding: {
        initial_authority_digest: AUTHORITY_DIGEST,
        applied_authority_events: applied.map((e) => ({
          ...e,
          application: "ALLOW_ONCE" as const,
        })),
      },
    };
    expect(reportAuthorityStaleness(tampered, events).kind).toBe("stale");
  });

  it("and agrees with itself on an untouched report", () => {
    const events = build([request, decision(0, "ALLOW"), application(1, "EXPAND_SESSION_SCOPE")]);
    const applied = appliedAuthorityEvents(events);
    expect(sameAppliedAuthority(applied, appliedAuthorityEvents(events))).toBe(true);
    expect(reportAuthorityStaleness(report(events), events).kind).toBe("current");
  });
});

describe("unwaived scope violations", () => {
  it("names a faulted group with no waiver", () => {
    expect([...unwaivedScopeViolationGroups(report([]))]).toEqual([GROUP_A]);
  });

  it("EXCLUDES a faulted group a waiver has cleared", () => {
    const events = build([
      request,
      decision(0, "ALLOW", "ALLOW_ONCE"),
      application(1, "ALLOW_ONCE"),
    ]);
    const base = report([]);
    const waived = ReportFileSchema.parse({
      ...base,
      integrity_events: [
        {
          ...base.integrity_events?.[0],
          subject: {
            kind: "change_groups",
            groups: [
              {
                change_group_id: GROUP_A,
                paths: [{ path: "docs/a.md", reason_codes: ["scope.path_outside_declared_scope"] }],
                waived_by_sequence: 3,
              },
            ],
          },
        },
      ],
      authority_evaluation_binding: {
        initial_authority_digest: AUTHORITY_DIGEST,
        applied_authority_events: appliedAuthorityEvents(events),
      },
    });
    // Excluded from RECOVERY, and still faulted: the codes say what the
    // authority said, and a waiver does not change that.
    expect([...unwaivedScopeViolationGroups(waived)]).toEqual([]);
    expect([...reportViolationCandidateGroups(waived)]).toEqual([GROUP_A]);
  });
});
