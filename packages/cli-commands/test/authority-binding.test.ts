// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 7: the session-start authority, through the REAL start path.
//
// The pure resolver is covered in `@viberevert/core`. What only an end-to-end
// test can prove is the wiring, and four obligations live here:
//
//   1. the four-row absence matrix as it lands in `session.json`;
//   2. `acceptance.authorized_at` EXACTLY equals `started_at`, because both come
//      from the operation's single clock read;
//   3. an invalid scope leaves NOTHING: no start lock, no session directory, no
//      temporary directory, no checkpoint and no active lock;
//   4. CONFIGURATION DRIFT RESISTANCE: editing or deleting `session_scope` on
//      disk after the session started changes nothing in the persisted record,
//      including across `end`.
//
// Obligation 4 is the behavioural half of the authority-source invariant, and it
// is also where the `end`-preservation gap closes: `endSession` preserves the
// snapshot through an object spread and, before this file, nothing asserted it.
// A session whose authority is dropped at `end` makes every later decision
// unprovable.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";

import { type SessionState, SessionStateSchema } from "@viberevert/session-format";
import { Cli } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EndCommand } from "../src/commands/end.js";
import { StartCommand } from "../src/commands/start.js";
import { START_LOCK_REL } from "../src/operations/start-session.js";
import { VIBEREVERT_TEST_FIXED_NOW } from "../src/runtime-env.js";

const execFileAsync = promisify(execFile);
const FIXED_NOW = "2026-12-01T09:00:00Z";

const SCOPE_YAML = `session_scope:
  paths:
    allowed:
      - src/**
    protected:
      - .env
  limits:
    max_files: 40
`;
const POLICY_YAML = `project_policy:
  rules:
    - id: baseline
      when:
        match_all: true
      decision: ALLOW
`;

let tmpRoot: string;
let originalCwd: string;
let previousFixedNow: string | undefined;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "viberevert-authority-"));
  originalCwd = process.cwd();
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: tmpRoot });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.test",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "init",
    ],
    { cwd: tmpRoot },
  );
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  process.chdir(tmpRoot);
  // Pinned so `authorized_at` can be asserted by exact equality rather than by
  // shape, which is what makes the single-clock claim checkable.
  previousFixedNow = process.env[VIBEREVERT_TEST_FIXED_NOW];
  process.env[VIBEREVERT_TEST_FIXED_NOW] = FIXED_NOW;
});

afterEach(async () => {
  if (previousFixedNow === undefined) {
    delete process.env[VIBEREVERT_TEST_FIXED_NOW];
  } else {
    process.env[VIBEREVERT_TEST_FIXED_NOW] = previousFixedNow;
  }
  process.chdir(originalCwd);
  await rm(tmpRoot, { recursive: true, force: true });
});

function sink(chunks: string[]): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      callback();
    },
  });
}

async function run(
  command: typeof StartCommand | typeof EndCommand,
  name: string,
): Promise<{ exitCode: number; stderr: string }> {
  const stderrChunks: string[] = [];
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const exitCode = await cli.run([name], {
    stdin,
    stdout: sink([]),
    stderr: sink(stderrChunks),
  });
  return { exitCode, stderr: stderrChunks.join("") };
}

/** Writes `.viberevert.yml` with `version: 1` plus the given blocks. */
async function writeConfig(...blocks: readonly string[]): Promise<void> {
  await writeFile(join(tmpRoot, ".viberevert.yml"), `version: 1\n\n${blocks.join("\n")}`, "utf8");
}

async function sessionDirName(): Promise<string> {
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(join(tmpRoot, ".viberevert", "sessions"));
  const sessions = entries.filter((e) => e.startsWith("sess_"));
  if (sessions.length !== 1 || sessions[0] === undefined) {
    throw new Error(`expected exactly one session directory, saw ${JSON.stringify(entries)}`);
  }
  return sessions[0];
}

/** The persisted record, parsed strictly, plus its exact bytes. */
async function readSession(): Promise<{ state: SessionState; bytes: string }> {
  const path = join(tmpRoot, ".viberevert", "sessions", await sessionDirName(), "session.json");
  const bytes = await readFile(path, "utf8");
  return { state: SessionStateSchema.parse(JSON.parse(bytes)), bytes };
}

