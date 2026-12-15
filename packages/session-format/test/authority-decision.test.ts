// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 9: what a persisted integrity event may and may not say.
//
// The schema is what a PROGRAMMATIC writer meets. A producer avoiding an
// impossible combination is not the same as a schema refusing one, so every
// coupling the producer respects is asserted here against the schema directly.

import { describe, expect, it } from "vitest";

import {
  authorityViolationCandidacy,
  EVENT_CAPABILITY_TIMING,
  EVENT_ENFORCEMENT_EFFECT,
  type EventOutcome,
  type EventOutcomeKind,
  type EventSubjectKind,
  GroupEvidenceSchema,
  IntegrityEventSchema,
  REASON_CODES,
  REPORT_FILE_SCHEMA_VERSION,
  ReportFileSchema,
  SUBJECT_OUTCOME_CELLS,
  subjectPermitsOutcome,
  VIOLATION_IMPLYING_CODES,
  VIOLATION_NEUTRAL_SCOPE_CODES,
} from "../src/index.js";

const SESSION_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const SHA = "a".repeat(64);
const DIGEST = "b".repeat(64);
const NOW = "2026-01-01T00:00:00Z";
const GROUP_A = `cg_${"1".repeat(64)}`;
const GROUP_B = `cg_${"2".repeat(64)}`;

const RULE = {
  rule_id: "project.deny",
  origin: "local_project" as const,
  layer: "project" as const,
  priority: 100,
};

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    report_id: SESSION_ID,
    source_contribution_sha256: SHA,
    initial_authority_digest: DIGEST,
    evaluated_at: NOW,
    capability_timing: EVENT_CAPABILITY_TIMING,
    enforcement_effect: EVENT_ENFORCEMENT_EFFECT,
    reason_codes: ["scope.path_outside_declared_scope"],
    subject: {
      kind: "change_groups",
      groups: [
        {
          change_group_id: GROUP_A,
          paths: [{ path: "docs/a.md", reason_codes: ["scope.path_outside_declared_scope"] }],
        },
      ],
    },
    outcome: { kind: "decided", decision: "DENY", rule: RULE },
    findings: [],
    ...overrides,
  };
}

const BUDGET_SUBJECT = {
  kind: "authority_budget",
  constraint: "max_files",
  limit: 2,
  actual: 3,
  contributing_change_group_ids: [GROUP_A, GROUP_B],
};

const OUTCOMES: Readonly<Record<EventOutcomeKind, EventOutcome>> = {
  decided: { kind: "decided", decision: "DENY", rule: RULE },
  unresolved_authority: { kind: "unresolved_authority", undetermined_by: ["project.first"] },
  no_matching_rule: { kind: "no_matching_rule" },
  no_policy_configured: { kind: "no_policy_configured" },
  not_decidable_by_rule: { kind: "not_decidable_by_rule" },
};

// =============================================================================
// The effect and the timing are LITERALS
// =============================================================================

describe("a persisted event admits only what a 0.9 producer can emit", () => {
  it("accepts the one effect and the one timing", () => {
    expect(IntegrityEventSchema.safeParse(event()).success).toBe(true);
    expect(EVENT_ENFORCEMENT_EFFECT).toBe("detected_after_write");
    expect(EVENT_CAPABILITY_TIMING).toBe("post_write");
  });

  it("REFUSES refused_at_next_boundary", () => {
    // `EnforcementEffectSchema` carries that member as internal,
    // forward-looking vocabulary, and no 0.9 decision drives an exit code. A
    // persisted schema that accepted it would let a writer make a claim no
    // surface can deliver, which is principle 12 applied to the artifact.
    expect(
      IntegrityEventSchema.safeParse(event({ enforcement_effect: "refused_at_next_boundary" }))
        .success,
    ).toBe(false);
  });

  it("REFUSES any other capability timing", () => {
    expect(IntegrityEventSchema.safeParse(event({ capability_timing: "pre_write" })).success).toBe(
      false,
    );
  });
});

// =============================================================================
// Subject and outcome coupling
// =============================================================================

