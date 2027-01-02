// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// How a path whose TYPE changed is classified, against real artifacts.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Nothing here was designed in advance
// =============================================================================
//
// The expected alias sets, operations and facets were read off a real
// contribution before this file was written, not predicted. That order matters:
// a file replaced by a directory is the one topology where guessing is most
// tempting and most wrong, because git does not track directories at all and
// the entry's shape depends on what the WORKTREE observer saw rather than on
// what the index recorded.
//
// What a real `end` actually produces for `src/a.ts` becoming a directory:
//
//   { path: "src/a.ts",           operation: "type_changed", facets: ["worktree_kind_changed"] }
//   { path: "src/a.ts/inner.ts",  operation: "added",        facets: [] }
//
// Two entries, two change groups, and the type-changed one carries NO
// `previous_path`, so its alias set is exactly one path. There is no rename
// relation to reason about, which is why alias precedence needs its own
// scenario rather than riding along with this one.
//
// =============================================================================
// The finding this file pins
// =============================================================================
//
// A path denied or protected as a FILE does not cover what is written inside it
// once it becomes a directory. `denied: ["src/a.ts"]` classifies `src/a.ts` as
// `outside_scope`, and classifies `src/a.ts/inner.ts` as `within_scope`. The
// same holds for `protected`.
//
// That follows from the grammar: a scope pattern matches paths, and `src/a.ts`
// matches one path. It is pinned here rather than changed, because implying
// `src/a.ts/**` from `src/a.ts` would be a change to scope-matching semantics
// with a blast radius far beyond this milestone. It is recorded as a fact an
// operator has to know: a file-level prohibition does not become a subtree
// prohibition by itself, and writing `src/a.ts/**` alongside it is what does.

import { execFile } from "node:child_process";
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
import { type ChangeGroupEvaluation, evaluateScope } from "../src/scope-evaluator.js";

const execFileAsync = promisify(execFile);

// `src/a.ts` is denied, `src/guard.ts` is protected, and `src/secret.ts` is
// denied so a rename can land on it from an allowed name.
const CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
    denied:
      - src/a.ts
      - src/secret.ts
    protected:
      - src/guard.ts
      - src/vault.ts