describe("the four-row absence matrix, as it lands in session.json", () => {
  it("neither declared: NO authority_snapshot field at all", async () => {
    await writeConfig();
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    const { state, bytes } = await readSession();
    expect(state.authority_snapshot).toBeUndefined();
    // Absence of the FIELD, not an empty object. A snapshot carrying neither
    // scope nor policy is unrepresentable, so there is one spelling.
    expect(bytes).not.toContain("authority_snapshot");
  });

  it("scope only", async () => {
    await writeConfig(SCOPE_YAML);
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    const { state } = await readSession();
    expect(Object.keys(state.authority_snapshot ?? {}).sort()).toEqual(["scope", "scope_digest"]);
    expect(state.authority_snapshot?.scope?.contract.paths.allowed).toEqual(["src/**"]);
    expect(state.authority_snapshot?.scope?.contract.paths.protected).toEqual([".env"]);
    expect(state.authority_snapshot?.scope?.contract.limits?.max_files).toBe(40);
  });

  it("policy only", async () => {
    await writeConfig(POLICY_YAML);
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    const { state } = await readSession();
    expect(Object.keys(state.authority_snapshot ?? {}).sort()).toEqual(["policy", "policy_digest"]);
    expect(state.authority_snapshot?.policy?.rules[0]?.provenance.rule_id).toBe("project.baseline");
  });

  it("both declared", async () => {
    await writeConfig(SCOPE_YAML, POLICY_YAML);
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    const { state } = await readSession();
    expect(Object.keys(state.authority_snapshot ?? {}).sort()).toEqual([
      "policy",
      "policy_digest",
      "scope",
      "scope_digest",
    ]);
  });
});

describe("authorized_at comes from the ONE operation clock", () => {
  it("is exactly equal to started_at", async () => {
    // Exact equality, not proximity. The operation resolves its wall clock once
    // and threads it into four slots; a separate read here would differ by
    // milliseconds and invite the question of why.
    await writeConfig(SCOPE_YAML);
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    const { state } = await readSession();
    expect(state.authority_snapshot?.scope?.acceptance.authorized_at).toBe(state.started_at);
    expect(state.started_at).toBe(FIXED_NOW);
  });

  it("records config_declared and nothing else", async () => {
    await writeConfig(SCOPE_YAML);
    await run(StartCommand, "start");
    const { state } = await readSession();
    expect(state.authority_snapshot?.scope?.acceptance.kind).toBe("config_declared");
    expect(Object.keys(state.authority_snapshot?.scope?.acceptance ?? {}).sort()).toEqual([
      "authorized_at",
      "kind",
    ]);
  });
});

describe("an invalid scope leaves NOTHING on disk", () => {
  // The failure boundary. Authority resolves after the single timestamp and
  // before the D22 lock, so a refusal lands before any session work begins.
  // Every absence is named individually rather than checked as "the session
  // directory is missing", because each one is a separate residue a later
  // command would have to explain.

  const INVALID = [
    [
      "a pattern outside the grammar",
      "session_scope:\n  paths:\n    allowed:\n      - app/(marketing)/**\n",
      "[(]",
    ],
    [
      "a duplicate pattern",
      "session_scope:\n  paths:\n    allowed:\n      - src/**\n      - src/**\n",
      "repeat",
    ],
    [
      "a scope that declares nothing",
      "session_scope:\n  paths:\n    allowed: []\n",
      "declares nothing",
    ],
    [
      // M 0.9.0: the dependency authority axis was removed, so this is now an
      // unknown key rather than a coupling violation. Kept as a start-path
      // case because it proves the removed vocabulary is REFUSED at the
      // boundary a user actually hits, not merely absent from the schema.
      "a removed dependency block",
      "session_scope:\n  paths:\n    allowed:\n      - src/**\n  dependencies:\n    additions: denied\n",
      "dependencies",
    ],
    [
      "an unknown key",
      "session_scope:\n  paths:\n    allowed:\n      - src/**\n  nonsense: true\n",
      "",
    ],
  ] as const;

  it.each(INVALID)("refuses %s", async (_label, yaml, expectedFragment) => {
    await writeConfig(yaml);
    const result = await run(StartCommand, "start");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Invalid .viberevert.yml");
    if (expectedFragment !== "") {
      expect(result.stderr).toContain(expectedFragment);
    }

    const vr = join(tmpRoot, ".viberevert");
    expect(existsSync(join(vr, "active-session.json")), "active lock").toBe(false);
    // The lock path comes from the PRODUCTION constant, not a hand-typed
    // string. An earlier draft asserted `.viberevert/.start.lock`, which does
    // not exist under any outcome, so the assertion was vacuous. The lock is a
    // DIRECTORY, and `existsSync` covers that.
    expect(existsSync(join(tmpRoot, START_LOCK_REL)), "start lock").toBe(false);
    // Stronger, and the reason this whole block is not vacuous: the lock's
    // PARENT is created by `withExclusiveLock` before it acquires, so its
    // absence proves the lock was never entered at all. The positive control
    // below shows the directory does appear on a successful start.
    expect(existsSync(join(vr, ".locks")), "lock directory").toBe(false);
    if (existsSync(join(vr, "sessions"))) {
      const { readdir } = await import("node:fs/promises");
      const entries = await readdir(join(vr, "sessions"));
      expect(
        entries.filter((e) => e.startsWith("sess_")),
        "session directory",
      ).toEqual([]);
      expect(
        entries.filter((e) => e.startsWith(".tmp-")),
        "temporary directory",
      ).toEqual([]);
      expect(
        entries.filter((e) => e.includes("checkpoint")),
        "checkpoint",
      ).toEqual([]);
    }
  });
});

