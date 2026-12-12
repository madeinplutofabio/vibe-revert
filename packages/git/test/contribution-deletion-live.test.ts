// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Deletion lifecycle, against REAL git, with an INDEPENDENT oracle.
//
// =============================================================================
// Why an independent oracle, and why it cannot be VibeRevert's
// =============================================================================
//
// The defect this file guards survived because two derivations of "what
// changed" were never compared against anything outside the product. The
// classifier table in `contribution-operation-lifecycle.test.ts` proves the
// rule over hand-built states; it cannot prove that real git produces those
// states, and it cannot catch a capture pipeline that hands the classifier the
// wrong pair.
//
// So the expected operation here is DERIVED, not written down. The test builds
// its own before and after mirrors with plain `fs` and diffs them with raw
// git. That is deliberately not `getDiffSinceCheckpoint` or any other product
// path: an oracle built from the code under test compares the implementation
// with itself, which is the beta.2 shape this project already paid for once,
// where a consumer was proven against a synthetic artifact it built itself.
//
// `.git` and `.viberevert` are excluded from the snapshots. Without that,
// session artifacts and git's own metadata contaminate the oracle and it starts
// reporting on VibeRevert instead of on the repository.
//
// =============================================================================
// The oracle has THREE arms, because a diff cannot see the index
// =============================================================================
//
//   1. The mirror diff reports the path: the operation must match its verdict.
//   2. The mirror diff is silent and the contribution has an entry: the change
//      was index-only, so the entry must be `modified` with an index facet and
//      no worktree transition.
//   3. The mirror diff is silent and the contribution has no entry: nothing to
//      check.
//
// Without arm 2 the oracle fails the correct `git rm --cached` row, where the
// file is untouched on disk and only the index moved.
//
// RENAME is the one verdict the oracle is NOT authoritative on. It runs with
// `-M`, so it detects content similarity between detached copies, while the
// product requires real index evidence for rename identity (locked decision
// 10). `PreparedMirrorDiffEntry` already records that a mirror's apparent
// rename "is a heuristic over detached copies rather than a fact any consumer
// could reproduce". So an oracle `R` admits either `renamed` or the honest
// `deleted` plus `added` pair, and each case additionally pins which one it
// expects from its own knowledge of whether it staged the move.

import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { createCheckpoint } from "../src/checkpoint.js";
import type { ContributionObject } from "../src/contribution.js";
import { captureContribution } from "../src/contribution.js";

const execFileAsync = promisify(execFile);

const SESSION_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CHECKPOINT_ID = "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ";

/** Never snapshotted: git's own state, and the product's own artifacts. */
const SNAPSHOT_EXCLUDED = new Set([".git", ".viberevert"]);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd, maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

// =============================================================================
// The independent oracle
// =============================================================================

type OracleVerdict = "added" | "modified" | "deleted" | "renamed";

/**
 * Copy the worktree into `destination` with plain `fs`, excluding metadata.
 *
 * `fs` rather than git, so the snapshot owes nothing to the product or to
 * git's view of what is tracked. An untracked file is part of the worktree and
 * belongs in the mirror.
 */
async function snapshotWorktree(repoRoot: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  await cp(repoRoot, destination, {
    recursive: true,
    filter: (source) => {
      const relative = source.slice(repoRoot.length).replace(/^[\\/]/, "");
      if (relative.length === 0) return true;
      const [first] = relative.split(/[\\/]/);
      return first === undefined || !SNAPSHOT_EXCLUDED.has(first);
    },
  });
}

/**
 * Raw `git diff --no-index --name-status -z -M` between two mirrors.
 *
 * Exit 1 is the `--no-index` contract for "differences found" and some git
 * builds answer 0 for `--name-status`, so both are accepted. Any other code
 * propagates.
 *
 * Output is NUL-separated `STATUS\0path\0`, with a rename spending three
 * fields: `R100\0source\0target\0`. Paths carry the mirror directory as a
 * prefix, which is stripped here so the result is repo-relative.
 */
