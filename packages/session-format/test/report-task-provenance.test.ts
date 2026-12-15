// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 12: where `report.task` came from.
//
// `docs/project-policy-contract.md` recorded the obligation as owed before
// 0.9.0 ships: a report's task field holds EITHER the stored session intent OR
// an explicit `check --task` argument, and nothing in the artifact told them
// apart, so a report presented the second as if it were the first.
//
// The field is REQUIRED on 1.1, so these tests are as much about what the
// schema REFUSES as about what it accepts. An optional field would have let a
// new writer reproduce the exact ambiguity it exists to remove.

import { describe, expect, it } from "vitest";

import {
  REPORT_FILE_SCHEMA_VERSION,
  ReportFileAnyVersionSchema,
  ReportFileSchema,
  type SessionIntent,
} from "../src/index.js";

const SESSION = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const AT = "2026-12-08T10:00:00Z";
const TASK = "add rate limiting to the login route";

const CLI_INTENT: SessionIntent = { channel: "cli", text: TASK };

function file(overrides: Record<string, unknown>, task?: string): unknown {
  return {
    schema_version: REPORT_FILE_SCHEMA_VERSION,
    kind: "session_bound",
    report_id: SESSION,
    since_kind: "session_id",
    since_ref: SESSION,
    since_resolved_sha: "0".repeat(40),
    written_at: AT,
    report: {
      schema_version: "1.0",
      session_id: SESSION,
      started_at: AT,
      ended_at: AT,
      detected_frameworks: [],
      ...(task !== undefined ? { task } : {}),
      risk_level: "low",
      changed_files: [],
      results: [],
      rollback_available: false,
    },
    rule_provenance: [],
    ...overrides,
  };
}

describe("the field is required", () => {
  it("refuses a 1.1 report with no task provenance", () => {
    const parsed = ReportFileSchema.safeParse(file({}));
    expect(parsed.success).toBe(false);
  });
});

describe("source 'session_intent'", () => {
  it("accepts a task that exactly equals the stored intent text", () => {
    const parsed = ReportFileSchema.safeParse(
      file({ task_provenance: { source: "session_intent", session_intent: CLI_INTENT } }, TASK),
    );
    expect(parsed.success).toBe(true);
  });

  it("refuses a task that DIFFERS from the stored intent text", () => {
    // The precise falsehood the field exists to prevent: claiming the task IS
    // the recorded intent while the two strings disagree.
    const parsed = ReportFileSchema.safeParse(
      file(
        { task_provenance: { source: "session_intent", session_intent: CLI_INTENT } },
        "something else entirely",
      ),
    );
    expect(parsed.success).toBe(false);
  });

  it("refuses the source with no stored intent to point at", () => {
    const parsed = ReportFileSchema.safeParse(
      file({ task_provenance: { source: "session_intent" } }, TASK),
    );
    expect(parsed.success).toBe(false);
  });

  it("accepts every capture channel, because intent reuses the session schema", () => {
    // The channel is CALLER-DECLARED and unverified, and that is why the full
    // record travels rather than a bare `channel: string`: each channel has
    // its own validator, and restating the vocabulary here could drift.
    const channels: readonly SessionIntent[] = [
      { channel: "cli", text: TASK },
      { channel: "integration", integration_id: "mcp", text: TASK },
      { channel: "legacy_unattributed", text: TASK },
    ];
    for (const intent of channels) {
      const parsed = ReportFileSchema.safeParse(
        file({ task_provenance: { source: "session_intent", session_intent: intent } }, TASK),
      );
      expect(parsed.success, `channel ${intent.channel} must be accepted`).toBe(true);
    }
  });
});

describe("source 'explicit_check_task'", () => {
  it("accepts a task given at check time on a session with stored intent", () => {
    // The override case. The stored intent is carried anyway, because an
    // override does not rewrite it and a report that dropped the record would
    // hide what the session was actually asked to do.
    const parsed = ReportFileSchema.safeParse(
      file(
        { task_provenance: { source: "explicit_check_task", session_intent: CLI_INTENT } },
        "a different task typed at check time",
      ),
    );
    expect(parsed.success).toBe(true);
  });

  it("accepts a task given at check time with no stored intent at all", () => {
    // Why the source is named `explicit_check_task` and not `check_override`:
    // here it overrides nothing. There was nothing to override.
    const parsed = ReportFileSchema.safeParse(
      file({ task_provenance: { source: "explicit_check_task" } }, TASK),
    );
    expect(parsed.success).toBe(true);
  });

  it("refuses the source with no task present", () => {
    const parsed = ReportFileSchema.safeParse(
      file({ task_provenance: { source: "explicit_check_task" } }),
    );
    expect(parsed.success).toBe(false);
  });
});

describe("source 'none' is a BICONDITIONAL", () => {
  it("accepts a report with no task and no stored intent", () => {
    const parsed = ReportFileSchema.safeParse(file({ task_provenance: { source: "none" } }));
    expect(parsed.success).toBe(true);
  });

  it("refuses 'none' when a task is present", () => {
    const parsed = ReportFileSchema.safeParse(file({ task_provenance: { source: "none" } }, TASK));
    expect(parsed.success).toBe(false);
  });

  it("refuses 'none' when a stored intent is present", () => {
    // The one-directional form admitted this: it would say "no task came from
    // anywhere" while showing exactly where one came from. The resolver
    // defaults the evaluation task to the stored intent text, so a stored
    // intent with no task is unreachable, and the biconditional is that
    // resolver's own truth table rather than an extra rule.
    const parsed = ReportFileSchema.safeParse(
      file({ task_provenance: { source: "none", session_intent: CLI_INTENT } }),
    );
    expect(parsed.success).toBe(false);
  });

  it("refuses 'none' when BOTH are present", () => {
    const parsed = ReportFileSchema.safeParse(
      file({ task_provenance: { source: "none", session_intent: CLI_INTENT } }, TASK),
    );
    expect(parsed.success).toBe(false);
  });
});

describe("a legacy 1.0 report normalizes to null, not to 'none'", () => {
  it("exposes null provenance for a 1.0 report that CARRIES a task", () => {
    // The case that makes `null` necessary. A 1.0 report records a task and
    // nothing about where it came from, so `{ source: "none" }` would be a
    // fabrication on exactly the reports that have one.
    const legacy = {
      schema_version: "1.0",
      kind: "session_bound",
      report_id: SESSION,
      since_kind: "session_id",
      since_ref: SESSION,
      since_resolved_sha: "0".repeat(40),
      written_at: AT,
      report: {
        schema_version: "1.0",
        session_id: SESSION,
        started_at: AT,
        ended_at: AT,
        detected_frameworks: [],
        task: TASK,
        risk_level: "low",
        changed_files: [],
        results: [],
        rollback_available: false,
      },
    };
    const parsed = ReportFileAnyVersionSchema.parse(legacy);
    expect(parsed.schema_version).toBe(REPORT_FILE_SCHEMA_VERSION);
    expect(parsed.task_provenance).toBeNull();
    expect(parsed.report.task).toBe(TASK);
    // Mirrors `rule_provenance` exactly, which is the precedent this follows.
    expect(parsed.rule_provenance).toBeNull();
  });

  it("leaves a 1.1 report's provenance intact through the any-version reader", () => {
    const parsed = ReportFileAnyVersionSchema.parse(
      file({ task_provenance: { source: "session_intent", session_intent: CLI_INTENT } }, TASK),
    );
    expect(parsed.task_provenance).toEqual({
      source: "session_intent",
      session_intent: CLI_INTENT,
    });
  });
});
