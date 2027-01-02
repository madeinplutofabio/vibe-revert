// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// WHICH read refuses when the capacity preflight fails closed.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Why the squatter test is not enough on its own
// =============================================================================
//
// `scope-capacity-integration.test.ts` plants an unparseable record and shows
// the command refuses with `chain_unreadable` and publishes nothing. That is
// true and worth having, but it does NOT pin the thing the fail-closed
// correction was about: a squatter makes the pre-lock `loadSessionAuthority`
// read refuse too, so the test passes whether the refusal comes from before the
// lock or from the preflight inside it. Delete the locked read and that test
// stays green.
//
// The correction exists because falling through to the append lets the append
// perform its OWN read, so a transient failure that cleared in between would
// publish a record with no capacity check ever having succeeded. Pinning it
// needs a chain that reads cleanly BEFORE the lock and refuses INSIDE it.
//
// =============================================================================
// Selected by phase, not by call count
// =============================================================================
//
// The fault is armed when the authority lock is entered and disarmed when it is
// released, so it fires for reads inside the lock and for no others. A
// call-count selector would be the wrong instrument for the same reason it was
// rejected for the application append: it silently moves to a different read
// the moment the number of reads changes, and would then certify nothing.
//
// Everything else is real: the repository, the session, the lock, the store.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Armed only while the authority lock is held. */
const lockPhase = { inside: false, armed: false };

vi.mock("@viberevert/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@viberevert/core")>();
  return {
    ...actual,
    withAuthorityLock: async (
      opts: Parameters<typeof actual.withAuthorityLock>[0],
      fn: Parameters<typeof actual.withAuthorityLock>[1],
    ) => {
      lockPhase.inside = true;
      try {
        return await actual.withAuthorityLock(opts, fn);
      } finally {
        lockPhase.inside = false;
      }
    },
    readExpansionChain: async (repoRoot: string, sessionId: string) => {
      if (lockPhase.armed && lockPhase.inside) {
        return {
          kind: "refused" as const,
          reason: "MALFORMED_RECORD" as const,
          at_path: `sessions/${sessionId}/expansions/0001.json`,
        };
      }
      return await actual.readExpansionChain(repoRoot, sessionId);
    },
    appendExpansionEvent: vi.fn(actual.appendExpansionEvent),
  };
});

const { appendExpansionEvent, expansionsDir } = await import("@viberevert/core");
const { ScopeDecideCommand, ScopeRequestCommand } = await import("../src/commands/scope.js");
const { StartCommand } = await import("../src/commands/start.js");

const execFileAsync = promisify(execFile);

const CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
`;

let tmpRoot: string;
let originalCwd: string;

async function git(args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: tmpRoot });
}

beforeEach(async () => {
  lockPhase.inside = false;
  lockPhase.armed = false;
  vi.mocked(appendExpansionEvent).mockClear();
  const parent = await mkdtemp(join(tmpdir(), "viberevert-preflight-"));
  tmpRoot = join(parent, "repo");
  originalCwd = process.cwd();
  await mkdir(join(tmpRoot, "src"), { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(tmpRoot, ".viberevert.yml"), CONFIG);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "init"]);
  process.chdir(tmpRoot);
});

afterEach(async () => {
  lockPhase.inside = false;
  lockPhase.armed = false;
  process.chdir(originalCwd);
  await rm(dirname(tmpRoot), { recursive: true, force: true });
});

function sink(chunks: string[]): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      callback();
    },
  });
}

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function attempt(command: new () => Command, ...argv: readonly string[]): Promise<RunResult> {
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const out: string[] = [];
  const err: string[] = [];
  const code = await cli.run([...argv], {
    stdin: process.stdin,
    stdout: sink(out),
    stderr: sink(err),
  });
  return { code: code ?? 0, stdout: out.join(""), stderr: err.join("") };
}

async function startedSessionId(): Promise<string> {
  const started = await attempt(StartCommand, "start");
  expect(started.code).toBe(0);
  const ids = (await readdir(join(tmpRoot, ".viberevert", "sessions"))).filter((name) =>
    name.startsWith("sess_"),
  );
  expect(ids).toHaveLength(1);
  return ids[0] as string;
}

async function recordCount(sessionId: string): Promise<number> {
  try {
    return (await readdir(expansionsDir(tmpRoot, sessionId))).filter((name) =>
      /^\d{4}\.json$/.test(name),
    ).length;
  } catch {
    return 0;
  }
}

describe("the request preflight is the read that refuses", () => {
  it("reads cleanly before the lock, refuses inside it, and never appends", async () => {
    const sessionId = await startedSessionId();

    // Proof the pre-lock read is healthy: an unarmed run of the same command
    // succeeds against this exact chain. Without this the test could pass on a
    // session that was broken all along.
    const control = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
    );
    expect(control.code).toBe(0);
    expect(await recordCount(sessionId)).toBe(1);

    vi.mocked(appendExpansionEvent).mockClear();
    lockPhase.armed = true;

    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "vendor/**",
    );

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("cannot be read");
    // The store's own typed reason, not flattened to prose.
    expect(refused.stderr).toContain("MALFORMED_RECORD");
    // NOT reported as a capacity problem, which would send the reader to an
    // entirely different fix.
    expect(refused.stderr).not.toContain("authority record");

    // THE POINT: the append was never reached. A fall-through would have let it
    // run its own read and publish with no capacity check having succeeded.
    expect(vi.mocked(appendExpansionEvent)).not.toHaveBeenCalled();
    expect(await recordCount(sessionId)).toBe(1);
  });
});

describe("the decision preflights are the reads that refuse", () => {
  it("refuses a DENY inside the lock, and never appends", async () => {
    const sessionId = await startedSessionId();
    const made = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    expect(made.code).toBe(0);
    const digest = (JSON.parse(made.stdout) as { request_digest: string }).request_digest;

    vi.mocked(appendExpansionEvent).mockClear();
    lockPhase.armed = true;

    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--deny",
    );

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("cannot be read");
    expect(vi.mocked(appendExpansionEvent)).not.toHaveBeenCalled();
    // The request survives: a refusal to decide does not disturb what it reads.
    expect(await recordCount(sessionId)).toBe(1);
  });
});
