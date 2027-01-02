// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// What an ALLOW leaves behind when the APPLICATION half fails.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Why this needs a fault and not just a journey
// =============================================================================
//
// An ALLOW publishes two records: a decision, then an application. Between them
// the operation is half recorded, and that is the state this file is about. It
// cannot be reached by driving the CLI normally, because the store succeeds;
// the only honest way in is to make that one append fail.
//
// The fault is selected by WHAT is being appended, `event.kind ===
// "application"`, never by how many times the mock has been called. A
// call-count selector silently moves to a different append the moment the
// operation's record order changes, and would then certify a scenario nobody
// wrote. Everything else delegates to the real store, so the chain, the lock,
// the publication primitive and the fold are the product's own.
//
// =============================================================================
// The three outcomes are genuinely different
// =============================================================================
//
// Failing BEFORE publication leaves a decision to resume from. Failing at the
// link is INDETERMINATE: the record may exist. A defect is neither, and must
// not be dressed as either. Collapsing them would be the defect this whole
// boundary exists to prevent, so each gets its own scenario and each asserts
// what the operator is told as well as what is on disk.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import type { ExpansionAppendCandidate, ExpansionAppendResult } from "@viberevert/core";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type RealAppend = (
  token: never,
  candidate: ExpansionAppendCandidate,
) => Promise<ExpansionAppendResult>;

/**
 * The fault to apply to the NEXT application append, consumed when it fires.
 *
 * One-shot on purpose: a retry has to run against the real store, or the
 * resumption assertions would be testing the mock rather than the product.
 */
const fault: {
  next:
    | ((real: RealAppend, token: never, candidate: ExpansionAppendCandidate) => Promise<never>)
    | null;
} = { next: null };

vi.mock("@viberevert/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@viberevert/core")>();
  return {
    ...actual,
    appendExpansionEvent: async (token: never, candidate: ExpansionAppendCandidate) => {
      const real = actual.appendExpansionEvent as unknown as RealAppend;
      if (candidate.event.kind === "application" && fault.next !== null) {
        const pending = fault.next;
        fault.next = null;
        return await pending(real, token, candidate);
      }
      return await real(token, candidate);
    },
  };
});

const { expansionsDir, PublicationFailure } = await import("@viberevert/core");
const { ScopeDecideCommand, ScopeRequestCommand, ScopeShowCommand } = await import(
  "../src/commands/scope.js"
);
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
  fault.next = null;
  const parent = await mkdtemp(join(tmpdir(), "viberevert-apprecovery-"));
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
  fault.next = null;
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

/** Record filenames for this session, sorted, or `[]` when none exist. */
async function records(sessionId: string): Promise<readonly string[]> {
  try {
    const names = await readdir(expansionsDir(tmpRoot, sessionId));
    return names.filter((name) => /^\d{4}\.json$/.test(name)).sort();
  } catch {
    return [];
  }
}

/** The `kind` of every published record, in sequence order. */
async function recordKinds(sessionId: string): Promise<readonly string[]> {
  const dir = expansionsDir(tmpRoot, sessionId);
  const kinds: string[] = [];
  for (const name of await records(sessionId)) {
    const parsed: unknown = JSON.parse(await readFile(join(dir, name), "utf8"));
    kinds.push(readKind(parsed));
  }
  return kinds;
}

/** Reads `event.kind` without dot access on an index signature. */
function readKind(parsed: unknown): string {
  const record = parsed as { event?: { kind?: unknown } };
  return typeof record.event?.kind === "string" ? record.event.kind : "unknown";
}

async function recordRequest(sessionId: string, pattern: string): Promise<string> {
  const made = await attempt(
    ScopeRequestCommand,
    "scope",
    "request",
    "--session",
    sessionId,
    "--allow",
    pattern,
    "--json",
  );
  expect(made.code).toBe(0);
  const parsed: unknown = JSON.parse(made.stdout);
  const digest = (parsed as { request_digest?: unknown }).request_digest;
  expect(typeof digest).toBe("string");
  return digest as string;
}

/**
 * Every record's exact bytes, plus the chain head and the effective scope.
 *
 * Compared byte-for-byte across a refusal. A correct refusal that got there
 * after mutating something is still a defect, and nothing about the return
 * value would reveal it: this is the only way to see the difference.
 */
