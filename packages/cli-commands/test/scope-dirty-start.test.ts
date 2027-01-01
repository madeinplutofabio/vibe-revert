// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Work that was already dirty when the session started.
//
// M 0.9.0 step 15, reconciling the "pre-existing work" row of the plan's test
// matrix, which had coverage at the contribution level and none in scope terms.
//
// =============================================================================
// The two claims, and why they are one file
// =============================================================================
//
// The matrix states both:
//
//   1. work dirty before the session and untouched by the agent produces no
//      violation;
//   2. the same path dirty before AND modified by the agent produces a
//      violation whose before-state is the SESSION-START state, not HEAD.
//
// They are opposite halves of the same mechanism, so splitting them would hide
// the thing that makes the pair meaningful: claim 1 holds because such a path
// never becomes an entry at all, and claim 2 holds because when it does become
// an entry, its `before` is observed at `start` rather than read from the
// commit. A test for either alone could pass on an implementation that got the
// other badly wrong.
//
// This matters for the product's central promise. VibeRevert restores the
// working state that existed before the agent started. If `before` were HEAD,
// a recovery would throw away the operator's own uncommitted work along with
// the agent's, which is the one outcome that would make the tool worse than
// doing nothing.
//
// =============================================================================
// Hashes are recomputed here, not copied
// =============================================================================
//
// The before-state assertion compares `before.worktree.content_ref` against a
// sha256 this test computes from the bytes it wrote, and `before.index.oid`
// against a git blob id it asks git for. Asserting that the two DIFFER is the
// point: equal values would prove nothing, because HEAD and the session-start
// worktree would be indistinguishable.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";

import { BUILTIN_CHECKS, runChecks } from "@viberevert/checks";
import { SessionContributionFileSchema, SessionStateSchema } from "@viberevert/session-format";
import { Cli } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { contributionToRawDiff, parseRawDiffToInputs } from "../src/check-orchestration.js";
import { EndCommand } from "../src/commands/end.js";
import { StartCommand } from "../src/commands/start.js";
import { evaluateScope } from "../src/scope-evaluator.js";

const execFileAsync = promisify(execFile);

// Both fixture paths sit OUTSIDE the declared envelope, so if either produced a
// change group it would be a violation, and claim 1 would be visibly false.
const CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/in/**
`;

const COMMITTED = "committed-at-head\n";
const DIRTY_AT_START = "dirty-before-the-session-started\n";
const AGENT_WROTE = "written-by-the-agent\n";

let tmpRoot: string;
let originalCwd: string;

async function git(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd: tmpRoot });
  return stdout;
}

beforeEach(async () => {
  const parent = await mkdtemp(join(tmpdir(), "viberevert-dirtystart-"));
  tmpRoot = join(parent, "repo");
  originalCwd = process.cwd();
  await mkdir(join(tmpRoot, "src", "in"), { recursive: true });
  await mkdir(join(tmpRoot, "src", "out"), { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  await writeFile(join(tmpRoot, "src", "in", "work.ts"), "export const w = 1;\n");
  await writeFile(join(tmpRoot, "src", "out", "untouched.ts"), COMMITTED);
  await writeFile(join(tmpRoot, "src", "out", "touched.ts"), COMMITTED);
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

async function run(
  command: typeof StartCommand | typeof EndCommand,
  ...argv: readonly string[]
): Promise<void> {
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const err: string[] = [];
  const code = await cli.run([...argv], { stdin, stdout: sink([]), stderr: sink(err) });
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${String(code)}: ${err.join("")}`);
}

/** Dirty both paths before `start`, then have the agent touch only one. */
async function dirtyStartSession() {
  await writeFile(join(tmpRoot, "src", "out", "untouched.ts"), DIRTY_AT_START);
  await writeFile(join(tmpRoot, "src", "out", "touched.ts"), DIRTY_AT_START);

  await run(StartCommand, "start");
  await writeFile(join(tmpRoot, "src", "out", "touched.ts"), AGENT_WROTE);
  await run(EndCommand, "end");

  const sessions = (await readdir(join(tmpRoot, ".viberevert", "sessions"))).filter((entry) =>
    entry.startsWith("sess_"),
  );
  expect(sessions).toHaveLength(1);
  const sessionDir = join(tmpRoot, ".viberevert", "sessions", sessions[0] ?? "");
  const state = SessionStateSchema.parse(
    JSON.parse(await readFile(join(sessionDir, "session.json"), "utf8")),
  );
  const contribution = SessionContributionFileSchema.parse(
    JSON.parse(await readFile(join(tmpRoot, state.contribution_path ?? ""), "utf8")),
  );
  const authority = state.authority_snapshot;
  const contributionSha256 = state.contribution_sha256;
  if (authority === undefined || contributionSha256 === undefined) {
    throw new Error("start wrote no authority snapshot or no contribution digest");
  }

  const runResult = runChecks(BUILTIN_CHECKS, {
    changedFiles: parseRawDiffToInputs(contributionToRawDiff(contribution)),
    detectedFrameworks: [],
    configChecks: {
      secrets: false,
      dependencies: false,
      migrations: false,
      infra: false,
      tests: false,
    },
  });
  const evaluated = evaluateScope({
    contribution,
    contributionSha256,
    authority,
    findings: runResult.raw_results,
  });
  if (evaluated.outcome !== "evaluated") {
    throw new Error(`evaluation failed: ${evaluated.failure.code}`);
  }
  return { contribution, evaluation: evaluated.result };
}

