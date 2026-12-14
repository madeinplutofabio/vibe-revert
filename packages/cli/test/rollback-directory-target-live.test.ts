// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Preview and apply agree about a directory target (M 0.9.0).
//
// The defect this pins was user-visible and total:
//
//     rollback <sess> --only holder            Eligibility: eligible
//                                              [RESTORED]  holder        exit 0
//     rollback <sess> --only holder --apply    refused at the gate stage
//                                              after writing an emergency
//                                              checkpoint              exit 1
//
// The preview classified through the planner, the gate's directory rule lived
// only in the gate, and nothing related the two. The rule now lives in one
// module both consult, so the planner refuses the request and the preview
// reports that refusal.
//
// What this does NOT claim is that the two print the same thing. The apply path
// renders no conflict for ANY conflict kind: it reaches the restore-mutation
// domain capture, whose eligible-plan guard throws, and the user sees that
// guard's own words together with misleading retry guidance. A drifted file,
// which has produced `MODIFIED_SINCE` since 0.8, yields byte-identical apply
// output, so the gap is pre-existing and general rather than anything the
// directory rule introduced. It is recorded as its own task.
//
// This file therefore asserts what the apply must DO, from the filesystem, and
// says nothing about how it words the refusal. Pinning copy that is already
// known to be wrong would make replacing it look like a regression here.
//
// Driven through the BUILT CLI rather than the in-process harness, because the
// claim is about what a user sees from two commands, and a unit test cannot
// show that the two agree in the product. The planner's own case lives in
// `restore-selective.test.ts`; this one is the product surface.
//
// The scenario is the only producer-reachable route to a directory target,
// measured rather than assumed: a session that replaces a directory with a
// file. Deleting a directory outright emits an entry for its CHILD only, so it
// cannot reach this state at all.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

import {
  BEFORE_ALL_TIMEOUT_MS,
  CLI_BIN_ABS_PATH,
  ensureCliBuilt,
} from "../../../tests/fixtures/cli-build.js";
import { runCliInRepo } from "../../../tests/fixtures/harness.js";

const execFileAsync = promisify(execFile);

/** Production-like for the whole lifecycle, as the compatibility suite is. */
const cli = (repoRoot: string, args: readonly string[]): ReturnType<typeof runCliInRepo> =>
  runCliInRepo(CLI_BIN_ABS_PATH, repoRoot, args, { environment: "production_like" });

const FIXED_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test User",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00 +0000",
  GIT_COMMITTER_NAME: "Test User",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00 +0000",
};

const TEST_TIMEOUT_MS = 120_000;

/** The path the session turns from a directory into a file. */
const SWAPPED = "holder";
const CHILD = "holder/x.txt";
const UNRELATED = "app.ts";
const FILE_CONTENT = "now a file\n";

async function git(repoRoot: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: repoRoot, env: FIXED_GIT_ENV, windowsHide: true });
}

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

interface Prepared {
  readonly repoRoot: string;
  readonly sessionId: string;
}

/**
 * A real session that replaces a tracked directory with a regular file.
 *
 * Nothing is hand-written: the contribution comes from the real producer, so
 * the directory BEFORE state is one the product actually records rather than
 * one this test invented.
 */
async function prepareSession(): Promise<Prepared> {
  const tmp = await mkdtemp(join(tmpdir(), "viberevert-dir-target-"));
  const repoRoot = join(tmp, "repo");
  await mkdir(join(repoRoot, SWAPPED), { recursive: true });
  await writeFile(join(repoRoot, ...CHILD.split("/")), "child\n");
  await writeFile(join(repoRoot, UNRELATED), 'export const app = "before";\n');

  await git(repoRoot, ["init", "-q", "-b", "main"]);
  await git(repoRoot, ["config", "user.email", "test@example.com"]);
  await git(repoRoot, ["config", "user.name", "Test User"]);
  await git(repoRoot, ["config", "commit.gpgsign", "false"]);
  await git(repoRoot, ["config", "core.autocrlf", "false"]);

  const init = await cli(repoRoot, ["init"]);
  expect(init.exitCode, init.stderr).toBe(0);
  await git(repoRoot, ["add", "-A"]);
  await git(repoRoot, ["commit", "-q", "-m", "baseline"]);

  const start = await cli(repoRoot, ["start"]);
  expect(start.exitCode, start.stderr).toBe(0);

  // The session's work: the directory becomes a file at the same path.
  await rm(join(repoRoot, SWAPPED), { recursive: true, force: true });
  await writeFile(join(repoRoot, SWAPPED), FILE_CONTENT);

  const end = await cli(repoRoot, ["end"]);
  expect(end.exitCode, end.stderr).toBe(0);

  const sessions = await readdir(join(repoRoot, ".viberevert", "sessions"));
  const sessionId = sessions[0];
  if (sessionId === undefined) throw new Error("no session was recorded");

  // The fixture is only meaningful if the producer really recorded a directory
  // BEFORE state. If it stops doing so, this test must fail loudly rather than
  // pass against a scenario that no longer reaches the rule.
  const contribution = JSON.parse(
    await readFile(
      join(repoRoot, ".viberevert", "sessions", sessionId, "contribution.json"),
      "utf8",
    ),
  ) as { entries: { path: string; before: { worktree: { kind: string } } }[] };
  const swapped = contribution.entries.find((e) => e.path === SWAPPED);
  expect(swapped?.before.worktree.kind, "the route to a directory target").toBe("directory");

  return { repoRoot, sessionId };
}

