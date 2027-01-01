// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The capacity preflight, wired into the real locked operations.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Why the cap is lowered instead of the chain being filled
// =============================================================================
//
// `scope-capacity-preflight.test.ts` proves the arithmetic at the boundaries.
// It cannot prove the arithmetic is CALLED, with the right cost, in the locked
// path: a pure function that nothing invokes passes every boundary test.
//
// Reaching the real boundary would mean publishing 9998 schema-valid,
// chain-linked records. So the chain here is real, the lock is real, the store
// is real, and only `MAX_EXPANSION_SEQUENCE` as seen by `scope-expansion.ts` is
// lowered. The store keeps its own module-local constant, which is why the
// preflight is observed rather than the store's backstop: the two guards are
// distinct, and this file is about the first.
//
// What that buys, and nothing more: the branch is reachable, the cost per
// operation is right in situ, and a refusal publishes nothing.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A request costs two records and a DENY costs one, so a cap of 1 refuses the
// request and admits the denial. That is the smallest cap that tells the two
// costs apart.
const LOWERED_CAP = 1;

vi.mock("@viberevert/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@viberevert/core")>();
  // ONLY the constant. Every store function stays real, so the chain, the lock
  // and the publication path are the product's own.
  return { ...actual, MAX_EXPANSION_SEQUENCE: LOWERED_CAP };
});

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
  const parent = await mkdtemp(join(tmpdir(), "viberevert-capacity-"));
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
  const sessions = await readdir(join(tmpRoot, ".viberevert", "sessions"));
  const ids = sessions.filter((name) => name.startsWith("sess_"));
  expect(ids).toHaveLength(1);
  return ids[0] as string;
}

/** Records published for this session, or 0 when the directory is absent. */
async function publishedRecords(sessionId: string): Promise<number> {
  try {
    const names = await readdir(join(tmpRoot, ".viberevert", "expansions", sessionId));
    return names.filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

describe("the preflight is reached inside the locked request path", () => {
  it("refuses a request that could not afterwards be decided, and publishes nothing", async () => {
    const sessionId = await startedSessionId();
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
    // Both numbers reach the message: what was needed, and what is left.
    expect(refused.stderr).toContain("2 more authority records");
    expect(refused.stderr).toContain(`${String(LOWERED_CAP)} remains`);
    // Nothing was attempted, so nothing may exist.
    expect(await publishedRecords(sessionId)).toBe(0);
  });

  it("states that re-running reaches the same limit, and never promises a retry", async () => {
    const sessionId = await startedSessionId();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "vendor/**",
    );
    expect(refused.stderr).toContain("re-running it reaches the same limit");
    expect(refused.stderr).not.toMatch(/try again|retry and|will succeed/i);
  });

  it("names the unavailable capability and an action that exists", async () => {
    const sessionId = await startedSessionId();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "vendor/**",
    );
    expect(refused.stderr).toContain("unavailable for the rest of this session");
    expect(refused.stderr).toContain("Record further authority in a new session");
    expect(refused.stderr).toContain(`viberevert scope show --session ${sessionId}`);
  });
});

describe("the preflight does not intercept an operation it cannot afford to refuse", () => {
  it("leaves a request that does not exist to its own refusal, not a capacity one", async () => {
    // `request_not_found` is decided before any capacity question: a decision
    // about a request nobody made is not a capacity problem, and reporting it as
    // one would send the reader to the wrong fix.
    const sessionId = await startedSessionId();
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      "0".repeat(64),
      "--deny",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("No request in this session has digest");
    expect(refused.stderr).not.toContain("authority records");
    expect(await publishedRecords(sessionId)).toBe(0);
  });
});
