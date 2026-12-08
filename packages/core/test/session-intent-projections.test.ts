// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 5b: stored session intent, and the three things that must stay
// true about it.
//
//   1. Intent is CONTEXT, never authority. Changing the intent text cannot
//      change what the session is judged against.
//   2. The display projections cannot drift from the record they mirror.
//   3. `legacy_unattributed` is reachable only by lifting a 1.0 record, and it
//      survives a rewrite once it is there.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AUTHORITY_SNAPSHOT_KEYS,
  AuthoritySnapshotSchema,
  CONTRIBUTION_FILE_SCHEMA_VERSION,
  EvaluationSnapshotSchema,
  initialAuthorityDigest,
  ProjectPolicyRuleSchema,
  projectPolicyDigest,
  ResolvedProjectPolicySchema,
  SESSION_STATE_SCHEMA_VERSION,
  SessionScopeContractSchema,
  type SessionState,
  SessionStateSchema,
  scopeContractDigest,
} from "@viberevert/session-format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  endSession,
  listSessions,
  loadActiveSessionLock,
  loadSession,
  startSession,
} from "../src/index.js";

const NUL = "\u0000";
const SESSION_ID = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const CHECKPOINT_ID = "cp_01HZZZZZZZZZZZZZZZZZZZZZZX";
const STARTED_AT = "2026-12-01T12:30:29Z";
const ENDED_AT = "2026-12-01T13:00:00Z";
const HEX_40 = "a".repeat(40);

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

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "viberevert-core-intent-"));
  await mkdir(join(repoRoot, ".viberevert"), { recursive: true });
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

