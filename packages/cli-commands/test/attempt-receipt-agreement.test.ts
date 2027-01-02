// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// One selective apply writes ONE selection into two artifacts.
//
// M 0.9.0 step 15, closing the "attempt and receipt agree" row of the plan's
// test matrix.
//
// =============================================================================
// Why the existing coverage does not establish this
// =============================================================================
//
// `rollback-history.test.ts` carries a matching `selection_source` in both an
// attempt marker and a receipt, but it WRITES both itself, so it proves the
// history scanner reads agreeing fixtures rather than that the producer emits
// agreeing artifacts. `rollback-selective-command.test.ts` asserts the
// receipt's `selection_source` and never looks at the marker.
//
// The row states why that matters in its own words: two serializations of one
// fact is a defect shape this project has hit before. `0.8.0-beta.2` was
// exactly that, one level up, where a consumer was proven against an artifact
// the test built and no producer ever wrote the field.
//
// =============================================================================
// Agreement alone is not the assertion
// =============================================================================
//
// Two producers can agree on the same wrong answer. So both artifacts are ALSO
// checked independently against the selection the command was given: one group
// selected, one group deliberately excluded, named by path and resolved to ids
// derived from the real contribution. Agreement is then the second claim, not
// the only one.
//
// That ordering turned out to be the whole value of the file. Measured by
// mutation:
//
//   - making the receipt disagree with the marker, in either field, is refused
//     by the product itself before anything is written: the mapper compares the
//     two as sets, so agreement is ENFORCED rather than hoped for, and these
//     assertions are the regression guard for the day that check is removed;
//   - widening the resolver so `--only src/**` matches everything makes both
//     artifacts agree on TWO groups, and only the independent assertions catch
//     it. That is the failure the row is really about.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";

import { SessionContributionFileSchema } from "@viberevert/session-format";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EndCommand } from "../src/commands/end.js";
import { InitCommand } from "../src/commands/init.js";
import { RollbackCommand } from "../src/commands/rollback.js";
import { StartCommand } from "../src/commands/start.js";

const execFileAsync = promisify(execFile);

/** Real repository work, so this is in the same class as the other journeys. */
const TIMEOUT_MS = 120_000;

let tmpParent: string;
let tmpRoot: string;
let originalCwd: string;

async function git(args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: tmpRoot });
}

beforeEach(async () => {
  tmpParent = await mkdtemp(join(tmpdir(), "viberevert-agreement-"));
  // `init` writes basename(repoRoot) into the config, so the directory is named
  // deterministically rather than left as the mkdtemp suffix.
  tmpRoot = join(tmpParent, "repo");
  originalCwd = process.cwd();
  await mkdir(join(tmpRoot, "src"), { recursive: true });
  await mkdir(join(tmpRoot, "docs"), { recursive: true });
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
  command: new () => Command,
  name: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const out: string[] = [];
  const err: string[] = [];
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const code = await cli.run([name, ...args], { stdin, stdout: sink(out), stderr: sink(err) });
  return { code: code ?? 0, stdout: out.join(""), stderr: err.join("") };
}

/** A session that changed two files in two different directories. */
async function sessionWithTwoGroups(): Promise<string> {
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await git(["config", "core.autocrlf", "false"]);

  await writeFile(join(tmpRoot, "src", "app.ts"), 'export const app = "before";\n');
  await writeFile(join(tmpRoot, "docs", "guide.md"), "Guide, before.\n");

  process.chdir(tmpRoot);
  const init = await run(InitCommand, "init", []);
  if (init.code !== 0) throw new Error(`init failed: ${init.stderr}`);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "baseline"]);

  const started = await run(StartCommand, "start", ["--task", "attempt/receipt agreement"]);
  if (started.code !== 0) throw new Error(`start failed: ${started.stderr}`);
  const sessionId = started.stdout.match(/sess_[0-9A-HJKMNP-TV-Z]{26}/)?.[0];
  if (sessionId === undefined) throw new Error(`no session id in:\n${started.stdout}`);

  // Two changes that cannot land in one change group: different paths, no
  // rename relation between them.
  await writeFile(join(tmpRoot, "src", "app.ts"), 'export const app = "after";\n');
  await writeFile(join(tmpRoot, "docs", "guide.md"), "Guide, after.\n");

  const ended = await run(EndCommand, "end", []);
  if (ended.code !== 0) throw new Error(`end failed: ${ended.stderr}`);
  return sessionId;
}

const sessionDir = (sessionId: string) => join(tmpRoot, ".viberevert", "sessions", sessionId);