describe("the subject and outcome coupling table", () => {
  const SUBJECT_KINDS: readonly EventSubjectKind[] = ["change_groups", "authority_budget"];
  const OUTCOME_KINDS = Object.keys(OUTCOMES) as readonly EventOutcomeKind[];

  it("covers the full cross product exactly once", () => {
    expect(SUBJECT_OUTCOME_CELLS).toHaveLength(SUBJECT_KINDS.length * OUTCOME_KINDS.length);
    const seen = new Set(
      SUBJECT_OUTCOME_CELLS.map((cell) => `${cell.subject_kind}:${cell.outcome_kind}`),
    );
    expect(seen.size).toBe(SUBJECT_OUTCOME_CELLS.length);
    for (const subject of SUBJECT_KINDS) {
      for (const outcome of OUTCOME_KINDS) {
        expect(seen.has(`${subject}:${outcome}`), `${subject}:${outcome}`).toBe(true);
      }
    }
  });

  it("permits exactly four outcomes on change_groups and one on a budget", () => {
    const permitted = (subject: EventSubjectKind) =>
      OUTCOME_KINDS.filter((outcome) => subjectPermitsOutcome(subject, outcome)).sort();
    expect(permitted("change_groups")).toEqual([
      "decided",
      "no_matching_rule",
      "no_policy_configured",
      "unresolved_authority",
    ]);
    expect(permitted("authority_budget")).toEqual(["not_decidable_by_rule"]);
  });

  it("the SCHEMA enforces the table, not just the producer", () => {
    for (const subject of SUBJECT_KINDS) {
      for (const outcome of OUTCOME_KINDS) {
        const candidate = event({
          ...(subject === "authority_budget" ? { subject: BUDGET_SUBJECT } : {}),
          outcome: OUTCOMES[outcome],
          reason_codes: ["scope.budget_files_exceeded"],
        });
        expect(IntegrityEventSchema.safeParse(candidate).success, `${subject}:${outcome}`).toBe(
          subjectPermitsOutcome(subject, outcome),
        );
      }
    }
  });
});

// =============================================================================
// Reason codes
// =============================================================================

describe("reason codes", () => {
  it("accepts an EMPTY list", () => {
    // Reachable: a policy-only session where a group matches no rule and no
    // rule is unevaluable emits no code at all, because the per-alias code
    // source is skipped with no bound scope. The outcome discriminant carries
    // the statement instead.
    expect(
      IntegrityEventSchema.safeParse(
        event({ reason_codes: [], outcome: OUTCOMES.no_matching_rule }),
      ).success,
    ).toBe(true);
  });

  it("refuses an unsorted, duplicated or unknown code", () => {
    const bad = (codes: readonly string[]) =>
      IntegrityEventSchema.safeParse(event({ reason_codes: codes })).success;
    expect(bad(["scope.path_protected", "scope.path_denied"])).toBe(false);
    expect(bad(["scope.path_denied", "scope.path_denied"])).toBe(false);
    expect(bad(["scope.invented_code"])).toBe(false);
  });
});

// =============================================================================
// Evidence
// =============================================================================

