// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 5: the session record's 1.0 -> 1.1 migration, and the active
// lock's, which the same constant moves.
//
// All three fixtures were produced by running the PUBLISHED
// `viberevert@0.8.0-beta.2` from npm against a throwaway repository: install,
// init, start (captured in-flight), edit a file, end (captured again). The
// CONTENT is the released writer's, not this file's idea of what 1.0 looked
// like, which is the beta.2 defect shape.
//
// One deliberate deviation from the bytes on a user's disk: the repository
// formatter requires a trailing newline, and these files have one while the
// product writes none. Harmless here, because every use below parses them as
// JSON and a trailing newline does not change the parsed value. A fixture that
// ever needs EXACT bytes, for instance one a digest is taken over, must be
// excluded from the formatter instead of carrying this deviation.
//
// Regenerate only from a published release, never from the working tree.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  ActiveSessionLockAnyVersionSchema,
  ActiveSessionLockSchema,
  AuthoritySnapshotSchema,
  SESSION_STATE_SCHEMA_VERSION,
  SessionScopeContractSchema,
  SessionStateAnyVersionSchema,
  SessionStateSchema,
  scopeContractDigest,
} from "../src/index.js";

/**
 * The fields these tests read by name are DECLARED, with the index signature
 * only for spreading.
 *
 * A bare `Record<string, unknown>` would make every `raw.schema_version` an
 * index-signature access, which `noPropertyAccessFromIndexSignature` rejects
 * (TS4111) while Biome's `useLiteralKeys` rejects the bracket form, leaving no
 * spelling that satisfies both.
 */
interface LegacyRaw {
  readonly schema_version?: unknown;
  readonly session_id?: unknown;
  readonly task?: unknown;
  readonly [key: string]: unknown;
}

