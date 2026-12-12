// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// A session ended under `0.8.0-beta.2` still works, through the real product.
//
// =============================================================================
// What is being protected
// =============================================================================
//
// `0.8.0-beta.2` shipped a classifier whose presence predicate ORed worktree
// presence with index presence, so a file deleted from the worktree without
// staging the removal was recorded as `modified`. `rm`, `fs.unlink` and
// `git apply` all produce that state, so it is the commonest deletion an agent
// performs.
//
// The lifecycle refines added with the correction refuse that entry. For a
// WRITER that is right. For a disk READER it would be a regression with teeth:
// an affected session already sits on a user's disk, and `viberevert rollback`
// is how they undo the agent's work. So the reader repairs that one shape in
// memory, and these cases prove the product still OPERATES on such a session,
// which is the half of plan release gate 8 that "still parses" does not cover.
//
// =============================================================================
// Why this file lives in `packages/cli`
// =============================================================================
//
// It drives the WORKSPACE-BUILT CLI, so it inherits this package's existing
// build-before-test contract through `ensureCliBuilt`. The same cases were
// first written against an in-process Clipanion harness in
// `packages/cli-commands`, and that was wrong twice over: it would have put a
// build dependency into a package that runs from source, and the harness
// refused the apply with "before any mutation was authorized" even on a
// session that was never downgraded. A positive control caught that, which is
// why one is kept below: a refusal that reproduces on a CORRECT session is a
// harness artifact and proves nothing about compatibility.
//
// Invocation is `process.execPath` plus `dist/index.js` with an argv array,
// never a shell and never a globally installed binary.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

/**
 * The shared built-CLI runner, in a PRODUCTION-LIKE environment.
 *
 * Used for the WHOLE lifecycle: init, start, the mutation, end, check and
 * rollback. The golden environment pins the clock, the ULID seed and the
 * resolved SHA so golden bytes reproduce, and that pinning is not neutral
 * here: `rollback --apply` was measured to decline under it and to succeed
 * without it on the same session. Writing the session's artifacts under one
 * environment and reading them under another would be worse still, so there
 * is one environment for the entire scenario.
 *
 * These cases assert SEMANTIC results only, never a timestamp, a ULID or a
 * hash, so they need none of the pinning.
 */
const cli = (repoRoot: string, args: readonly string[]): ReturnType<typeof runCliInRepo> =>
  runCliInRepo(CLI_BIN_ABS_PATH, repoRoot, args, { environment: "production_like" });

const execFileAsync = promisify(execFile);

/** The deleted path, and the scope that forbids deleting it. */
const DOOMED = "src/schema/0001-initial.sql";
const KEPT = "src/app.ts";
/**
 * A SIBLING in the same directory that the session never touches.
 *
 * Load-bearing, and not for realism. Selective rollback cannot currently
 * restore a deleted file when the deletion left its directory EMPTY: a matched
 * pair differing only in whether a sibling survived showed one restoring and
 * the other refusing with "before any mutation was authorized", with no scope
 * configured, a production-like environment and no artifact rewrite. That is a
 * pre-existing defect unrelated to the compatibility repair, recorded
 * separately, and these cases must not sit on top of it or they would fail for
 * a reason they are not about.
 */
const SIBLING = "src/schema/0002-accounts-index.sql";
const DOOMED_BYTES = "CREATE TABLE accounts (id INTEGER PRIMARY KEY);\n";
const SIBLING_BYTES = "CREATE INDEX accounts_id ON accounts (id);\n";

/** Both deletion constraints, so one session proves both reason codes fire. */
const CONFIG = [
  "version: 1",
  "frameworks: []",
  "session_scope:",
  "  paths:",
  "    allowed:",
  '      - "src/**"',
  "  limits:",
  "    max_deletions: 0",
  "    deletion_denied:",
  '      - "src/schema/**"',
  "",
].join("\n");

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

async function git(repoRoot: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: repoRoot, env: FIXED_GIT_ENV, windowsHide: true });
}

interface RawContribution {
  readonly entries: {
    path: string;
    operation: string;
    before: { worktree: { kind: string }; index: { kind: string } };
    after: { worktree: { kind: string }; index: { kind: string } };
  }[];
}

/**
 * Assert the downgraded entry is EXACTLY the released defect.
 *
 * The repair keys on three properties. If any is untrue here, this file is
 * exercising a different artifact than it claims, and would pass for the wrong
 * reason.
 */
function assertReleasedShape(entry: RawContribution["entries"][number]): void {
  expect(entry.operation, "the released classifier wrote `modified`").toBe("modified");
  expect(entry.before.worktree.kind, "the file existed at session start").not.toBe("absent");
  expect(entry.after.worktree.kind, "and was gone at session end").toBe("absent");
  expect(
    entry.after.index.kind,
    "the index still held the HEAD blob: the defect signature, and the repair's third precondition",
  ).not.toBe("absent");
}

