// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 5: the two verification gates in `startSession`, and what each
// failure leaves behind.
//
// =============================================================================
// Test-integrity rule for every corruption case
// =============================================================================
//
// The injected reader ALTERS THE REAL FILE ON DISK and then returns those exact
// bytes. It never returns fabricated bytes over an untouched file.
//
// That distinction is the whole validity of these tests. If the reader lied
// about the contents while a different, valid file sat on disk, the verifier
// would be classifying one byte stream while the disposition logic moved
// another, and the quarantine assertions would prove nothing about preservation
// of the FAILED artifact.
//
// So `faultingIo` writes before it returns, records what it wrote, and applies
// the corruption exactly once so the later disposition read sees the real
// post-corruption state.

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EvaluationSnapshotSchema, SESSION_STATE_SCHEMA_VERSION } from "@viberevert/session-format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listSessions, loadActiveSessionLock, startSession } from "../src/index.js";
import { startSessionWithIo } from "../src/session.js";
import { realSessionRecordIo, type SessionRecordIo } from "../src/session-record-verification.js";

// Real Crockford base32 bodies: the alphabet excludes I, L, O and U, and
// `SESSION_DIR_NAME_RE` enforces it, so an id containing those is invisible to
// `listSessions`. These tests assert on the listing, so the ids have to be ones
// the product would actually produce.
const SESSION_ID = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const SECOND_SESSION_ID = "sess_01HZZZZZZZZZZZZZZZZZZZZZZY";
const CHECKPOINT_ID = "cp_01HZZZZZZZZZZZZZZZZZZZZZZX";
const STARTED_AT = "2026-12-01T12:30:29Z";

// Parsed through its own schema rather than typed by hand, so the fixture
// cannot drift from what the product would persist.
const EVALUATION_SNAPSHOT = EvaluationSnapshotSchema.parse({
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
});

/**
 * The fields the corruption callbacks assign by name are DECLARED, with the
 * index signature only for round-tripping the rest.
 *
 * A bare `Record<string, unknown>` would make each assignment an
 * index-signature access, which `noPropertyAccessFromIndexSignature` rejects
 * while Biome's `useLiteralKeys` rejects the bracket form.
 */
interface MutableRecord {
  schema_version?: unknown;
  session_id?: unknown;
  checkpoint_id?: unknown;
  started_at?: unknown;
  [key: string]: unknown;
}

function reserialize(original: Buffer, mutate: (value: MutableRecord) => void): Buffer {
  const value = JSON.parse(original.toString("utf8")) as MutableRecord;
  mutate(value);
  return Buffer.from(JSON.stringify(value, null, 2), "utf8");
}

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "viberevert-core-gates-"));
  await mkdir(join(repoRoot, ".viberevert"), { recursive: true });
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