/**
 * What the oracle saw: per-path lifecycle verdicts, and rename PAIRS kept
 * whole.
 *
 * Renames are not flattened into the per-path map, because an accepted rename
 * produces ONE contribution entry keyed on the new path, carrying
 * `previous_path`. A per-path check would then demand an entry for the source
 * alias that correctly does not exist. The pair is the unit of comparison.
 */
interface OracleResult {
  readonly verdicts: ReadonlyMap<string, OracleVerdict>;
  readonly renames: readonly { readonly source: string; readonly target: string }[];
}

async function oracleDiff(
  mirrorRoot: string,
  beforeDir: string,
  afterDir: string,
): Promise<OracleResult> {
  let stdout: string;
  try {
    stdout = await git(mirrorRoot, [
      "diff",
      "--no-index",
      "--name-status",
      "-z",
      "-M",
      "--",
      beforeDir,
      afterDir,
    ]);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code !== 1) throw err;
    stdout = String((err as { stdout?: unknown }).stdout ?? "");
  }

  const strip = (path: string): string =>
    path.startsWith(`${beforeDir}/`)
      ? path.slice(beforeDir.length + 1)
      : path.startsWith(`${afterDir}/`)
        ? path.slice(afterDir.length + 1)
        : path;

  const fields = stdout.split("\0").filter((f) => f.length > 0);
  const verdicts = new Map<string, OracleVerdict>();
  const renames: { readonly source: string; readonly target: string }[] = [];
  let i = 0;
  while (i < fields.length) {
    const token = fields[i];
    if (token === undefined) break;
    if (token.startsWith("R")) {
      const source = fields[i + 1];
      const target = fields[i + 2];
      if (source === undefined || target === undefined) {
        throw new Error(`oracleDiff: truncated rename record at field ${String(i)}`);
      }
      renames.push({ source: strip(source), target: strip(target) });
      i += 3;
      continue;
    }
    const path = fields[i + 1];
    if (path === undefined) {
      throw new Error(`oracleDiff: truncated record at field ${String(i)}`);
    }
    const verdict =
      token === "A" ? "added" : token === "D" ? "deleted" : token === "M" ? "modified" : undefined;
    if (verdict === undefined) {
      throw new Error(`oracleDiff: unhandled name-status token ${JSON.stringify(token)}`);
    }
    verdicts.set(strip(path), verdict);
    i += 2;
  }
  return { verdicts, renames };
}

// =============================================================================
// The scenario runner
// =============================================================================

interface Observed {
  readonly path: string;
  readonly operation: string;
  readonly facets: readonly string[];
  readonly beforeWorktree: string;
  readonly afterWorktree: string;
  readonly changeGroupId: string;
}

interface Scenario {
  readonly observed: ReadonlyMap<string, Observed>;
  readonly oracle: OracleResult;
}

/**
 * Arrange, snapshot, act, snapshot, capture, and return both views.
 *
 * `preSession` runs BEFORE the checkpoint and before the first snapshot, so a
 * dirty start is arranged honestly rather than by editing the before-mirror.
 */