interface PreparedSession {
  readonly repoRoot: string;
  readonly sessionId: string;
  /** Bytes of `contribution.json` as the released writer would have left them. */
  readonly contributionBytes: Buffer;
  readonly contributionDigest: string;
  readonly contributionAbs: string;
}

/**
 * Drive a real session that deletes a file unstaged, then rewrite its
 * contribution into the shape `0.8.0-beta.2` persisted.
 *
 * The downgrade flips the ONE field the released classifier got wrong and
 * recomputes `contribution_sha256` over the resulting bytes, so the session
 * record describes what is actually on disk. Every other field in that entry
 * was already correct under the released code, which is what makes this a
 * faithful replica rather than a hand-built artifact.
 *
 * `downgrade: false` yields the same session with the CORRECTED operation,
 * which is the positive control.
 */
async function prepareSession(opts: { readonly downgrade: boolean }): Promise<PreparedSession> {
  const tmp = await mkdtemp(join(tmpdir(), "viberevert-0-8-compat-"));
  const repoRoot = join(tmp, "repo");
  await mkdir(join(repoRoot, "src", "schema"), { recursive: true });
  await writeFile(join(repoRoot, ...KEPT.split("/")), 'export const app = "before";\n');
  await writeFile(join(repoRoot, ...DOOMED.split("/")), DOOMED_BYTES);
  await writeFile(join(repoRoot, ...SIBLING.split("/")), SIBLING_BYTES);

  await git(repoRoot, ["init", "-q", "-b", "main"]);
  await git(repoRoot, ["config", "user.email", "test@example.com"]);
  await git(repoRoot, ["config", "user.name", "Test User"]);
  await git(repoRoot, ["config", "commit.gpgsign", "false"]);
  await git(repoRoot, ["config", "core.autocrlf", "false"]);

  const init = await cli(repoRoot, ["init"]);
  expect(init.exitCode, init.stderr).toBe(0);
  await writeFile(join(repoRoot, ".viberevert.yml"), CONFIG);
  await git(repoRoot, ["add", "-A"]);
  await git(repoRoot, ["commit", "-q", "-m", "baseline"]);

  const start = await cli(repoRoot, ["start"]);
  expect(start.exitCode, start.stderr).toBe(0);
  const sessions = await readdir(join(repoRoot, ".viberevert", "sessions"));
  expect(sessions).toHaveLength(1);
  const sessionId = sessions[0] as string;

  // The agent's work: an UNSTAGED deletion, and ONLY that. An extra edit
  // elsewhere would leave a path dirty and unrelated to a
  // `--only src/schema/**` selection, so selective rollback would refuse on
  // unrelated dirt before reaching the subject of these cases.
  await rm(join(repoRoot, ...DOOMED.split("/")));

  const end = await cli(repoRoot, ["end"]);
  expect(end.exitCode, end.stderr).toBe(0);

  const sessionDir = join(repoRoot, ".viberevert", "sessions", sessionId);
  const contributionAbs = join(sessionDir, "contribution.json");
  const current = JSON.parse(await readFile(contributionAbs, "utf8")) as RawContribution;
  const doomed = current.entries.find((e) => e.path === DOOMED);
  expect(doomed, `the contribution must name ${DOOMED}`).toBeDefined();
  if (doomed === undefined) throw new Error("unreachable");
  // The corrected producer records a deletion. That is the one field the
  // released classifier got wrong.
  expect(doomed.operation).toBe("deleted");

  if (opts.downgrade) {
    doomed.operation = "modified";
    assertReleasedShape(doomed);
  }

  const contributionBytes = Buffer.from(JSON.stringify(current, null, 2), "utf8");
  await writeFile(contributionAbs, contributionBytes);
  const contributionDigest = createHash("sha256").update(contributionBytes).digest("hex");

  // The reader verifies the digest BEFORE it parses, so the record has to
  // match the bytes or these cases would fail on the digest and prove nothing
  // about the repair.
  const sessionAbs = join(sessionDir, "session.json");
  const session = JSON.parse(await readFile(sessionAbs, "utf8")) as Record<string, unknown>;
  // Spread rather than index assignment: `useLiteralKeys` wants dot notation
  // here and `noPropertyAccessFromIndexSignature` forbids it, so no spelling
  // of an index access satisfies both tools. Rebuilding the object does.
  const rebound = { ...session, contribution_sha256: contributionDigest };
  await writeFile(sessionAbs, `${JSON.stringify(rebound, null, 2)}\n`);

  return { repoRoot, sessionId, contributionBytes, contributionDigest, contributionAbs };
}

