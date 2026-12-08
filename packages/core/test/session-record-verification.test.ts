// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 5: the two fresh-write verifiers, as pure functions.
//
// Pure on purpose. Every check below is exercised without touching a
// filesystem, so none of these cases depends on provoking a real IO fault. The
// gate tests in `session-start-verification-gates.test.ts` then only have to
// prove the ORDERING and the cleanup, not the arithmetic.
//
// The cases that matter most are the shape-valid mutations: a record with a
// different `checkpoint_id`, `evaluation_snapshot` or `started_at` parses
// cleanly and carries intact authority, so digest-only verification would have
// accepted every one of them.

import {
  AuthoritySnapshotSchema,
  initialAuthorityDigest,
  SESSION_STATE_SCHEMA_VERSION,
  SessionScopeContractSchema,
  type SessionState,
  SessionStateSchema,
  scopeContractDigest,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import {
  identifyActiveLockBytes,
  RECORD_VERIFICATION_FAILURES,
  verifyActiveLockRecord,
  verifySessionRecord,
} from "../src/session-record-verification.js";

const SESSION_ID = "sess_01JV8Z0N6E9QABCDEFGHIJKLMN";
const OTHER_SESSION_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPR";
const CHECKPOINT_ID = "cp_01JV8Z0N6FP3ABCDEFGHIJKLMN";
const STARTED_AT = "2026-12-01T12:30:29Z";

const EVALUATION_SNAPSHOT = {
  risk_block_on: "critical",
  risk_warn_on: "medium",
  checks: {
    secrets: true,
    dependencies: true,
    migrations: true,
    auth: true,
    payments: true,
    infra: true,
    tests: true,
    scope_expansion: true,
  },
  frameworks: { mode: "auto", detected_at_start: [] },
  rollback_exclude: [],
  verify_commands: [],
} as const;

const CONTRACT = SessionScopeContractSchema.parse({
  paths: { allowed: ["src/**"], denied: [], protected: [] },
});
const AUTHORITY = AuthoritySnapshotSchema.parse({
  scope: {
    contract: CONTRACT,
    acceptance: { kind: "config_declared", authorized_at: STARTED_AT },
  },
  scope_digest: scopeContractDigest(CONTRACT),
});

function sessionState(overrides: Record<string, unknown> = {}): SessionState {
  return SessionStateSchema.parse({
    schema_version: SESSION_STATE_SCHEMA_VERSION,
    session_id: SESSION_ID,
    checkpoint_id: CHECKPOINT_ID,
    started_at: STARTED_AT,
    before_status_path: `.viberevert/sessions/${SESSION_ID}/before-status.txt`,
    commands_log_path: `.viberevert/sessions/${SESSION_ID}/commands.log`,
    evaluation_snapshot: EVALUATION_SNAPSHOT,
    ...overrides,
  });
}

function bytesOf(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value, null, 2), "utf8");
}

const PLAIN = sessionState();
const PLAIN_BYTES = bytesOf(PLAIN);
const WITH_AUTHORITY = sessionState({ authority_snapshot: AUTHORITY });
const WITH_AUTHORITY_BYTES = bytesOf(WITH_AUTHORITY);
const AUTHORITY_DIGEST = initialAuthorityDigest(SESSION_ID, AUTHORITY);

const LOCK = {
  schema_version: SESSION_STATE_SCHEMA_VERSION,
  session_id: SESSION_ID,
  checkpoint_id: CHECKPOINT_ID,
  started_at: STARTED_AT,
};
const LOCK_BYTES = bytesOf(LOCK);

describe("verifySessionRecord accepts a faithful write", () => {
  it("verifies a record with no authority", () => {
    expect(
      verifySessionRecord({
        expectedBytes: PLAIN_BYTES,
        actualBytes: PLAIN_BYTES,
        sessionId: SESSION_ID,
        expectedAuthorityDigest: null,
      }),
    ).toEqual({ kind: "verified" });
  });

  it("verifies a record carrying authority", () => {
    expect(
      verifySessionRecord({
        expectedBytes: WITH_AUTHORITY_BYTES,
        actualBytes: WITH_AUTHORITY_BYTES,
        sessionId: SESSION_ID,
        expectedAuthorityDigest: AUTHORITY_DIGEST,
      }),
    ).toEqual({ kind: "verified" });
  });
});