async function chainSnapshot(sessionId: string): Promise<{
  readonly records: readonly (readonly [string, string])[];
  readonly effectiveScope: string;
  readonly chainValid: boolean;
}> {
  const dir = expansionsDir(tmpRoot, sessionId);
  const names = await records(sessionId);
  const bytes: (readonly [string, string])[] = [];
  for (const name of names) {
    bytes.push([name, await readFile(join(dir, name), "utf8")] as const);
  }
  const shown = await attempt(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
  const view = JSON.parse(shown.stdout) as {
    effective_scope_digest?: string;
    chain_valid: boolean;
  };
  return {
    records: bytes,
    effectiveScope: view.effective_scope_digest ?? "none",
    chainValid: view.chain_valid,
  };
}

async function decide(sessionId: string, digest: string): Promise<RunResult> {
  return await attempt(
    ScopeDecideCommand,
    "scope",
    "decide",
    "--session",
    sessionId,
    "--request",
    digest,
    "--allow",
  );
}

describe("an application that failed before publication leaves a decision to resume", () => {
  it("reports the recorded decision, publishes no application, and a retry resumes", async () => {
    const sessionId = await startedSessionId();
    const digest = await recordRequest(sessionId, "vendor/**");

    fault.next = async () => {
      throw new PublicationFailure(
        "verification_io",
        join(expansionsDir(tmpRoot, sessionId), "0003.json"),
        Object.assign(new Error("EIO: i/o error, read"), {
          code: "EIO",
          syscall: "read",
          errno: -5,
        }),
      );
    };

    const failed = await decide(sessionId, digest);

    expect(failed.code).toBe(1);
    // The decision IS recorded, and its sequence is named rather than implied.
    expect(failed.stderr).toContain("was recorded at sequence 2");
    expect(failed.stderr).toContain("No application record was published");
    // It must NOT claim the whole operation wrote nothing, which is what the old
    // `store_refused` copy said here.
    expect(failed.stderr).not.toContain("published no new authority record");
    // Request and decision only.
    expect(await recordKinds(sessionId)).toEqual(["request", "decision"]);

    // The retry runs against the real store and RESUMES: one new record, and the
    // decision is not recorded a second time.
    const retried = await decide(sessionId, digest);
    expect(retried.code).toBe(0);
    expect(retried.stdout).toContain("Resumed and applied");
    expect(retried.stdout).toContain("decision at sequence 2");
    expect(await recordKinds(sessionId)).toEqual(["request", "decision", "application"]);

    // And a further retry is idempotent rather than a second application.
    const again = await decide(sessionId, digest);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Already applied at sequence 3");
    expect(await recordKinds(sessionId)).toEqual(["request", "decision", "application"]);
  });
});

describe("an application whose acknowledgement was lost is not called unpublished", () => {
  it("states the outcome is unestablished, and the retry finds it already applied", async () => {
    const sessionId = await startedSessionId();
    const digest = await recordRequest(sessionId, "vendor/**");

    // The hard case: the append SUCCEEDS and the caller never learns it. This is
    // the NFS acknowledgement-loss shape, reproduced by delegating to the real
    // store and throwing afterwards.
    fault.next = async (real, token, candidate) => {
      const published = await real(token, candidate);
      expect(published.kind).toBe("published");
      throw new PublicationFailure(
        "publication",
        join(expansionsDir(tmpRoot, sessionId), "0003.json"),
        Object.assign(new Error("EEXIST: file already exists, link"), {
          code: "EEXIST",
          syscall: "link",
          errno: -17,
        }),
      );
    };

    const failed = await decide(sessionId, digest);

    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("was recorded at sequence 2");
    // The whole point: it does not assert an outcome nobody established.
    expect(failed.stderr).toContain("cannot establish whether");
    expect(failed.stderr).not.toContain("No application record was published");
    expect(failed.stderr).toContain("Inspect the authority state before re-running");
    // And it must not tell the operator that a record being present proves the
    // application happened: this is the real journey, so the sentence an
    // operator actually reads is checked here too.
    expect(failed.stderr).toContain("does not establish that the decision was applied");
    expect(failed.stderr).not.toMatch(/the expansion took effect/i);

    // The record really is there, exactly once, and the decision is untouched.
    expect(await recordKinds(sessionId)).toEqual(["request", "decision", "application"]);

    // The retry is the operator's way to find out, and it answers correctly.
    const retried = await decide(sessionId, digest);
    expect(retried.code).toBe(0);
    expect(retried.stdout).toContain("Already applied at sequence 3");
    expect(await recordKinds(sessionId)).toEqual(["request", "decision", "application"]);

    // Still idempotent a third time: no second application, ever.
    const again = await decide(sessionId, digest);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Already applied at sequence 3");
    expect(await recordKinds(sessionId)).toEqual(["request", "decision", "application"]);
  });
});

describe("a defect is not a refusal", () => {
  it("propagates an unexpected exception instead of rendering recovery advice", async () => {
    const sessionId = await startedSessionId();
    const digest = await recordRequest(sessionId, "vendor/**");

    fault.next = async () => {
      throw new TypeError("cannot read properties of undefined (reading 'sequence')");
    };

    const failed = await decide(sessionId, digest);

    expect(failed.code).toBe(1);
    // The defect reaches the operator AS a defect, with its type and the frame
    // that raised it. Clipanion reports an uncaught error on stdout, which is
    // its behaviour and not a claim this product makes.
    expect(failed.stdout).toContain("Type Error");
    expect(failed.stdout).toContain("cannot read properties of undefined");
    expect(failed.stdout).toContain("scope-expansion.ts");

    // And it is NOT dressed as a routine refusal. Refusal copy is written to
    // stderr, so an empty stderr is the direct evidence that none was rendered.
    expect(failed.stderr).toBe("");
    // The decision is still on disk: the exception does not roll it back, and
    // claiming otherwise is exactly what the typed boundary prevents.
    expect(await recordKinds(sessionId)).toEqual(["request", "decision"]);
  });
});

describe("an authority change between a decision and its application", () => {
  it("refuses the stale retry, keeps the intervening expansion, and adds no record", async () => {
    // The composition no existing test establishes. `stale_request_base` has the
    // store's structural refusal behind it, but nothing proved the CLI reaches
    // that sentence, and nothing proved a half-recorded ALLOW cannot be resumed
    // over the top of a later one.
    const sessionId = await startedSessionId();
    const first = await recordRequest(sessionId, "vendor/**");
    const second = await recordRequest(sessionId, "extra/**");

    // A's decision lands; its application does not.
    fault.next = async () => {
      throw new PublicationFailure(
        "temp_write",
        join(expansionsDir(tmpRoot, sessionId), "0004.json"),
        Object.assign(new Error("ENOSPC: no space left on device, open"), {
          code: "ENOSPC",
          syscall: "open",
          errno: -28,
        }),
      );
    };
    const halfA = await decide(sessionId, first);
    expect(halfA.code).toBe(1);
    expect(halfA.stderr).toContain("was recorded at sequence 3");
    expect(await recordKinds(sessionId)).toEqual(["request", "request", "decision"]);

    // B applies in full. A's unapplied decision moved nothing, so B's base still
    // matches: that is what makes this state reachable at all.
    const fullB = await decide(sessionId, second);
    expect(fullB.code).toBe(0);
    expect(fullB.stdout).toContain("Allowed and applied");
    expect(await recordKinds(sessionId)).toEqual([
      "request",
      "request",
      "decision",
      "decision",
      "application",
    ]);

    // Captured IMMEDIATELY before the retry, so the comparison afterwards
    // covers the refusal itself and nothing else.
    const before = await chainSnapshot(sessionId);
    expect(before.chainValid).toBe(true);
    expect(before.records).toHaveLength(5);

    // Now A's retry. It must refuse: resuming it would discard B's widening and
    // leave a chain that no later read can fold.
    const staleRetry = await decide(sessionId, first);

    // Checked FIRST, deliberately. A mutation on the way out is the defect this
    // guards, and it can coexist with copy that reads perfectly; asserting the
    // sentence first would abort the test before the bytes were ever compared.
    const after = await chainSnapshot(sessionId);
    expect(after.records).toEqual(before.records);
    expect(after.effectiveScope).toBe(before.effectiveScope);
    expect(after.chainValid).toBe(true);

    expect(staleRetry.code).toBe(1);
    expect(staleRetry.stderr).toContain("That request is stale");
    expect(staleRetry.stderr).toContain("Another expansion landed after the request was made");
    // No sixth record: not a decision, and not an application.
    expect(await recordKinds(sessionId)).toEqual([
      "request",
      "request",
      "decision",
      "decision",
      "application",
    ]);
  });
});