async function makeTmpSessionDir(sessionId: string): Promise<string> {
  const sessionsDir = join(repoRoot, ".viberevert", "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const tmpPath = join(sessionsDir, `.tmp-${sessionId}`);
  await mkdir(join(tmpPath, "checkpoint"), { recursive: true });
  await writeFile(join(tmpPath, "checkpoint", "manifest.json"), '{"v":"1.0"}');
  return tmpPath;
}

function startOpts(sessionId: string, tmpSessionDir: string) {
  return {
    repoRoot,
    tmpSessionDir,
    sessionId,
    checkpointId: CHECKPOINT_ID,
    startedAt: STARTED_AT,
    beforeStatusText: " M src/foo.ts\n",
    evaluationSnapshot: EVALUATION_SNAPSHOT,
  };
}

function paths(sessionId: string) {
  return {
    sessionDir: join(repoRoot, ".viberevert", "sessions", sessionId),
    sessionJson: join(repoRoot, ".viberevert", "sessions", sessionId, "session.json"),
    tmpDir: join(repoRoot, ".viberevert", "sessions", `.tmp-${sessionId}`),
    lock: join(repoRoot, ".viberevert", "active-session.json"),
    quarantine: join(
      repoRoot,
      ".viberevert",
      "sessions",
      sessionId,
      "failed-active-session-lock.json",
    ),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * A reader that corrupts the file at `targetPath` ON DISK the first time it is
 * read, then returns exactly what it wrote.
 *
 * `lastBytes` records the bytes that were actually placed at the source, which
 * is what the quarantine assertions compare against.
 */
function faultingIo(
  targetPath: string,
  corrupt: (original: Buffer) => Buffer,
): { readonly io: SessionRecordIo; lastBytes: () => Buffer | undefined } {
  let applied = false;
  let written: Buffer | undefined;
  const io: SessionRecordIo = {
    readFileBytes: async (path: string): Promise<Buffer> => {
      const real = await readFile(path);
      if (path !== targetPath || applied) {
        return real;
      }
      applied = true;
      written = corrupt(real);
      // Alter the REAL file, then hand back those same bytes.
      await writeFile(path, written);
      return written;
    },
  };
  return { io, lastBytes: () => written };
}

// =============================================================================
// Baseline
// =============================================================================

describe("the gates pass on a healthy start", () => {
  it("publishes the session and the lock through the public entry point", async () => {
    const tmpDir = await makeTmpSessionDir(SESSION_ID);
    await startSession(startOpts(SESSION_ID, tmpDir));

    const p = paths(SESSION_ID);
    expect(await exists(p.sessionDir)).toBe(true);
    expect(await exists(p.lock)).toBe(true);
    expect(await exists(p.tmpDir)).toBe(false);

    const lock = await loadActiveSessionLock(repoRoot);
    expect(lock?.session_id).toBe(SESSION_ID);
    expect(lock?.schema_version).toBe(SESSION_STATE_SCHEMA_VERSION);
  });

  it("writes and verifies a record carrying authority", async () => {
    const { AuthoritySnapshotSchema, SessionScopeContractSchema, scopeContractDigest } =
      await import("@viberevert/session-format");
    const contract = SessionScopeContractSchema.parse({
      paths: { allowed: ["src/**"], denied: [], protected: [] },
    });
    const authority = AuthoritySnapshotSchema.parse({
      scope: {
        contract,
        acceptance: { kind: "config_declared", authorized_at: STARTED_AT },
      },
      scope_digest: scopeContractDigest(contract),
    });

    const tmpDir = await makeTmpSessionDir(SESSION_ID);
    await startSession({ ...startOpts(SESSION_ID, tmpDir), authoritySnapshot: authority });

    const written = JSON.parse(await readFile(paths(SESSION_ID).sessionJson, "utf8")) as {
      authority_snapshot?: unknown;
      schema_version: string;
    };
    expect(written.schema_version).toBe(SESSION_STATE_SCHEMA_VERSION);
    expect(written.authority_snapshot).toEqual(authority);
  });
});

// =============================================================================
// Gate 1: nothing is published
// =============================================================================

describe("GATE 1 publishes nothing when the session record fails verification", () => {
  async function failGateOne() {
    const tmpDir = await makeTmpSessionDir(SESSION_ID);
    const target = join(tmpDir, "session.json");
    const { io } = faultingIo(target, (original) =>
      // Shape-valid and still names this session: only byte equality catches it.
      reserialize(original, (value) => {
        value.checkpoint_id = "cp_01HZZZZZZZZZZZZZZZZZZZZZZW";
      }),
    );
    return startSessionWithIo(io, startOpts(SESSION_ID, tmpDir));
  }

  it("throws the typed error naming the tmp record", async () => {
    await expect(failGateOne()).rejects.toMatchObject({
      name: "SessionRecordVerificationFailedError",
      sessionId: SESSION_ID,
      failure: "BYTES_DIFFER",
    });
  });

  it("leaves NO published session directory and NO active lock", async () => {
    await expect(failGateOne()).rejects.toThrow();
    const p = paths(SESSION_ID);
    // The guarantee, and it holds by ORDERING: the gate runs before the rename
    // and before the lock write, so neither publication point was reached.
    expect(await exists(p.sessionDir)).toBe(false);
    expect(await exists(p.lock)).toBe(false);
  });

  it("never reaches the rename, so the tmp dir is still where it was", async () => {
    await expect(failGateOne()).rejects.toThrow();
    // Core does not clean up the tmp dir; the operation layer does. What this
    // asserts is that the rename did not happen.
    expect(await exists(paths(SESSION_ID).tmpDir)).toBe(true);
  });

  it("reports no session and no warning, because the tmp dir is not discoverable", async () => {
    await expect(failGateOne()).rejects.toThrow();
    const listed = await listSessions(repoRoot);
    expect(listed.sessions).toEqual([]);
    expect(listed.warnings).toEqual([]);
  });

  it("allows a second start to succeed immediately afterwards", async () => {
    await expect(failGateOne()).rejects.toThrow();
    const secondTmp = await makeTmpSessionDir(SECOND_SESSION_ID);
    await startSession(startOpts(SECOND_SESSION_ID, secondTmp));
    expect((await loadActiveSessionLock(repoRoot))?.session_id).toBe(SECOND_SESSION_ID);
  });
});

// =============================================================================
// Gate 2: the lock disposition matrix
// =============================================================================

describe("GATE 2 disposes of the lock without touching the verified session", () => {
  async function failGateTwo(corrupt: (original: Buffer) => Buffer) {
    const tmpDir = await makeTmpSessionDir(SESSION_ID);
    const fault = faultingIo(paths(SESSION_ID).lock, corrupt);
    const result = await startSessionWithIo(fault.io, startOpts(SESSION_ID, tmpDir)).then(
      () => null,
      (err: unknown) => err,
    );
    return { error: result, lastBytes: fault.lastBytes() };
  }

  it("row 1: a lock identified as THIS session is removed", async () => {
    const { error } = await failGateTwo((original) =>
      reserialize(original, (value) => {
        value.started_at = "2026-12-01T12:30:30Z"; // valid, different, same session
      }),
    );

    expect(error).toMatchObject({
      name: "ActiveSessionLockVerificationFailedError",
      sessionId: SESSION_ID,
      disposition: { kind: "removed" },
    });

    const p = paths(SESSION_ID);
    expect(await exists(p.lock)).toBe(false);
    expect(await exists(p.sessionDir)).toBe(true);
    expect(await exists(p.quarantine)).toBe(false);
  });

  it("row 2: a lock naming ANOTHER session is preserved byte-for-byte", async () => {
    let foreignBytes: Buffer | undefined;
    const { error } = await failGateTwo((original) => {
      foreignBytes = reserialize(original, (value) => {
        value.session_id = SECOND_SESSION_ID;
      });
      return foreignBytes;
    });

    expect(error).toMatchObject({
      disposition: { kind: "preserved_foreign", otherSessionId: SECOND_SESSION_ID },
    });

    const p = paths(SESSION_ID);
    // Not cleaned up. A lock for another session, written while this process
    // held the exclusive start lock, is interference to report rather than tidy.
    expect(await exists(p.lock)).toBe(true);
    expect(await readFile(p.lock)).toEqual(foreignBytes);
    expect(await exists(p.sessionDir)).toBe(true);
    expect(await exists(p.quarantine)).toBe(false);
  });

  it("row 3: an UNIDENTIFIABLE lock is quarantined with the exact failed bytes", async () => {
    const corrupted = Buffer.from('{"session_id":', "utf8"); // invalid JSON
    const { error, lastBytes } = await failGateTwo(() => corrupted);

    const p = paths(SESSION_ID);
    expect(error).toMatchObject({
      disposition: { kind: "quarantined", quarantinePath: p.quarantine },
    });

    // The lock path is free again, so a later start is possible.
    expect(await exists(p.lock)).toBe(false);
    // The verified session survives untouched.
    expect(await exists(p.sessionDir)).toBe(true);
    expect(await exists(p.sessionJson)).toBe(true);

    // The quarantined bytes are the ones that were ACTUALLY at the source
    // immediately before the move, not a re-serialization and not the bytes the
    // writer intended.
    const quarantined = await readFile(p.quarantine);
    expect(quarantined).toEqual(corrupted);
    expect(quarantined).toEqual(lastBytes);
  });

  it("row 3: the quarantined bytes DIFFER from the lock that was intended", async () => {
    // Without this the previous assertion could pass against a quarantine of
    // the healthy lock, proving nothing about preserving the failed artifact.
    const corrupted = Buffer.from("totally not json", "utf8");
    await failGateTwo(() => corrupted);
    const p = paths(SESSION_ID);
    const quarantined = await readFile(p.quarantine);
    expect(quarantined.toString("utf8")).not.toContain(SESSION_ID);
    expect(quarantined).toEqual(corrupted);
  });

  it("row 3: valid JSON with no usable session_id is also unidentifiable", async () => {
    const corrupted = Buffer.from('{"note":"no session id here"}', "utf8");
    const { error } = await failGateTwo(() => corrupted);
    expect(error).toMatchObject({ disposition: { kind: "quarantined" } });
    expect(await readFile(paths(SESSION_ID).quarantine)).toEqual(corrupted);
  });

  it("row 3: the session is visible as crash_interrupted, with no schema warning", async () => {
    await failGateTwo(() => Buffer.from("bad", "utf8"));
    const listed = await listSessions(repoRoot);
    expect(listed.sessions).toEqual([]);
    expect(listed.warnings).toEqual([
      {
        kind: "crash_interrupted",
        sessionId: SESSION_ID,
        path: `.viberevert/sessions/${SESSION_ID}`,
      },
    ]);
  });

  it("row 3: a second start succeeds afterwards", async () => {
    await failGateTwo(() => Buffer.from("bad", "utf8"));
    const secondTmp = await makeTmpSessionDir(SECOND_SESSION_ID);
    await startSession(startOpts(SECOND_SESSION_ID, secondTmp));
    expect((await loadActiveSessionLock(repoRoot))?.session_id).toBe(SECOND_SESSION_ID);
    // And the earlier failure's evidence is still there.
    expect(await exists(paths(SESSION_ID).quarantine)).toBe(true);
  });

  it("row 4: a quarantine that cannot be performed preserves the path and asks for recovery", async () => {
    // Pre-create the quarantine destination so the fail-if-exists rename
    // refuses, rather than silently replacing an earlier failure's evidence.
    const tmpDir = await makeTmpSessionDir(SESSION_ID);
    const p = paths(SESSION_ID);
    const fault = faultingIo(p.lock, () => Buffer.from("bad", "utf8"));
    // The session dir does not exist until the rename, so the blocker has to be
    // planted inside the tmp dir that becomes it.
    await writeFile(join(tmpDir, "failed-active-session-lock.json"), "an earlier failure");

    const error = await startSessionWithIo(fault.io, startOpts(SESSION_ID, tmpDir)).then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toMatchObject({
      name: "ActiveSessionLockVerificationFailedError",
      disposition: { kind: "preserved_recovery_required" },
    });
    // The lock stays, named by the error, and the session is never deleted.
    expect(await exists(p.lock)).toBe(true);
    expect(await exists(p.sessionDir)).toBe(true);
    expect(await readFile(p.quarantine, "utf8")).toBe("an earlier failure");
  });

  it("names the lock path on every disposition", async () => {
    const { error } = await failGateTwo(() => Buffer.from("bad", "utf8"));
    expect(error).toMatchObject({ lockPath: paths(SESSION_ID).lock });
  });
});

// =============================================================================
// The real reader is the default
// =============================================================================

describe("the public entry point binds the real reader", () => {
  it("reaches the same outcome as an explicitly real io", async () => {
    const tmpA = await makeTmpSessionDir(SESSION_ID);
    await startSessionWithIo(realSessionRecordIo, startOpts(SESSION_ID, tmpA));
    const viaSeam = await readFile(paths(SESSION_ID).sessionJson, "utf8");

    await rm(join(repoRoot, ".viberevert"), { recursive: true, force: true });
    await mkdir(join(repoRoot, ".viberevert"), { recursive: true });

    const tmpB = await makeTmpSessionDir(SESSION_ID);
    await startSession(startOpts(SESSION_ID, tmpB));
    const viaPublic = await readFile(paths(SESSION_ID).sessionJson, "utf8");

    expect(viaPublic).toBe(viaSeam);
  });
});