describe("byte equality catches the shape-valid mutations", () => {
  // The reason byte equality exists. Each of these parses cleanly, names the
  // right session, and carries intact authority, so every later check passes.
  const MUTATIONS: readonly [string, SessionState][] = [
    ["checkpoint_id", sessionState({ checkpoint_id: "cp_01JV8Y7W2M7AABCDEFGHJKMNPR" })],
    ["started_at", sessionState({ started_at: "2026-12-01T12:30:30Z" })],
    ["intent appearing", sessionState({ intent: { channel: "cli", text: "injected" } })],
    [
      "evaluation_snapshot",
      sessionState({
        evaluation_snapshot: { ...EVALUATION_SNAPSHOT, risk_block_on: "low" },
      }),
    ],
    [
      "a stored path",
      sessionState({ commands_log_path: `.viberevert/sessions/${SESSION_ID}/other.log` }),
    ],
  ];

  it.each(
    MUTATIONS,
  )("refuses a record whose %s differs from the intended write", (_label, mutated) => {
    const result = verifySessionRecord({
      expectedBytes: PLAIN_BYTES,
      actualBytes: bytesOf(mutated),
      sessionId: SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") {
      expect(result.failure).toBe("BYTES_DIFFER");
    }
  });

  it("refuses a one-character difference", () => {
    const tweaked = Buffer.from(PLAIN_BYTES);
    const last = tweaked.byteLength - 1;
    tweaked[last] = (tweaked[last] ?? 0) ^ 0x01;
    const result = verifySessionRecord({
      expectedBytes: PLAIN_BYTES,
      actualBytes: tweaked,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
  });

  it("refuses truncated bytes", () => {
    const result = verifySessionRecord({
      expectedBytes: PLAIN_BYTES,
      actualBytes: PLAIN_BYTES.subarray(0, PLAIN_BYTES.byteLength - 10),
      sessionId: SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("BYTES_DIFFER");
  });

  it("refuses a byte-identical record under a DIFFERENT expected session id", () => {
    // The bytes match each other but not the operation: a cross-session mix-up.
    const result = verifySessionRecord({
      expectedBytes: PLAIN_BYTES,
      actualBytes: PLAIN_BYTES,
      sessionId: OTHER_SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("SESSION_ID_MISMATCH");
  });
});

describe("the remaining session-record checks", () => {
  it("refuses bytes that are not JSON", () => {
    const notJson = Buffer.from("{ not json", "utf8");
    const result = verifySessionRecord({
      expectedBytes: notJson,
      actualBytes: notJson,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("NOT_JSON");
  });

  it("refuses valid JSON that is not a valid session record", () => {
    const wrong = bytesOf({ hello: "world" });
    const result = verifySessionRecord({
      expectedBytes: wrong,
      actualBytes: wrong,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("SCHEMA_INVALID");
  });

  it("refuses a 1.0 record even when both sides agree, because fresh writes are strict", () => {
    // The rule the any-version reader must never reach: were this verifier using
    // it, a 1.0 record would be LIFTED to 1.1 and the version check would pass
    // on a record the writer had no business emitting.
    const legacy = bytesOf({ ...PLAIN, schema_version: "1.0" });
    const result = verifySessionRecord({
      expectedBytes: legacy,
      actualBytes: legacy,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("SCHEMA_INVALID");
  });

  it("refuses authority appearing when none was resolved", () => {
    const result = verifySessionRecord({
      expectedBytes: WITH_AUTHORITY_BYTES,
      actualBytes: WITH_AUTHORITY_BYTES,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: null,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("AUTHORITY_PRESENCE_MISMATCH");
  });

  it("refuses authority missing when one was resolved", () => {
    const result = verifySessionRecord({
      expectedBytes: PLAIN_BYTES,
      actualBytes: PLAIN_BYTES,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: AUTHORITY_DIGEST,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("AUTHORITY_PRESENCE_MISMATCH");
  });

  it("refuses an authority that does not derive the expected digest", () => {
    // Reachable when the record is byte-faithful to a DIFFERENT intended write:
    // the digest is what binds the authority to this session.
    const otherContract = SessionScopeContractSchema.parse({
      paths: { allowed: ["lib/**"], denied: [], protected: [] },
    });
    const otherAuthority = AuthoritySnapshotSchema.parse({
      scope: {
        contract: otherContract,
        acceptance: { kind: "config_declared", authorized_at: STARTED_AT },
      },
      scope_digest: scopeContractDigest(otherContract),
    });
    const swapped = bytesOf(sessionState({ authority_snapshot: otherAuthority }));
    const result = verifySessionRecord({
      expectedBytes: swapped,
      actualBytes: swapped,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: AUTHORITY_DIGEST,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("AUTHORITY_DIGEST_MISMATCH");
  });

  it("refuses an authority digest computed for another session", () => {
    // The session-specific property of `initialAuthorityDigest`, asserted from
    // the verifier's side: identical authority in another session does not bind.
    const result = verifySessionRecord({
      expectedBytes: WITH_AUTHORITY_BYTES,
      actualBytes: WITH_AUTHORITY_BYTES,
      sessionId: SESSION_ID,
      expectedAuthorityDigest: initialAuthorityDigest(OTHER_SESSION_ID, AUTHORITY),
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("AUTHORITY_DIGEST_MISMATCH");
  });
});

describe("verifyActiveLockRecord", () => {
  it("verifies a faithful lock", () => {
    expect(
      verifyActiveLockRecord({
        expectedBytes: LOCK_BYTES,
        actualBytes: LOCK_BYTES,
        sessionId: SESSION_ID,
      }),
    ).toEqual({ kind: "verified" });
  });

  it("refuses differing bytes", () => {
    const mutated = bytesOf({ ...LOCK, started_at: "2026-12-01T12:30:30Z" });
    const result = verifyActiveLockRecord({
      expectedBytes: LOCK_BYTES,
      actualBytes: mutated,
      sessionId: SESSION_ID,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("BYTES_DIFFER");
  });

  it("refuses a lock that is not JSON, not a lock, or 1.0", () => {
    const notJson = Buffer.from("nope", "utf8");
    expect(
      verifyActiveLockRecord({
        expectedBytes: notJson,
        actualBytes: notJson,
        sessionId: SESSION_ID,
      }).kind,
    ).toBe("failed");

    const notALock = bytesOf({ a: 1 });
    expect(
      verifyActiveLockRecord({
        expectedBytes: notALock,
        actualBytes: notALock,
        sessionId: SESSION_ID,
      }).kind,
    ).toBe("failed");

    const legacy = bytesOf({ ...LOCK, schema_version: "1.0" });
    const result = verifyActiveLockRecord({
      expectedBytes: legacy,
      actualBytes: legacy,
      sessionId: SESSION_ID,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("SCHEMA_INVALID");
  });

  it("refuses a byte-faithful lock naming another session", () => {
    const foreign = bytesOf({ ...LOCK, session_id: OTHER_SESSION_ID });
    const result = verifyActiveLockRecord({
      expectedBytes: foreign,
      actualBytes: foreign,
      sessionId: SESSION_ID,
    });
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.failure).toBe("SESSION_ID_MISMATCH");
  });
});

describe("identifyActiveLockBytes uses no schema", () => {
  it("identifies this session", () => {
    expect(identifyActiveLockBytes(LOCK_BYTES, SESSION_ID)).toEqual({ kind: "this_session" });
  });

  it("identifies another session", () => {
    const foreign = bytesOf({ ...LOCK, session_id: OTHER_SESSION_ID });
    expect(identifyActiveLockBytes(foreign, SESSION_ID)).toEqual({
      kind: "other_session",
      sessionId: OTHER_SESSION_ID,
    });
  });

  it("identifies a lock that is otherwise INVALID but still names this session", () => {
    // The point of probing one field rather than parsing: a lock can fail
    // verification for any reason and still be attributable, which is what
    // keeps it out of quarantine.
    const broken = bytesOf({ session_id: SESSION_ID, schema_version: "nope", extra: true });
    expect(identifyActiveLockBytes(broken, SESSION_ID)).toEqual({ kind: "this_session" });
  });

  it("reports unidentifiable for invalid JSON", () => {
    expect(identifyActiveLockBytes(Buffer.from('{"session_id":', "utf8"), SESSION_ID)).toEqual({
      kind: "unidentifiable",
    });
  });

  it("reports unidentifiable for JSON with no usable session_id", () => {
    for (const value of [{}, { session_id: 7 }, { session_id: "" }, [], null, 42]) {
      expect(identifyActiveLockBytes(bytesOf(value), SESSION_ID), JSON.stringify(value)).toEqual({
        kind: "unidentifiable",
      });
    }
  });
});

describe("the failure enum", () => {
  it("is sorted and duplicate-free", () => {
    expect([...RECORD_VERIFICATION_FAILURES]).toEqual(
      [...new Set(RECORD_VERIFICATION_FAILURES)].sort(),
    );
  });
});