/** Every checkpoint directory the store holds, emergency ones included. */
const checkpointIds = async (repoRoot: string): Promise<readonly string[]> => {
  const dir = join(repoRoot, ".viberevert", "checkpoints");
  return (await exists(dir)) ? (await readdir(dir)).sort() : [];
};

describe("a session that replaced a directory with a file", () => {
  beforeAll(async () => {
    await ensureCliBuilt();
  }, BEFORE_ALL_TIMEOUT_MS);

  it(
    "is refused by BOTH the preview and the apply, with no checkpoint and nothing written",
    async () => {
      const prepared = await prepareSession();
      const swappedAbs = join(prepared.repoRoot, SWAPPED);
      try {
        const before = await checkpointIds(prepared.repoRoot);

        const preview = await cli(prepared.repoRoot, [
          "rollback",
          prepared.sessionId,
          "--only",
          SWAPPED,
        ]);
        const apply = await cli(prepared.repoRoot, [
          "rollback",
          prepared.sessionId,
          "--only",
          SWAPPED,
          "--apply",
        ]);

        // BOTH refuse the restore, which is the defect's resolution: the
        // preview no longer promises one the apply rejects.
        //
        // Their EXIT CODES differ by contract, not by accident. A dry run is a
        // report and is documented as safe to run repeatedly, so it exits 0
        // while reporting an ineligible verdict; the pre-existing
        // `MODIFIED_SINCE` conflict behaves identically. Only the apply, which
        // was asked to mutate and did not, fails.
        expect(preview.exitCode, preview.stderr).toBe(0);
        expect(apply.exitCode, apply.stderr).toBe(1);
        for (const [label, result] of [
          ["preview", preview],
          ["apply", apply],
        ] as const) {
          const combined = `${result.stdout}\n${result.stderr}`;
          expect(combined, `${label} must not promise a restore`).not.toContain("[RESTORED]");
          // Handled state, not an engine bug.
          expect(combined, `${label} crashed`).not.toContain("    at ");
        }

        // The PREVIEW names the rule, with the machine-readable status token a
        // reader keys on rather than the English word.
        const previewOut = `${preview.stdout}\n${preview.stderr}`;
        expect(previewOut).toContain("[UNSUPPORTED_STATE]");
        expect(previewOut).toContain("would recreate a directory");

        // The apply's own wording is deliberately NOT asserted. It currently
        // leaks an internal eligible-plan guard, that copy is known to be wrong
        // and is the next thing to be replaced, and pinning it here would make
        // the fix look like a regression in this file. What the apply must do
        // is asserted instead, from the filesystem rather than from prose.

        // NO emergency checkpoint. Before this rule the apply reached the gate
        // only after writing one, and said so itself: "The unused checkpoint
        // cp_... can be deleted". A plan refused at planning never gets there.
        expect(await checkpointIds(prepared.repoRoot)).toEqual(before);

        // NOTHING mutated. The file the session left is still a file with its
        // content, the directory is not back, and the unrelated path is intact.
        expect(await readFile(swappedAbs, "utf8")).toBe(FILE_CONTENT);
        expect(await exists(join(swappedAbs, "x.txt"))).toBe(false);
        expect(await readFile(join(prepared.repoRoot, UNRELATED), "utf8")).toBe(
          'export const app = "before";\n',
        );

        // And no rollback was recorded as having begun.
        const rollbacks = join(
          prepared.repoRoot,
          ".viberevert",
          "sessions",
          prepared.sessionId,
          "rollbacks",
        );
        expect(await exists(rollbacks), "an attempt marker directory").toBe(false);
      } finally {
        await rm(join(prepared.repoRoot, ".."), { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