/** The change group ids the real producer derived, keyed by path. */
async function groupsByPath(sessionId: string): Promise<ReadonlyMap<string, string>> {
  const state = JSON.parse(await readFile(join(sessionDir(sessionId), "session.json"), "utf8")) as {
    contribution_path?: string;
  };
  if (state.contribution_path === undefined) throw new Error("no contribution was written");
  const contribution = SessionContributionFileSchema.parse(
    JSON.parse(await readFile(join(tmpRoot, state.contribution_path), "utf8")),
  );
  return new Map(contribution.entries.map((entry) => [entry.path, entry.change_group_id]));
}

/**
 * The two artifacts spell the same fact DIFFERENTLY, which is the reason this
 * row exists at all.
 *
 * The marker nests it as `selection: { source, resolved_change_group_ids }`.
 * The receipt flattens it to `selection_source` beside
 * `resolved_change_group_ids`. The shapes are a deliberate difference between a
 * crash marker and a result record; the VALUES are the thing that must not
 * diverge, and nothing asserted that until now.
 */
interface PersistedAttempt {
  readonly selection?: {
    readonly source?: unknown;
    readonly resolved_change_group_ids?: readonly string[];
  };
}

interface PersistedReceipt {
  readonly selection_source?: unknown;
  readonly resolved_change_group_ids?: readonly string[];
}

/** Both artifacts of the one invocation, read from disk. */
async function persistedArtifacts(sessionId: string): Promise<{
  readonly attempt: PersistedAttempt;
  readonly receipt: PersistedReceipt;
  readonly rollbackId: string;
}> {
  const rollbacksDir = join(sessionDir(sessionId), "rollbacks");
  const invocations = (await readdir(rollbacksDir)).filter((name) => name.startsWith("rb_"));
  // Exactly one: a second would make "the one invocation" ambiguous and the
  // comparison below meaningless.
  expect(invocations).toHaveLength(1);
  const rollbackId = invocations[0] as string;
  const dir = join(rollbacksDir, rollbackId);
  return {
    attempt: JSON.parse(await readFile(join(dir, "attempt.json"), "utf8")) as PersistedAttempt,
    receipt: JSON.parse(await readFile(join(dir, "receipt.json"), "utf8")) as PersistedReceipt,
    rollbackId,
  };
}

describe("a real selective apply", () => {
  it(
    "writes one selection into the attempt marker and the receipt alike",
    async () => {
      const sessionId = await sessionWithTwoGroups();
      const groups = await groupsByPath(sessionId);

      const selectedGroup = groups.get("src/app.ts");
      const excludedGroup = groups.get("docs/guide.md");
      // The fixture's whole point: one selected, one excluded, and they are
      // genuinely different groups.
      expect(selectedGroup).toBeDefined();
      expect(excludedGroup).toBeDefined();
      expect(selectedGroup).not.toBe(excludedGroup);

      const applied = await run(RollbackCommand, "rollback", [
        sessionId,
        "--only",
        "src/**",
        "--apply",
      ]);
      expect(applied.code, `selective apply failed:\n${applied.stderr}`).toBe(0);

      const { attempt, receipt } = await persistedArtifacts(sessionId);

      // INDEPENDENTLY, against the selection the command was given. Two
      // producers agreeing on the same wrong answer has to fail, so neither
      // artifact is checked only against the other.
      const expectedSource = { kind: "selectors", selectors: { only: ["src/**"] } };
      expect(attempt.selection?.source).toEqual(expectedSource);
      expect(receipt.selection_source).toEqual(expectedSource);
      expect(attempt.selection?.resolved_change_group_ids).toEqual([selectedGroup]);
      expect(receipt.resolved_change_group_ids).toEqual([selectedGroup]);
      // And the excluded group reached neither, which is what `--only` means.
      expect(attempt.selection?.resolved_change_group_ids).not.toContain(excludedGroup);
      expect(receipt.resolved_change_group_ids).not.toContain(excludedGroup);

      // THEN agreement across the two spellings, as its own claim.
      expect(receipt.selection_source).toEqual(attempt.selection?.source);
      expect(receipt.resolved_change_group_ids).toEqual(
        attempt.selection?.resolved_change_group_ids,
      );

      // The restore honoured the same selection: the selected path is back at
      // its committed content and the excluded one keeps the session's change.
      expect(await readFile(join(tmpRoot, "src", "app.ts"), "utf8")).toBe(
        'export const app = "before";\n',
      );
      expect(await readFile(join(tmpRoot, "docs", "guide.md"), "utf8")).toBe("Guide, after.\n");
    },
    TIMEOUT_MS,
  );
});