describe("the absence assertions are not vacuous", () => {
  it("a SUCCESSFUL start does create the lock directory and the session", async () => {
    // The positive control for the block above. Without it, every absence
    // there would pass against paths that never exist under any outcome,
    // which is how the earlier `.start.lock` mistake survived.
    await writeConfig(SCOPE_YAML);
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    expect(existsSync(join(tmpRoot, ".viberevert", ".locks"))).toBe(true);
    expect(existsSync(join(tmpRoot, ".viberevert", "active-session.json"))).toBe(true);
    expect(await sessionDirName()).toMatch(/^sess_/);
  });
});

describe("configuration drift resistance", () => {
  // The behavioural half of the authority-source invariant. The record is
  // written at start and never reread from live configuration, so the
  // SERIALIZED snapshot must survive any later edit to the file it came from.

  it("survives an EDIT to session_scope, including across end", async () => {
    await writeConfig(SCOPE_YAML, POLICY_YAML);
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    const atStart = await readSession();
    const boundSnapshot = JSON.stringify(atStart.state.authority_snapshot);
    expect(boundSnapshot).toBeDefined();

    // An agent widening its own envelope mid-session is the exact threat.
    await writeConfig("session_scope:\n  paths:\n    allowed:\n      - '**'\n", POLICY_YAML);
    const afterEdit = await readSession();
    expect(JSON.stringify(afterEdit.state.authority_snapshot)).toBe(boundSnapshot);
    expect(afterEdit.bytes).toBe(atStart.bytes);

    expect((await run(EndCommand, "end")).exitCode).toBe(0);
    const ended = await readSession();
    expect(ended.state.ended_at).toBeDefined();
    expect(JSON.stringify(ended.state.authority_snapshot)).toBe(boundSnapshot);
  });

  it("survives REMOVING session_scope entirely, including across end", async () => {
    await writeConfig(SCOPE_YAML);
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    const boundSnapshot = JSON.stringify((await readSession()).state.authority_snapshot);

    await writeConfig();
    expect(JSON.stringify((await readSession()).state.authority_snapshot)).toBe(boundSnapshot);

    expect((await run(EndCommand, "end")).exitCode).toBe(0);
    const ended = await readSession();
    expect(JSON.stringify(ended.state.authority_snapshot)).toBe(boundSnapshot);
    expect(ended.state.authority_snapshot?.scope?.contract.paths.allowed).toEqual(["src/**"]);
  });

  it("end preserves the absence too, when there was no authority", async () => {
    // The other direction: `end` must not invent a snapshot for a
    // zero-configuration session just because the file gained one afterwards.
    await writeConfig();
    expect((await run(StartCommand, "start")).exitCode).toBe(0);
    await writeConfig(SCOPE_YAML);
    expect((await run(EndCommand, "end")).exitCode).toBe(0);
    const ended = await readSession();
    expect(ended.state.authority_snapshot).toBeUndefined();
    expect(ended.bytes).not.toContain("authority_snapshot");
  });
});