function assertNoCrash(result: { stdout: string; stderr: string }): void {
  const combined = `${result.stdout}\n${result.stderr}`;
  expect(
    combined,
    "a schema refusal reaching the user is the regression this guards",
  ).not.toContain("Zod Error");
  expect(combined, "a stack trace means an engine bug surfaced, not a handled state").not.toContain(
    "    at ",
  );
}

describe("a 0.8-written contribution with an unstaged deletion", () => {
  beforeAll(async () => {
    await ensureCliBuilt();
  }, BEFORE_ALL_TIMEOUT_MS);

  it(
    "`check` reports the deletion and emits BOTH deletion constraints",
    async () => {
      const prepared = await prepareSession({ downgrade: true });
      try {
        const result = await cli(prepared.repoRoot, ["check", "--since", prepared.sessionId]);
        // 0 is clean, 2 is a blocker. Either is a handled outcome; a crash is
        // what this guards against.
        expect([0, 2]).toContain(result.exitCode);
        assertNoCrash(result);

        const report = JSON.parse(
          await readFile(
            join(prepared.repoRoot, ".viberevert", "sessions", prepared.sessionId, "report.json"),
            "utf8",
          ),
        ) as {
          report: { changed_files: { path: string; status: string }[] };
          integrity_events?: {
            subject: {
              kind: string;
              groups?: { paths: { path: string; reason_codes: string[] }[] }[];
            };
            reason_codes: string[];
          }[];
        };

        expect(report.report.changed_files.find((c) => c.path === DOOMED)?.status).toBe("deleted");

        const events = report.integrity_events ?? [];
        const pathCodes = events
          .flatMap((e) => (e.subject.kind === "change_groups" ? (e.subject.groups ?? []) : []))
          .flatMap((g) => g.paths)
          .filter((p) => p.path === DOOMED)
          .flatMap((p) => p.reason_codes);
        // Before the correction the operation was `modified`, so NEITHER of
        // these could fire against a declared prohibition.
        expect(pathCodes).toContain("scope.deletion_denied_path");
        expect(events.flatMap((e) => e.reason_codes)).toContain("scope.deletion_limit_exceeded");
      } finally {
        await rm(join(prepared.repoRoot, ".."), { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "`rollback` restores the deleted file, and the repair stays read-only",
    async () => {
      const prepared = await prepareSession({ downgrade: true });
      const deletedAbs = join(prepared.repoRoot, ...DOOMED.split("/"));
      try {
        // Absent before, by the session's own doing.
        await expect(readFile(deletedAbs, "utf8")).rejects.toThrow();

        const result = await cli(prepared.repoRoot, [
          "rollback",
          prepared.sessionId,
          "--only",
          DOOMED,
          "--apply",
        ]);
        assertNoCrash(result);
        expect(result.exitCode, result.stderr).toBe(0);

        // OPERATES, which is the claim gate 8 actually makes.
        expect(await readFile(deletedAbs, "utf8")).toBe(DOOMED_BYTES);
        // Nothing else moved.
        expect(await readFile(join(prepared.repoRoot, ...KEPT.split("/")), "utf8")).toBe(
          'export const app = "before";\n',
        );
        expect(await readFile(join(prepared.repoRoot, ...SIBLING.split("/")), "utf8")).toBe(
          SIBLING_BYTES,
        );

        // The repair is in MEMORY. The persisted artifact is byte-identical and
        // its digest unchanged, so every authority binding citing
        // `contribution_sha256` still verifies.
        const after = await readFile(prepared.contributionAbs);
        expect(after.equals(prepared.contributionBytes)).toBe(true);
        expect(createHash("sha256").update(after).digest("hex")).toBe(prepared.contributionDigest);
        // And the artifact still carries the DEFECTIVE operation: nothing
        // rewrote it to the corrected value.
        const reread = JSON.parse(after.toString("utf8")) as RawContribution;
        const entry = reread.entries.find((e) => e.path === DOOMED);
        expect(entry).toBeDefined();
        if (entry !== undefined) assertReleasedShape(entry);
      } finally {
        await rm(join(prepared.repoRoot, ".."), { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "POSITIVE CONTROL: the same rollback succeeds on an undowngraded session",
    async () => {
      // Without this, a refusal above could be a property of the harness rather
      // than of compatibility, and the pair would prove nothing. An in-process
      // harness failed exactly this way during development.
      const prepared = await prepareSession({ downgrade: false });
      const deletedAbs = join(prepared.repoRoot, ...DOOMED.split("/"));
      try {
        const result = await cli(prepared.repoRoot, [
          "rollback",
          prepared.sessionId,
          "--only",
          DOOMED,
          "--apply",
        ]);
        assertNoCrash(result);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(await readFile(deletedAbs, "utf8")).toBe(DOOMED_BYTES);
      } finally {
        await rm(join(prepared.repoRoot, ".."), { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