describe("work that was already dirty when the session started", () => {
  it("produces no change group and no violation when the agent never touched it", async () => {
    const { contribution, evaluation } = await dirtyStartSession();

    // It is not an entry at all, which is WHY it is not a violation. Asserting
    // only "no violation" would also pass on an implementation that recorded it
    // and then classified it permissively.
    const paths = contribution.entries.map((entry) => entry.path);
    expect(paths).not.toContain("src/out/untouched.ts");

    for (const group of evaluation.groups) {
      for (const path of group.paths) {
        expect(path.path).not.toBe("src/out/untouched.ts");
      }
    }

    // And the file still holds the operator's own uncommitted work: a session
    // that ended did not touch it.
    expect(await readFile(join(tmpRoot, "src", "out", "untouched.ts"), "utf8")).toBe(
      DIRTY_AT_START,
    );
  });

  it("records a touched path with the SESSION-START state as its before, not HEAD", async () => {
    const { contribution, evaluation } = await dirtyStartSession();

    const entry = contribution.entries.find((candidate) => candidate.path === "src/out/touched.ts");
    expect(entry).toBeDefined();
    expect(entry?.operation).toBe("modified");

    // Recomputed here from the bytes this test wrote.
    const startDigest = createHash("sha256").update(DIRTY_AT_START).digest("hex");
    const headDigest = createHash("sha256").update(COMMITTED).digest("hex");
    expect(startDigest).not.toBe(headDigest);

    const before = entry?.before.worktree;
    expect(before?.kind).toBe("regular");
    // THE CLAIM: the before-state is what was on disk when `start` ran.
    expect(before?.kind === "regular" ? before.content_ref : undefined).toBe(startDigest);
    expect(before?.kind === "regular" ? before.content_ref : undefined).not.toBe(headDigest);

    // The index side still testifies about HEAD, which is what makes the two
    // axes distinguishable rather than a single value read twice.
    const headBlob = (await git(["rev-parse", "HEAD:src/out/touched.ts"])).trim();
    expect(entry?.before.index.kind).toBe("entry");
    const beforeIndex = entry?.before.index;
    expect(beforeIndex?.kind === "entry" ? beforeIndex.oid : undefined).toBe(headBlob);

    // And it IS a violation, because the agent touched a path outside the
    // envelope. Claim 1 is about absence, not about leniency.
    const group = evaluation.groups.find((candidate) =>
      candidate.paths.some((path) => path.path === "src/out/touched.ts"),
    );
    expect(group?.classification).toBe("outside_scope");
    expect(group?.scope_violation_candidate).toBe(true);
  });
});