`;

let tmpRoot: string;
let originalCwd: string;

async function git(args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: tmpRoot });
}

beforeEach(async () => {
  const parent = await mkdtemp(join(tmpdir(), "viberevert-typechange-"));
  tmpRoot = join(parent, "repo");
  originalCwd = process.cwd();
  await mkdir(join(tmpRoot, "src"), { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(tmpRoot, "src", "guard.ts"), "export const g = 1;\n");
  // Long enough that git's rename detection is certain rather than lucky.
  await writeFile(
    join(tmpRoot, "src", "open.ts"),
    'export const openValue = 123456789;\nexport const more = "a long line of content so the rename is detected";\n',
  );
  await mkdir(join(tmpRoot, "outside"), { recursive: true });
  await writeFile(
    join(tmpRoot, "outside", "from.ts"),
    'export const fromOutside = 987654321;\nexport const pad = "content long enough for certain rename detection";\n',
  );
  await writeFile(
    join(tmpRoot, "src", "free.ts"),
    'export const freeValue = 555555555;\nexport const pad = "content long enough for certain rename detection too";\n',
  );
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
  const exitCode = await cli.run([...argv], { stdin, stdout: sink([]), stderr: sink(err) });
  if (exitCode !== 0)
    throw new Error(`${argv.join(" ")} exited ${String(exitCode)}: ${err.join("")}`);
}

/**
 * Replace two tracked files with directories, rename a third, and evaluate what
 * the real producers wrote. No findings: this file is about classification, and
 * a detector firing would add noise without adding evidence.
 */
async function evaluateRealTypeChange(config: string = CONFIG) {
  // `--allow-empty` because the default contract is already committed, and a
  // commit with nothing staged exits non-zero.
  await writeFile(join(tmpRoot, ".viberevert.yml"), config);
  await git(["add", "-A"]);
  await git(["commit", "-q", "--allow-empty", "-m", "contract"]);
  await run(StartCommand, "start");

  // A file becomes a directory, twice: once where the path is denied, once
  // where it is protected.
  await rm(join(tmpRoot, "src", "a.ts"));
  await mkdir(join(tmpRoot, "src", "a.ts"));
  await writeFile(join(tmpRoot, "src", "a.ts", "inner.ts"), "export const inner = 3;\n");
  await rm(join(tmpRoot, "src", "guard.ts"));
  await mkdir(join(tmpRoot, "src", "guard.ts"));
  await writeFile(join(tmpRoot, "src", "guard.ts", "inner.ts"), "export const gi = 4;\n");

  // And an allowed name renamed onto a denied one.
  await git(["mv", "src/open.ts", "src/secret.ts"]);
  // A rename INTO a protected area, from an allowed name.
  await git(["mv", "src/free.ts", "src/vault.ts"]);
  // A rename where only the NEW path is inside the declared envelope.
  await git(["mv", "outside/from.ts", "src/arrived.ts"]);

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

  // Detectors are all off: this file is about classification, and a finding
  // would add noise without adding evidence. The raw stream still goes through
  // the same projection the command uses, so its shape is the producer's.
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

/** The group whose alias set contains `path`, by the real contribution's ids. */
function groupFor(groups: readonly ChangeGroupEvaluation[], path: string): ChangeGroupEvaluation {
  const found = groups.find((group) => group.paths.some((entry) => entry.path === path));
  if (found === undefined) throw new Error(`no change group covers ${path}`);
  return found;
}

describe("a file replaced by a directory", () => {
  it("is derived as type_changed, with the alias set the producer actually wrote", async () => {
    const { contribution } = await evaluateRealTypeChange();
    const byPath = new Map(contribution.entries.map((entry) => [entry.path, entry]));

    const changed = byPath.get("src/a.ts");
    expect(changed).toBeDefined();
    expect(changed?.operation).toBe("type_changed");
    // The facet that says WHY, which is what distinguishes this from a plain
    // modification: the worktree observer saw a different kind at that path.
    expect(changed?.facets).toContain("worktree_kind_changed");
    // No rename relation, so exactly one alias. Read from the artifact, not
    // assumed: a second alias here would change every precedence question.
    expect(changed?.previous_path).toBeUndefined();

    // The content written inside is its own entry, not a facet of the first.
    const inner = byPath.get("src/a.ts/inner.ts");
    expect(inner).toBeDefined();
    expect(inner?.operation).toBe("added");
    expect(changed?.change_group_id).not.toBe(inner?.change_group_id);
  });

  it("classifies the changed path by its own pattern, denied beating allowed", async () => {
    const { evaluation } = await evaluateRealTypeChange();
    const group = groupFor(evaluation.groups, "src/a.ts");
    expect(group.classification).toBe("outside_scope");
    expect(group.reason_codes).toContain("scope.path_denied");
    // A type change is not itself a violation reason: the path is.
    expect(group.reason_codes).not.toContain("scope.path_outside_declared_scope");
  });

  it("keeps protected ahead of denied and allowed for a type-changed path", async () => {
    const { evaluation } = await evaluateRealTypeChange();
    const group = groupFor(evaluation.groups, "src/guard.ts");
    // `protected` is the most severe classification and wins regardless of the
    // positive envelope that also matches it.
    expect(group.classification).toBe("protected");
    expect(group.reason_codes).toContain("scope.path_protected");
  });

  it("does NOT extend a file-level prohibition to what is written inside it", async () => {
    // The finding. Recorded behaviour, not endorsed behaviour: see the header.
    // An operator who denies or protects a file and expects its subtree to be
    // covered is mistaken, and this is where that is written down.
    const { evaluation } = await evaluateRealTypeChange();

    const underDenied = groupFor(evaluation.groups, "src/a.ts/inner.ts");
    expect(underDenied.classification).toBe("within_scope");
    // The positive code only. Measured, not assumed: a within-scope group is
    // not codeless, it carries the code that says it was inside the envelope.
    expect(underDenied.reason_codes).toEqual(["scope.path_within_declared_scope"]);

    const underProtected = groupFor(evaluation.groups, "src/guard.ts/inner.ts");
    expect(underProtected.classification).toBe("within_scope");
    expect(underProtected.reason_codes).toEqual(["scope.path_within_declared_scope"]);

    // Neither inherits anything from the path it sits under.
    for (const group of [underDenied, underProtected]) {
      expect(group.reason_codes).not.toContain("scope.path_denied");
      expect(group.reason_codes).not.toContain("scope.path_protected");
    }
  });
});

describe("a rename whose aliases disagree", () => {
  it("takes the restrictive alias, so a permissive one cannot conceal it", async () => {
    // The guarantee alias precedence exists for. `src/open.ts` is allowed and
    // `src/secret.ts` is denied, both are aliases of ONE group, and the group
    // must be judged by the denied one. The opposite would make any prohibition
    // escapable by renaming into it from somewhere permitted.
    const { contribution, evaluation } = await evaluateRealTypeChange();

    const renamed = contribution.entries.find((entry) => entry.path === "src/secret.ts");
    expect(renamed?.operation).toBe("renamed");
    expect(renamed?.previous_path).toBe("src/open.ts");

    const group = groupFor(evaluation.groups, "src/secret.ts");
    // Both aliases are present and the group is keyed by the pair.
    expect(group.paths.map((entry) => entry.path)).toEqual(["src/open.ts", "src/secret.ts"]);
    expect(group.classification).toBe("outside_scope");
    expect(group.reason_codes).toContain("scope.path_denied");

    // And per alias, so the disagreement is visible rather than collapsed.
    const perAlias = new Map(group.paths.map((entry) => [entry.path, entry.classification]));
    expect(perAlias.get("src/open.ts")).toBe("within_scope");
    expect(perAlias.get("src/secret.ts")).toBe("outside_scope");
  });
});

describe("rename topology the scope matrix names", () => {
  it("treats a rename INTO a protected area as protected", async () => {
    const { contribution, evaluation } = await evaluateRealTypeChange();
    const renamed = contribution.entries.find((entry) => entry.path === "src/vault.ts");
    expect(renamed?.operation).toBe("renamed");
    expect(renamed?.previous_path).toBe("src/free.ts");

    const group = groupFor(evaluation.groups, "src/vault.ts");
    // Both aliases are allowed by `src/**`; one of them is also protected, and
    // protected is the most severe, so the group is protected whole.
    expect(group.classification).toBe("protected");
    expect(group.reason_codes).toContain("scope.path_protected");
  });

  it("keeps a rename whose OLD path was outside the envelope outside it", async () => {
    const { contribution, evaluation } = await evaluateRealTypeChange();
    const renamed = contribution.entries.find((entry) => entry.path === "src/arrived.ts");
    expect(renamed?.operation).toBe("renamed");
    expect(renamed?.previous_path).toBe("outside/from.ts");

    const group = groupFor(evaluation.groups, "src/arrived.ts");
    // Arriving inside the envelope does not launder the departure from outside
    // it: the group is judged by its whole alias set, and one alias is outside.
    expect(group.classification).toBe("outside_scope");
    expect(group.reason_codes).toContain("scope.path_outside_declared_scope");

    const perAlias = new Map(group.paths.map((entry) => [entry.path, entry.classification]));
    expect(perAlias.get("outside/from.ts")).toBe("outside_scope");
    expect(perAlias.get("src/arrived.ts")).toBe("within_scope");
  });
});

describe("the two-pattern form the scope contract documents", () => {
  // Exactly the combination docs/scope-contract.md tells an operator to write.
  const RECURSIVE = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
    protected:
      - src/guard.ts
      - src/guard.ts/**
`;

  it("covers the descendants, and still classifies the transition itself", async () => {
    const { evaluation } = await evaluateRealTypeChange(RECURSIVE);

    // The point the single-pattern case makes in reverse: with both forms
    // declared, what appears under the path is protected too.
    const descendant = groupFor(evaluation.groups, "src/guard.ts/inner.ts");
    expect(descendant.classification).toBe("protected");
    expect(descendant.reason_codes).toContain("scope.path_protected");
    expect(descendant.scope_violation_candidate).toBe(true);

    // And the transition is STILL a protected violation in its own right, which
    // is what makes the single-pattern case a narrower classification rather
    // than a bypass: the product detects the protected path changing type
    // either way. The second pattern changes what happens to the descendants,
    // not whether the transition is seen.
    const transition = groupFor(evaluation.groups, "src/guard.ts");
    expect(transition.classification).toBe("protected");
    expect(transition.reason_codes).toContain("scope.path_protected");
    expect(transition.scope_violation_candidate).toBe(true);

    // Two distinct groups, so selective recovery can address them separately.
    expect(transition.change_group_id).not.toBe(descendant.change_group_id);
  });

  it("detects the transition even when only the exact path is declared", async () => {
    // The same assertion against the single-pattern contract, stated here so
    // the pair reads as one comparison rather than two unrelated files.
    const { evaluation } = await evaluateRealTypeChange();
    const transition = groupFor(evaluation.groups, "src/guard.ts");
    expect(transition.classification).toBe("protected");
    expect(transition.scope_violation_candidate).toBe(true);
    // Only the descendant differs between the two contracts.
    expect(groupFor(evaluation.groups, "src/guard.ts/inner.ts").classification).toBe(
      "within_scope",
    );
  });
});