async function makeTmpSessionDir(): Promise<string> {
  const sessionsDir = join(repoRoot, ".viberevert", "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const tmpPath = join(sessionsDir, `.tmp-${SESSION_ID}`);
  await mkdir(join(tmpPath, "checkpoint"), { recursive: true });
  await writeFile(join(tmpPath, "checkpoint", "manifest.json"), '{"v":"1.0"}');
  return tmpPath;
}

function startOpts(tmpSessionDir: string) {
  return {
    repoRoot,
    tmpSessionDir,
    sessionId: SESSION_ID,
    checkpointId: CHECKPOINT_ID,
    startedAt: STARTED_AT,
    beforeStatusText: " M src/foo.ts\n",
    evaluationSnapshot: EVALUATION_SNAPSHOT,
  };
}

function sessionJsonPath(): string {
  return join(repoRoot, ".viberevert", "sessions", SESSION_ID, "session.json");
}

// =============================================================================
// 1. Intent is not authority
// =============================================================================

describe("intent is CONTEXT, never authority", () => {
  it("is not a field of the authority snapshot", () => {
    expect(AUTHORITY_SNAPSHOT_KEYS).not.toContain("intent");
    expect(AUTHORITY_SNAPSHOT_KEYS).toEqual(["policy", "policy_digest", "scope", "scope_digest"]);
  });

  it("leaves the initial authority digest UNCHANGED when only the intent differs", () => {
    // Session id and authority snapshot held constant, ONLY the outer intent
    // varying. Holding the id fixed matters: a different session id is designed
    // to change the digest, so varying both would pass for the wrong reason.
    const base = {
      schema_version: SESSION_STATE_SCHEMA_VERSION,
      session_id: SESSION_ID,
      checkpoint_id: CHECKPOINT_ID,
      started_at: STARTED_AT,
      before_status_path: `.viberevert/sessions/${SESSION_ID}/before-status.txt`,
      commands_log_path: `.viberevert/sessions/${SESSION_ID}/commands.log`,
      evaluation_snapshot: EVALUATION_SNAPSHOT,
      authority_snapshot: AUTHORITY,
    };
    const a: SessionState = SessionStateSchema.parse({
      ...base,
      intent: { channel: "cli", text: "rename a tooltip" },
    });
    const b: SessionState = SessionStateSchema.parse({
      ...base,
      intent: { channel: "integration", integration_id: "mcp", text: "rewrite the payment flow" },
    });

    const digestA = initialAuthorityDigest(a.session_id, a.authority_snapshot ?? AUTHORITY);
    const digestB = initialAuthorityDigest(b.session_id, b.authority_snapshot ?? AUTHORITY);
    expect(digestA).toBe(digestB);
  });

  it("control: the digest DOES move when the authority itself differs", () => {
    // Without this, the equality above could hold because the function ignores
    // everything rather than because it ignores intent.
    const rule = ProjectPolicyRuleSchema.parse({
      predicate: { match_all: true },
      decision: "WARN",
      provenance: {
        rule_id: "default.warn",
        origin: "local_project",
        layer: "project",
        priority: 0,
      },
    });
    const policy = ResolvedProjectPolicySchema.parse({
      protected_path_groups: [],
      rules: [rule],
    });
    const withPolicy = AuthoritySnapshotSchema.parse({
      scope: {
        contract: CONTRACT,
        acceptance: { kind: "config_declared", authorized_at: STARTED_AT },
      },
      scope_digest: scopeContractDigest(CONTRACT),
      policy,
      policy_digest: projectPolicyDigest(policy),
    });
    expect(initialAuthorityDigest(SESSION_ID, withPolicy)).not.toBe(
      initialAuthorityDigest(SESSION_ID, AUTHORITY),
    );
  });
});

// =============================================================================
// 2. The display projections cannot drift
// =============================================================================

describe("display projections mirror the record", () => {
  it("writes a lock whose task EQUALS the stored intent text", async () => {
    const tmpDir = await makeTmpSessionDir();
    await startSession({
      ...startOpts(tmpDir),
      intent: { channel: "integration", integration_id: "mcp", text: "fix the auth flow" },
    });

    const session = await loadSession(SESSION_ID, repoRoot);
    const lock = await loadActiveSessionLock(repoRoot);
    expect(session.intent?.text).toBe("fix the auth flow");
    expect(lock?.task).toBe(session.intent?.text);
  });

  it("omits the lock task when no intent was supplied", async () => {
    const tmpDir = await makeTmpSessionDir();
    await startSession(startOpts(tmpDir));
    const lock = await loadActiveSessionLock(repoRoot);
    expect(lock?.task).toBeUndefined();
  });

  it("does NOT copy the capture channel into the lock", async () => {
    // The lock is a display projection for refusal copy, where the channel is
    // noise. Asserted so nobody adds it and creates a second place the channel
    // can drift.
    const tmpDir = await makeTmpSessionDir();
    await startSession({
      ...startOpts(tmpDir),
      intent: { channel: "cli", text: "fix the auth flow" },
    });
    const raw = JSON.parse(
      await readFile(join(repoRoot, ".viberevert", "active-session.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual([
      "checkpoint_id",
      "schema_version",
      "session_id",
      "started_at",
      "task",
    ]);
  });

  it("projects the intent text into the session listing", async () => {
    const tmpDir = await makeTmpSessionDir();
    await startSession({
      ...startOpts(tmpDir),
      intent: { channel: "cli", text: "fix the auth flow" },
    });
    const listed = await listSessions(repoRoot);
    expect(listed.sessions.map((s) => s.task)).toEqual(["fix the auth flow"]);
  });
});

// =============================================================================
// 3. The legacy channel: unreachable at start, preserved on rewrite
// =============================================================================

describe("the legacy_unattributed channel", () => {
  it("is REFUSED at session start", async () => {
    const tmpDir = await makeTmpSessionDir();
    await expect(
      startSession({
        ...startOpts(tmpDir),
        // Deliberately bypassing the type, which is how a JavaScript caller
        // would reach this. The runtime validation is what must refuse it.
        intent: { channel: "legacy_unattributed", text: "old task" } as never,
      }),
    ).rejects.toThrow();
  });

  it("survives `end`, which rewrites the whole record", async () => {
    // A 1.0 session on disk, lifted on read, then ended. `endSession` rebuilds
    // the record and parses it STRICTLY, so this is the case that forced the
    // legacy intent arm to exist in the writer schema at all.
    //
    // The task carries a NUL, which the shipped 1.0 validator accepted. If the
    // legacy arm had been tightened, this `end` would fail.
    const legacyTask = `audit${NUL}payments`;
    const sessionDir = join(repoRoot, ".viberevert", "sessions", SESSION_ID);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, "session.json"),
      JSON.stringify(
        {
          schema_version: "1.0",
          session_id: SESSION_ID,
          checkpoint_id: CHECKPOINT_ID,
          started_at: STARTED_AT,
          task: legacyTask,
          before_status_path: `.viberevert/sessions/${SESSION_ID}/before-status.txt`,
          commands_log_path: `.viberevert/sessions/${SESSION_ID}/commands.log`,
        },
        null,
        2,
      ),
    );
    await writeFile(join(sessionDir, "before-status.txt"), "");
    await writeFile(join(sessionDir, "commands.log"), "");
    await writeFile(
      join(repoRoot, ".viberevert", "active-session.json"),
      JSON.stringify(
        {
          schema_version: "1.0",
          session_id: SESSION_ID,
          checkpoint_id: CHECKPOINT_ID,
          started_at: STARTED_AT,
          task: legacyTask,
        },
        null,
        2,
      ),
    );

    const lifted = await loadSession(SESSION_ID, repoRoot);
    expect(lifted.intent).toEqual({ channel: "legacy_unattributed", text: legacyTask });
    const intentBefore = JSON.stringify(lifted.intent);

    await endSession({
      repoRoot,
      endedAt: ENDED_AT,
      afterStatusText: "after",
      afterStatusZRaw: Buffer.from("", "utf8"),
      contributionBytes: Buffer.from(
        JSON.stringify(
          {
            schema_version: CONTRIBUTION_FILE_SCHEMA_VERSION,
            session_id: SESSION_ID,
            checkpoint_id: CHECKPOINT_ID,
            before_head_sha: HEX_40,
            after_head_sha: HEX_40,
            captured_at: STARTED_AT,
            ended_at: ENDED_AT,
            entries: [],
          },
          null,
          2,
        ),
        "utf8",
      ),
    });

    const after = await loadSession(SESSION_ID, repoRoot);
    expect(after.ended_at).toBe(ENDED_AT);
    // Byte-for-byte on the serialized intent, not only a deep compare: the
    // claim is that the rewrite carried the value through untouched.
    expect(JSON.stringify(after.intent)).toBe(intentBefore);
    expect(after.intent).toEqual({ channel: "legacy_unattributed", text: legacyTask });

    // And the rewritten record is at the CURRENT version, which is the
    // documented consequence of lifting on read.
    const onDisk = JSON.parse(await readFile(sessionJsonPath(), "utf8")) as {
      schema_version: string;
    };
    expect(onDisk.schema_version).toBe(SESSION_STATE_SCHEMA_VERSION);
  });
});