function fixture(name: string): LegacyRaw {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/schema-1-0/${name}`, import.meta.url), "utf8"),
  ) as LegacyRaw;
}

const INFLIGHT = fixture("session-inflight.json");
const ENDED = fixture("session-ended.json");
const LOCK = fixture("active-session.json");

/**
 * The in-flight fixture as a CURRENT record: version bumped, and the bare
 * `task` replaced by structured intent.
 *
 * Built by hand rather than taken from the lift, so a test comparing the two
 * is comparing independent values.
 */
const { task: INFLIGHT_TASK, ...INFLIGHT_WITHOUT_TASK } = INFLIGHT;
const CURRENT = {
  ...INFLIGHT_WITHOUT_TASK,
  schema_version: SESSION_STATE_SCHEMA_VERSION,
  intent: { channel: "cli" as const, text: String(INFLIGHT_TASK) },
};

const CONTRACT = SessionScopeContractSchema.parse({
  paths: { allowed: ["src/**"], denied: [], protected: [] },
});
const AUTHORITY = AuthoritySnapshotSchema.parse({
  scope: {
    contract: CONTRACT,
    acceptance: { kind: "config_declared", authorized_at: "2026-12-01T12:30:29Z" },
  },
  scope_digest: scopeContractDigest(CONTRACT),
});

describe("the committed fixtures are genuine 1.0 artifacts", () => {
  it.each([
    ["session-inflight.json", INFLIGHT],
    ["session-ended.json", ENDED],
    ["active-session.json", LOCK],
  ])("%s declares 1.0 and carries no authority", (_name, raw) => {
    expect(raw.schema_version).toBe("1.0");
    expect(raw).not.toHaveProperty("authority_snapshot");
  });

  it("covers both an in-flight and an ended session, not just one", () => {
    // Without the ended fixture the lift would only ever be exercised against
    // the five-field minimum, leaving the 0.8 end-of-session fields untested.
    expect(INFLIGHT).not.toHaveProperty("ended_at");
    expect(ENDED).toHaveProperty("ended_at");
    expect(ENDED).toHaveProperty("after_status_z_path");
    expect(ENDED).toHaveProperty("contribution_sha256");
  });
});

describe("the writer schemas refuse 1.0", () => {
  it("refuses all three legacy artifacts", () => {
    // The substance of the bump. A current writer must not be able to emit a
    // record labelled with a version it does not own.
    expect(SessionStateSchema.safeParse(INFLIGHT).success).toBe(false);
    expect(SessionStateSchema.safeParse(ENDED).success).toBe(false);
    expect(ActiveSessionLockSchema.safeParse(LOCK).success).toBe(false);
  });
});

describe("the any-version readers lift 1.0 to 1.1", () => {
  it.each([
    ["in-flight", INFLIGHT],
    ["ended", ENDED],
  ])("accepts the %s session and reports the current version", (_label, raw) => {
    const parsed = SessionStateAnyVersionSchema.parse(raw);
    expect(parsed.schema_version).toBe(SESSION_STATE_SCHEMA_VERSION);
  });

  it("preserves every other field verbatim", () => {
    // The lift touches the version and relabels `task` as an intent. Nothing
    // else moves: a normalization that dropped `contribution_sha256` would
    // break selective rollback for exactly the sessions this keeps readable.
    const parsed = SessionStateAnyVersionSchema.parse(ENDED);
    const { schema_version: _version, task: _task, ...rest } = ENDED;
    for (const [key, value] of Object.entries(rest)) {
      expect(parsed[key as keyof typeof parsed], `${key} must survive the lift`).toEqual(value);
    }
  });

  it("adds no authority to a legacy session", () => {
    // Authority binds at session start and cannot be back-filled, so a lifted
    // legacy session must stay authority-free rather than gain an empty one.
    const parsed = SessionStateAnyVersionSchema.parse(INFLIGHT);
    expect(parsed.authority_snapshot).toBeUndefined();
  });

  it("relabels a legacy task as an UNATTRIBUTED intent", () => {
    // Not `cli`. A 1.0 record cannot say which route it came through, because
    // the published 0.8 MCP `start_session` tool wrote `task` as well, so
    // guessing would fabricate attribution.
    const parsed = SessionStateAnyVersionSchema.parse(INFLIGHT);
    expect(parsed.intent).toEqual({
      channel: "legacy_unattributed",
      text: INFLIGHT.task,
    });
    expect(parsed).not.toHaveProperty("task");
  });

  it("leaves intent absent when the legacy record had no task", () => {
    const { task: _dropped, ...noTask } = INFLIGHT;
    const parsed = SessionStateAnyVersionSchema.parse(noTask);
    expect(parsed.intent).toBeUndefined();
  });

  it("carries a NUL-bearing legacy task through the lift VERBATIM", () => {
    // Synthetic, because the captured fixture will not contain one, and the
    // escape rather than a raw byte so this source file stays text.
    //
    // This is the case that forced the legacy intent arm to keep
    // `nonBlankString`: the shipped 1.0 schema accepted a NUL in `task`, so
    // routing legacy text through the stricter atom would make a schema-valid
    // artifact unreadable.
    const task = `audit${"\u0000"}payments`;
    const parsed = SessionStateAnyVersionSchema.parse({ ...INFLIGHT, task });
    expect(parsed.intent).toEqual({ channel: "legacy_unattributed", text: task });
  });

  it("refuses a legacy record carrying BOTH task and intent", () => {
    // A mislabeled artifact: the 1.0 branch has no `intent` key and is strict,
    // and the 1.1 branch refuses the version.
    expect(
      SessionStateAnyVersionSchema.safeParse({
        ...INFLIGHT,
        intent: { channel: "cli", text: "x" },
      }).success,
    ).toBe(false);
  });

  it("refuses a 1.1 record still carrying a bare task", () => {
    // The shape a developer could hold between step 5a and 5b. Deliberately
    // NOT lifted: an any-version branch for an unreleased intermediate shape
    // would be permanent complexity bought for a transient state.
    expect(
      SessionStateAnyVersionSchema.safeParse({
        ...INFLIGHT,
        schema_version: SESSION_STATE_SCHEMA_VERSION,
      }).success,
    ).toBe(false);
  });

  it("lifts the active lock too, which is the second artifact this constant moves", () => {
    const parsed = ActiveSessionLockAnyVersionSchema.parse(LOCK);
    expect(parsed.schema_version).toBe(SESSION_STATE_SCHEMA_VERSION);
    expect(parsed.session_id).toBe(LOCK.session_id);
    expect(parsed.task).toBe(LOCK.task);
  });

  it("passes a genuine 1.1 record through untouched", () => {
    // The union tries the current branch first. If that order regressed, a
    // valid 1.1 record could be reported as a malformed 1.0 one.
    expect(SessionStateAnyVersionSchema.parse(CURRENT)).toEqual(CURRENT);

    // The lock keeps the flat `task`: it is a display projection.
    const currentLock = { ...LOCK, schema_version: SESSION_STATE_SCHEMA_VERSION };
    expect(ActiveSessionLockAnyVersionSchema.parse(currentLock)).toEqual(currentLock);
  });

  it("accepts a 1.1 session carrying authority", () => {
    const withAuthority = { ...CURRENT, authority_snapshot: AUTHORITY };
    expect(SessionStateSchema.safeParse(withAuthority).success).toBe(true);
    expect(SessionStateAnyVersionSchema.safeParse(withAuthority).success).toBe(true);
  });
});

describe("the NORMALIZED legacy value is re-parseable, deliberately", () => {
  it("passes the strict current schema after the lift", () => {
    // A deliberate difference from the report wrapper, whose normalized legacy
    // value is deliberately NOT re-parseable.
    //
    // Here it must be, and the reason is that WRITERS STAY STRICT: `endSession`
    // rebuilds the record as `{...existingState, ended_at, ...}` and parses it
    // with `SessionStateSchema`. If the lift preserved "1.0", that parse would
    // fail, and making the writer version-tolerant would be exactly backwards.
    //
    // The visible consequence, recorded in MIGRATIONS.md: ending a session
    // started before 0.9 rewrites its record at 1.1, data unchanged.
    const lifted = SessionStateAnyVersionSchema.parse(INFLIGHT);
    expect(SessionStateSchema.safeParse(lifted).success).toBe(true);
  });

  it("survives the endSession-shaped rebuild", () => {
    // The exact shape `core.endSession` builds, asserted here so the coupling
    // between the lift and that writer is pinned rather than assumed.
    const lifted = SessionStateAnyVersionSchema.parse(INFLIGHT);
    const rebuilt = {
      ...lifted,
      ended_at: "2026-12-01T12:31:56Z",
      after_status_path: `${".viberevert/sessions"}/${lifted.session_id}/after-status.txt`,
    };
    expect(SessionStateSchema.safeParse(rebuilt).success).toBe(true);
  });
});

describe("a MISLABELED artifact is rejected, not accepted as legacy", () => {
  it("rejects a record claiming 1.0 while carrying authority_snapshot", () => {
    // Both branches must refuse: the 1.0 branch omits the key and is strict, so
    // it is an unknown key there; the 1.1 branch refuses the version. If either
    // accepted it, a producer could label a 1.1 record as 1.0 and have its
    // authority silently honoured by a reader that thinks it is legacy.
    const mislabeled = { ...INFLIGHT, authority_snapshot: AUTHORITY };
    expect(mislabeled.schema_version).toBe("1.0");
    expect(SessionStateAnyVersionSchema.safeParse(mislabeled).success).toBe(false);
    expect(SessionStateSchema.safeParse(mislabeled).success).toBe(false);
  });

  it("rejects an unknown schema_version in either direction", () => {
    expect(
      SessionStateAnyVersionSchema.safeParse({ ...INFLIGHT, schema_version: "0.9" }).success,
    ).toBe(false);
    expect(
      SessionStateAnyVersionSchema.safeParse({ ...INFLIGHT, schema_version: "2.0" }).success,
    ).toBe(false);
    expect(
      ActiveSessionLockAnyVersionSchema.safeParse({ ...LOCK, schema_version: "0.9" }).success,
    ).toBe(false);
  });
});

describe("version tolerance is NOT general leniency", () => {
  it("refuses a legacy record with an unknown key", () => {
    expect(
      SessionStateAnyVersionSchema.safeParse({ ...INFLIGHT, effective_scope: {} }).success,
    ).toBe(false);
  });

  it("refuses a legacy lock with an unknown key", () => {
    expect(
      ActiveSessionLockAnyVersionSchema.safeParse({ ...LOCK, authority_digest: "x" }).success,
    ).toBe(false);
  });

  it("refuses every broken cross-field coupling on a legacy record", () => {
    const { after_status_path: _p, ...endedWithoutPath } = ENDED;
    expect(SessionStateAnyVersionSchema.safeParse(endedWithoutPath).success).toBe(false);

    const zWithoutEnd = { ...INFLIGHT, after_status_z_path: "a/b.z" };
    expect(SessionStateAnyVersionSchema.safeParse(zWithoutEnd).success).toBe(false);

    const { contribution_sha256: _d, ...contributionWithoutDigest } = ENDED;
    expect(SessionStateAnyVersionSchema.safeParse(contributionWithoutDigest).success).toBe(false);

    const contributionOnInflight = { ...INFLIGHT, contribution_path: "a/c.json" };
    expect(SessionStateAnyVersionSchema.safeParse(contributionOnInflight).success).toBe(false);
  });

  it("refuses a non-canonical stored path on a legacy record", () => {
    expect(
      SessionStateAnyVersionSchema.safeParse({ ...INFLIGHT, before_status_path: "../escape.txt" })
        .success,
    ).toBe(false);
  });

  it("refuses a blank required field on a legacy record", () => {
    expect(SessionStateAnyVersionSchema.safeParse({ ...INFLIGHT, session_id: "  " }).success).toBe(
      false,
    );
  });
});