async function runScenario(opts: {
  readonly committed: Readonly<Record<string, string>>;
  readonly preSession?: (repoRoot: string) => Promise<void>;
  readonly act: (repoRoot: string) => Promise<void>;
}): Promise<Scenario> {
  const tmp = await mkdtemp(join(tmpdir(), "viberevert-deletion-live-"));
  try {
    const repoRoot = join(tmp, "repo");
    const checkpointDir = join(tmp, "checkpoint");
    const mirrorRoot = join(tmp, "mirrors");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(mirrorRoot, { recursive: true });
    await git(repoRoot, ["init", "-b", "main"]);
    await git(repoRoot, ["config", "user.email", "test@example.com"]);
    await git(repoRoot, ["config", "user.name", "Test User"]);
    await git(repoRoot, ["config", "commit.gpgsign", "false"]);
    await git(repoRoot, ["config", "core.autocrlf", "false"]);
    await writeFile(join(repoRoot, ".gitignore"), ".viberevert/\n");
    for (const [rel, content] of Object.entries(opts.committed)) {
      const abs = join(repoRoot, ...rel.split("/"));
      await mkdir(join(abs, ".."), { recursive: true });
      await writeFile(abs, content);
    }
    await git(repoRoot, ["add", "-A"]);
    await git(repoRoot, ["commit", "-m", "initial"]);

    if (opts.preSession !== undefined) await opts.preSession(repoRoot);

    // Snapshot BEFORE the checkpoint, so the mirror is the session-start tree.
    await snapshotWorktree(repoRoot, join(mirrorRoot, "before"));
    await mkdir(checkpointDir, { recursive: true });
    await createCheckpoint({
      repoRoot,
      checkpointDir,
      rollbackExcludePatterns: [],
      sessionId: SESSION_ID,
    });

    await opts.act(repoRoot);

    await snapshotWorktree(repoRoot, join(mirrorRoot, "after"));

    const capture = await captureContribution(repoRoot, checkpointDir, {
      sessionId: SESSION_ID,
      checkpointId: CHECKPOINT_ID,
      additionalObservationPaths: [],
      storeObject: async (_object: ContributionObject) => {},
      publish: async (value) => value,
    });

    const observed = new Map<string, Observed>();
    for (const entry of capture.value.entries) {
      observed.set(entry.path, {
        path: entry.path,
        operation: entry.operation,
        facets: entry.facets,
        beforeWorktree: entry.before.worktree.kind,
        afterWorktree: entry.after.worktree.kind,
        changeGroupId: entry.change_group_id,
      });
    }
    return { observed, oracle: await oracleDiff(mirrorRoot, "before", "after") };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * The three-arm agreement check, applied to every path either side names.
 *
 * Returns nothing and asserts everything, so a case that forgets to call it
 * still fails its own explicit expectations rather than passing silently.
 */
function assertOracleAgreement(scenario: Scenario): void {
  // Arm 1, rename case, handled as PAIRS. The oracle sees content similarity
  // between detached copies; the product requires index evidence. Two answers
  // are admissible, and each case pins which one it expects:
  //
  //   accepted  -> ONE entry at the target, `renamed`, carrying previous_path,
  //                and NO entry of its own at the source;
  //   refused   -> `deleted` at the source and `added` at the target.
  //
  // Demanding an entry per oracle-named path would fail the accepted case,
  // because the rename pair is one change group with one entry.
  const renamed = new Set<string>();
  for (const { source, target } of scenario.oracle.renames) {
    renamed.add(source);
    renamed.add(target);
    const sourceEntry = scenario.observed.get(source);
    const targetEntry = scenario.observed.get(target);
    const accepted = targetEntry?.operation === "renamed" && sourceEntry === undefined;
    const refused = sourceEntry?.operation === "deleted" && targetEntry?.operation === "added";
    expect(
      accepted || refused,
      `${source} -> ${target}: an oracle rename admits either one 'renamed' entry at the target, or 'deleted' at the source plus 'added' at the target. Got source=${String(sourceEntry?.operation)} target=${String(targetEntry?.operation)}.`,
    ).toBe(true);
  }

  const paths = new Set<string>([...scenario.observed.keys(), ...scenario.oracle.verdicts.keys()]);
  for (const path of paths) {
    if (renamed.has(path)) continue; // settled above, as a pair
    const entry = scenario.observed.get(path);
    const verdict = scenario.oracle.verdicts.get(path);

    if (verdict !== undefined) {
      // Arm 1. The mirrors moved, so the lifecycle verdict is authoritative.
      expect(
        entry,
        `${path}: the oracle reports ${verdict}, so the contribution must name it`,
      ).toBeDefined();
      if (entry === undefined) continue;
      expect(
        entry.operation,
        `${path}: raw git says ${verdict}; the contribution says ${entry.operation}`,
      ).toBe(verdict);
      continue;
    }

    // Arm 2. The mirrors are identical, so any entry must be index-only.
    if (entry === undefined) continue; // Arm 3: nothing to check.
    expect(
      entry.operation,
      `${path}: the mirrors are identical, so the only honest operation is 'modified'`,
    ).toBe("modified");
    expect(entry.facets, `${path}: an index-only change must say so through a facet`).toContain(
      "index_changed",
    );
    expect(
      entry.beforeWorktree === entry.afterWorktree,
      `${path}: the mirrors are identical, so worktree presence cannot have changed`,
    ).toBe(true);
  }
}

// =============================================================================
// Clean-start cases
// =============================================================================

describe("deletions, against real git", () => {
  it("an UNSTAGED deletion is 'deleted'", async () => {
    // THE DEFECT, end to end. `rm` leaves the index holding the HEAD blob, and
    // the old union predicate read that as "still present".
    const scenario = await runScenario({
      committed: { "src/keep.txt": "keep\n", "src/gone.txt": "gone\n" },
      act: async (repoRoot) => {
        await rm(join(repoRoot, "src", "gone.txt"));
      },
    });
    expect(scenario.oracle.verdicts.get("src/gone.txt")).toBe("deleted");
    const entry = scenario.observed.get("src/gone.txt");
    expect(entry?.operation).toBe("deleted");
    expect(entry?.beforeWorktree).toBe("regular");
    expect(entry?.afterWorktree).toBe("absent");
    assertOracleAgreement(scenario);
  });

  it("a deletion staged with `git add` is 'deleted'", async () => {
    const scenario = await runScenario({
      committed: { "src/gone.txt": "gone\n" },
      act: async (repoRoot) => {
        await rm(join(repoRoot, "src", "gone.txt"));
        await git(repoRoot, ["add", "src/gone.txt"]);
      },
    });
    expect(scenario.observed.get("src/gone.txt")?.operation).toBe("deleted");
    assertOracleAgreement(scenario);
  });

  it("a deletion staged with `git rm` is 'deleted'", async () => {
    const scenario = await runScenario({
      committed: { "src/gone.txt": "gone\n" },
      act: async (repoRoot) => {
        await git(repoRoot, ["rm", "-q", "src/gone.txt"]);
      },
    });
    expect(scenario.observed.get("src/gone.txt")?.operation).toBe("deleted");
    assertOracleAgreement(scenario);
  });

  it("`git rm --cached` is NOT a deletion: the file is still on disk", async () => {
    // The over-fix guard. Narrowing lifecycle to the worktree must not turn an
    // index-only change into a deletion of a file that is plainly still there.
    const scenario = await runScenario({
      committed: { "src/stays.txt": "stays\n" },
      act: async (repoRoot) => {
        await git(repoRoot, ["rm", "-q", "--cached", "src/stays.txt"]);
      },
    });
    expect(scenario.oracle.verdicts.has("src/stays.txt")).toBe(false);
    const entry = scenario.observed.get("src/stays.txt");
    expect(entry?.operation).toBe("modified");
    expect(entry?.facets).toContain("index_changed");
    assertOracleAgreement(scenario);
  });

  it("an ordinary modification stays 'modified' with an attributable facet", async () => {
    const scenario = await runScenario({
      committed: { "src/edit.txt": "before\n" },
      act: async (repoRoot) => {
        await writeFile(join(repoRoot, "src", "edit.txt"), "after\n");
      },
    });
    expect(scenario.oracle.verdicts.get("src/edit.txt")).toBe("modified");
    const entry = scenario.observed.get("src/edit.txt");
    expect(entry?.operation).toBe("modified");
    expect(entry?.facets).toContain("content_changed");
    assertOracleAgreement(scenario);
  });

  it("a new untracked file is 'added'", async () => {
    const scenario = await runScenario({
      committed: { "src/keep.txt": "keep\n" },
      act: async (repoRoot) => {
        await writeFile(join(repoRoot, "src", "new.txt"), "new\n");
      },
    });
    expect(scenario.oracle.verdicts.get("src/new.txt")).toBe("added");
    expect(scenario.observed.get("src/new.txt")?.operation).toBe("added");
    assertOracleAgreement(scenario);
  });

  it("a STAGED rename keeps its rename topology", async () => {
    const scenario = await runScenario({
      committed: { "src/old.txt": "the same bytes\n" },
      act: async (repoRoot) => {
        await git(repoRoot, ["mv", "src/old.txt", "src/new.txt"]);
      },
    });
    const entry = scenario.observed.get("src/new.txt");
    expect(entry?.operation).toBe("renamed");
    // One change group for the pair, which is what group-atomic recovery acts
    // on. The source alias does not get an entry of its own.
    expect(scenario.observed.has("src/old.txt")).toBe(false);
    assertOracleAgreement(scenario);
  });

  it("an UNSTAGED rename is a deletion plus an addition, in two groups", async () => {
    // Deliberate, and unchanged by this fix. Rename identity requires index
    // evidence, and an unstaged `mv` leaves the index naming the old path, so
    // `acceptRenameProposals` refuses the pair. Before the fix the source side
    // read as `modified`, which was the defect; it now reads as the deletion it
    // is, which is strictly more honest and more conservative for scope
    // authority.
    const scenario = await runScenario({
      committed: { "src/old.txt": "the same bytes\n" },
      act: async (repoRoot) => {
        await rename(join(repoRoot, "src", "old.txt"), join(repoRoot, "src", "new.txt"));
      },
    });
    expect(scenario.observed.get("src/old.txt")?.operation).toBe("deleted");
    expect(scenario.observed.get("src/new.txt")?.operation).toBe("added");
    const oldGroup = scenario.observed.get("src/old.txt")?.changeGroupId;
    const newGroup = scenario.observed.get("src/new.txt")?.changeGroupId;
    expect(oldGroup).toBeDefined();
    expect(newGroup).toBeDefined();
    expect(oldGroup).not.toBe(newGroup);
    assertOracleAgreement(scenario);
  });
});

// =============================================================================
// Dirty-start cases
//
// `check --since HEAD` cannot be the oracle here, and that is measured rather
// than assumed: for the recreate case below the final tree equals HEAD, so a
// HEAD comparison reports NO change while the session correctly reports one.
// The mirror oracle has no such blind spot, because its before side is the
// session-start tree rather than HEAD.
// =============================================================================

describe("deletions from a dirty start", () => {
  it("recreating a file deleted BEFORE the session is 'added'", async () => {
    const scenario = await runScenario({
      committed: { "src/restored.txt": "original\n" },
      preSession: async (repoRoot) => {
        await rm(join(repoRoot, "src", "restored.txt"));
      },
      act: async (repoRoot) => {
        await writeFile(join(repoRoot, "src", "restored.txt"), "original\n");
      },
    });
    // The oracle DERIVES this rather than taking the expectation on trust: the
    // before mirror has no file, the after mirror has one.
    expect(scenario.oracle.verdicts.get("src/restored.txt")).toBe("added");
    expect(scenario.observed.get("src/restored.txt")?.operation).toBe("added");
    assertOracleAgreement(scenario);
  });

  it("staging a deletion that predated the session is 'deleted'", async () => {
    // Worktree absent on BOTH sides, so the index is the only axis that can
    // testify. This is the one case where it decides lifecycle, and it is why
    // the schema's second lifecycle refine is nested under `modified` instead
    // of standing alone: a standalone rule would make this entry unwritable.
    const scenario = await runScenario({
      committed: { "src/gone.txt": "gone\n", "src/keep.txt": "keep\n" },
      preSession: async (repoRoot) => {
        await rm(join(repoRoot, "src", "gone.txt"));
      },
      act: async (repoRoot) => {
        await git(repoRoot, ["add", "src/gone.txt"]);
      },
    });
    const entry = scenario.observed.get("src/gone.txt");
    expect(entry?.operation).toBe("deleted");
    expect(entry?.beforeWorktree).toBe("absent");
    expect(entry?.afterWorktree).toBe("absent");
    expect(entry?.facets).toContain("index_changed");
    // Arm 2 territory: the mirrors never had the file, so the oracle is silent
    // and the index is the whole story.
    expect(scenario.oracle.verdicts.has("src/gone.txt")).toBe(false);
  });

  it("deleting a file that was already modified before the session is 'deleted'", async () => {
    const scenario = await runScenario({
      committed: { "src/churn.txt": "committed\n" },
      preSession: async (repoRoot) => {
        await writeFile(join(repoRoot, "src", "churn.txt"), "dirty before the session\n");
      },
      act: async (repoRoot) => {
        await rm(join(repoRoot, "src", "churn.txt"));
      },
    });
    expect(scenario.oracle.verdicts.get("src/churn.txt")).toBe("deleted");
    expect(scenario.observed.get("src/churn.txt")?.operation).toBe("deleted");
    assertOracleAgreement(scenario);
  });
});