describe("group and finding evidence", () => {
  it("requires at least one path per group", () => {
    expect(
      IntegrityEventSchema.safeParse(
        event({
          subject: { kind: "change_groups", groups: [{ change_group_id: GROUP_A, paths: [] }] },
        }),
      ).success,
    ).toBe(false);
  });

  it("requires at least one group on a change_groups subject", () => {
    expect(
      IntegrityEventSchema.safeParse(event({ subject: { kind: "change_groups", groups: [] } }))
        .success,
    ).toBe(false);
  });

  it("requires a finding reference to name at least one path", () => {
    // Step 8 refuses a finding whose paths do not map, so a reference with no
    // path is a state the evaluator cannot produce.
    expect(
      IntegrityEventSchema.safeParse(
        event({
          findings: [
            {
              rule_id: "secrets.regex",
              affected_paths: [],
              eligibility: "authoritative_policy_eligible",
              attributed_change_group_ids: [GROUP_A],
            },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it("refuses a finding attributed to a group this event does not carry", () => {
    expect(
      IntegrityEventSchema.safeParse(
        event({
          findings: [
            {
              rule_id: "secrets.regex",
              affected_paths: ["docs/a.md"],
              eligibility: "authoritative_policy_eligible",
              attributed_change_group_ids: [GROUP_B],
            },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it("accepts a context-only reference, which is how exclusion is NAMED", () => {
    const parsed = IntegrityEventSchema.safeParse(
      event({
        findings: [
          {
            rule_id: "scope-expansion.payments",
            affected_paths: ["docs/a.md"],
            eligibility: "context_only",
            attributed_change_group_ids: [GROUP_A],
          },
        ],
      }),
    );
    expect(parsed.success).toBe(true);
  });

  it("refuses findings on a budget subject, which decides nothing about them", () => {
    expect(
      IntegrityEventSchema.safeParse(
        event({
          subject: BUDGET_SUBJECT,
          outcome: OUTCOMES.not_decidable_by_rule,
          reason_codes: ["scope.budget_files_exceeded"],
          findings: [
            {
              rule_id: "secrets.regex",
              affected_paths: ["docs/a.md"],
              eligibility: "authoritative_policy_eligible",
              attributed_change_group_ids: [GROUP_A],
            },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it("refuses duplicate finding identities", () => {
    const one = {
      rule_id: "secrets.regex",
      affected_paths: ["docs/a.md"],
      eligibility: "authoritative_policy_eligible",
      attributed_change_group_ids: [GROUP_A],
    };
    expect(IntegrityEventSchema.safeParse(event({ findings: [one, one] })).success).toBe(false);
  });
});

// =============================================================================
// The wrapper bindings
// =============================================================================

describe("the report wrapper binds its events", () => {
  const INNER_REPORT = {
    schema_version: "1.0",
    session_id: SESSION_ID,
    started_at: NOW,
    ended_at: NOW,
    detected_frameworks: [],
    risk_level: "low",
    changed_files: [],
    results: [],
    rollback_available: false,
  };

  function wrapper(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schema_version: REPORT_FILE_SCHEMA_VERSION,
      kind: "session_bound",
      report_id: SESSION_ID,
      since_kind: "session_id",
      since_ref: SESSION_ID,
      since_resolved_sha: "0".repeat(40),
      source_contribution_sha256: SHA,
      written_at: NOW,
      report: INNER_REPORT,
      rule_provenance: [],
      // M 0.9.0 step 12. This wrapper carries no task, and the schema
      // admits `none` exactly then.
      task_provenance: { source: "none" },
      integrity_events: [event()],
      // M 0.9.0 step 10b: present IFF `integrity_events` is, so a report that
      // was evaluated can always say what it was evaluated against.
      authority_evaluation_binding: {
        initial_authority_digest: DIGEST,
        applied_authority_events: [],
      },
      ...overrides,
    };
  }

  it("accepts a well-formed wrapper", () => {
    expect(ReportFileSchema.safeParse(wrapper()).success).toBe(true);
  });

  it("accepts an EMPTY event list, which means evaluated with no subjects", () => {
    expect(ReportFileSchema.safeParse(wrapper({ integrity_events: [] })).success).toBe(true);
  });

  it("accepts an ABSENT event list, which means no bound authority", () => {
    const {
      integrity_events: _omitted,
      authority_evaluation_binding: _alsoOmitted,
      ...rest
    } = wrapper();
    expect(ReportFileSchema.safeParse(rest).success).toBe(true);
  });

  it("refuses a binding with no events, and events with no binding", () => {
    // The biconditional is what makes the three states exhaustive. Either half
    // alone describes neither "no authority" nor "evaluated with no subjects".
    const { authority_evaluation_binding: _omitted, ...eventsOnly } = wrapper();
    expect(ReportFileSchema.safeParse(eventsOnly).success).toBe(false);
    const { integrity_events: _alsoOmitted, ...bindingOnly } = wrapper();
    expect(ReportFileSchema.safeParse(bindingOnly).success).toBe(false);
  });

  it("refuses an event whose governing_scope_digest differs from the binding", () => {
    const governed = event({ governing_scope_digest: "f".repeat(64) });
    expect(ReportFileSchema.safeParse(wrapper({ integrity_events: [governed] })).success).toBe(
      false,
    );
  });

  it("refuses a waived_by_sequence that names no applied event", () => {
    const waived = event({
      subject: {
        kind: "change_groups",
        groups: [
          {
            change_group_id: GROUP_A,
            paths: [{ path: "docs/a.md", reason_codes: ["scope.path_outside_declared_scope"] }],
            waived_by_sequence: 7,
          },
        ],
      },
    });
    expect(ReportFileSchema.safeParse(wrapper({ integrity_events: [waived] })).success).toBe(false);
  });

  it("accepts a waived_by_sequence that names an applied ALLOW_ONCE", () => {
    const waived = event({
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
    });
    expect(
      ReportFileSchema.safeParse(
        wrapper({
          integrity_events: [waived],
          authority_evaluation_binding: {
            initial_authority_digest: DIGEST,
            // M 0.9.0 step 12 strengthened this refine from "names an applied
            // event" to "names an applied ALLOW_ONCE". An expansion waives
            // nothing, so a group citing one would point at the wrong record.
            applied_authority_events: [
              { sequence: 3, event_digest: "a".repeat(64), application: "ALLOW_ONCE" },
            ],
          },
        }),
      ).success,
    ).toBe(true);
  });

  it("refuses a waiver on a group the authority never faulted", () => {
    // Waiving an unfaulted group waives nothing, so the record would be a claim
    // with no subject. Enforced on the EVENT, which can see its own codes.
    const waived = event({
      reason_codes: ["scope.path_within_declared_scope"],
      subject: {
        kind: "change_groups",
        groups: [
          {
            change_group_id: GROUP_A,
            paths: [{ path: "docs/a.md", reason_codes: ["scope.path_within_declared_scope"] }],
            waived_by_sequence: 3,
          },
        ],
      },
    });
    expect(
      ReportFileSchema.safeParse(
        wrapper({
          integrity_events: [waived],
          authority_evaluation_binding: {
            initial_authority_digest: DIGEST,
            // M 0.9.0 step 12 strengthened this refine from "names an applied
            // event" to "names an applied ALLOW_ONCE". An expansion waives
            // nothing, so a group citing one would point at the wrong record.
            applied_authority_events: [
              { sequence: 3, event_digest: "a".repeat(64), application: "ALLOW_ONCE" },
            ],
          },
        }),
      ).success,
    ).toBe(false);
  });

  it("requires the contribution binding whenever the FIELD is present", () => {
    // Presence, not non-emptiness: `[]` is reachable on a contribution-backed
    // run with no change groups, and it still needs the binding.
    const { source_contribution_sha256: _omitted, ...rest } = wrapper({ integrity_events: [] });
    expect(ReportFileSchema.safeParse(rest).success).toBe(false);
  });

  it("refuses an event whose report_id differs", () => {
    const other = event({ report_id: "sess_01JV8Y7W2M7AABCDEFGHJKMNPZ" });
    expect(ReportFileSchema.safeParse(wrapper({ integrity_events: [other] })).success).toBe(false);
  });

  it("refuses an event whose contribution digest differs", () => {
    const other = event({ source_contribution_sha256: "c".repeat(64) });
    expect(ReportFileSchema.safeParse(wrapper({ integrity_events: [other] })).success).toBe(false);
  });

  it("refuses an event whose evaluated_at differs from written_at", () => {
    const other = event({ evaluated_at: "2026-02-02T02:02:02Z" });
    expect(ReportFileSchema.safeParse(wrapper({ integrity_events: [other] })).success).toBe(false);
  });

  it("refuses two events citing DIFFERENT authority digests", () => {
    // One report describes one session's evaluation against one bound
    // authority. Two digests would be two authorities in one artifact.
    const other = event({
      initial_authority_digest: "d".repeat(64),
      subject: {
        kind: "change_groups",
        groups: [{ change_group_id: GROUP_B, paths: [{ path: "src/b.ts", reason_codes: [] }] }],
      },
    });
    expect(
      ReportFileSchema.safeParse(wrapper({ integrity_events: [event(), other] })).success,
    ).toBe(false);
  });

  it("refuses the SAME change group in two change_groups events", () => {
    // The partition, enforced by the schema. A group with two outcomes is two
    // contradictory statements about one change.
    const second = event({ outcome: OUTCOMES.no_matching_rule, reason_codes: [] });
    expect(
      ReportFileSchema.safeParse(wrapper({ integrity_events: [event(), second] })).success,
    ).toBe(false);
  });

  it("permits a budget event to name a group a change_groups event also carries", () => {
    // Budget events are additional and outside the partition: they decide
    // nothing about the groups they name.
    const budget = event({
      subject: BUDGET_SUBJECT,
      outcome: OUTCOMES.not_decidable_by_rule,
      reason_codes: ["scope.budget_files_exceeded"],
    });
    expect(
      ReportFileSchema.safeParse(wrapper({ integrity_events: [event(), budget] })).success,
    ).toBe(true);
  });
});

describe("the violation-implying codes partition the scope namespace", () => {
  it("classifies every scope.* code exactly once", () => {
    // M 0.9.0 step 10b. `authorityViolationCandidacy` is the ONE derivation of
    // "did the authority fault this group", used by the waiver writer and by the
    // report schema. A code added to the registry later would silently fall
    // outside it and a waiver check would quietly stop recognising it, so the
    // two lists are asserted to partition `scope.*` exactly in both directions.
    const scopeCodes = REASON_CODES.filter((code) => code.startsWith("scope."));
    const classified = [...VIOLATION_IMPLYING_CODES, ...VIOLATION_NEUTRAL_SCOPE_CODES].sort();
    expect(classified).toEqual([...scopeCodes].sort());
    // And no code is in both.
    for (const code of VIOLATION_IMPLYING_CODES) {
      expect(VIOLATION_NEUTRAL_SCOPE_CODES).not.toContain(code);
    }
  });

  it("answers from the stored codes, which is why classification is not stored", () => {
    const faulted = {
      change_group_id: GROUP_A,
      paths: [{ path: "a", reason_codes: ["scope.path_protected" as const] }],
    };
    const clean = {
      change_group_id: GROUP_A,
      paths: [{ path: "a", reason_codes: ["scope.path_within_declared_scope" as const] }],
    };
    expect(authorityViolationCandidacy(GroupEvidenceSchema.parse(faulted))).toBe(true);
    expect(authorityViolationCandidacy(GroupEvidenceSchema.parse(clean))).toBe(false);
  });

  it("answers false for a group with no codes at all, which is the no-scope case", () => {
    const unclassified = {
      change_group_id: GROUP_A,
      paths: [{ path: "a", reason_codes: [] }],
    };
    expect(authorityViolationCandidacy(GroupEvidenceSchema.parse(unclassified))).toBe(false);
  });
});
