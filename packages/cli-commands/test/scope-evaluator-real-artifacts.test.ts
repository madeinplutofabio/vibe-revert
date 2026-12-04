// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 8: the evaluator against artifacts the REAL producers wrote.
//
// =============================================================================
// Why this file exists, and what it is guarding against
// =============================================================================
//
// `scope-evaluator.test.ts` is the exhaustive matrix, and every fixture in it
// is a typed value the test built. That is the `0.8.0-beta.2` defect shape:
// there, a consumer was proven against a synthetic artifact it built itself,
// and nothing asserted the real producer wrote the field the consumer
// required. Both selectors were advertised and always refused.
//
// So this file builds nothing. It runs the real `viberevert start`, edits
// files, runs the real `viberevert end`, then reads `session.json` and
// `contribution.json` off disk, parses them with the shipped schemas, and
// evaluates THOSE. Three things are proven that the matrix cannot:
//
//   1. the authority the evaluator judges against is the one `start` writes;
//   2. the change groups it judges are the ones `end` derives, including their
//      ids and their canonical order;
//   3. a finding's `affected_paths`, as real detectors emit them, attribute to
//      those real groups. If the attribution key were wrong, the evaluator
//      would return `unattributed_eligible_finding` here and nowhere else.
//
// It is deliberately ONE journey rather than a second matrix. The gate 13
// reference journey is step 16's, and duplicating it now would be two places
// to maintain one scenario.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
    protected:
      - .github/workflows/**
  limits:
    max_deletions: 0

project_policy:
  rules:
    - id: protect-ci
      priority: 10
      when:
        scope_classification:
          - protected
      decision: DENY
    - id: outside
      priority: 20
      when:
        scope_classification:
          - outside_scope
      decision: REQUIRE_APPROVAL
    - id: baseline
      when:
        match_all: true
      decision: ALLOW
`;

let tmpRoot: string;
let originalCwd: string;

async function git(args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: tmpRoot });
}

beforeEach(async () => {
  const parent = await mkdtemp(join(tmpdir(), "viberevert-evaluator-real-"));
  tmpRoot = join(parent, "repo");
  originalCwd = process.cwd();
  await mkdir(join(tmpRoot, "src"), { recursive: true });
  await mkdir(join(tmpRoot, "docs"), { recursive: true });
  await mkdir(join(tmpRoot, ".github", "workflows"), { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(tmpRoot, "docs", "guide.md"), "# guide\n");
  await writeFile(join(tmpRoot, ".github", "workflows", "ci.yml"), "name: ci\n");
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
  name: string,
): Promise<number> {
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const err: string[] = [];
  const exitCode = await cli.run([name], { stdin, stdout: sink([]), stderr: sink(err) });
  if (exitCode !== 0) {
    throw new Error(`${name} exited ${exitCode}: ${err.join("")}`);
  }
  return exitCode;
}

/** The whole journey, returning the evaluation of what was actually written. */
async function evaluateRealSession() {
  await run(StartCommand, "start");

  // An agent doing three things: one inside the envelope, one outside it, and
  // one in a protected area.
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 2;\n");
  await writeFile(join(tmpRoot, "docs", "guide.md"), "# guide\n\nmore\n");
  await writeFile(join(tmpRoot, ".github", "workflows", "ci.yml"), "name: ci\non: push\n");

  await run(EndCommand, "end");

  const { readdir } = await import("node:fs/promises");
  const sessions = (await readdir(join(tmpRoot, ".viberevert", "sessions"))).filter((e) =>
    e.startsWith("sess_"),
  );
  expect(sessions).toHaveLength(1);
  const sessionDir = join(tmpRoot, ".viberevert", "sessions", sessions[0] ?? "");

  // Parsed with the SHIPPED schemas, from the bytes the producers wrote.
  const state = SessionStateSchema.parse(
    JSON.parse(await readFile(join(sessionDir, "session.json"), "utf8")),
  );
  const contributionPath = state.contribution_path;
  expect(contributionPath).toBeDefined();
  const contribution = SessionContributionFileSchema.parse(
    JSON.parse(await readFile(join(tmpRoot, contributionPath ?? ""), "utf8")),
  );

  // Real findings over the real contribution, through the real projection the
  // command uses, so the paths are the ones detectors actually emit.
  const changedFiles = parseRawDiffToInputs(contributionToRawDiff(contribution));
  const runResult = runChecks(BUILTIN_CHECKS, {
    changedFiles,
    detectedFrameworks: [],
    configChecks: { secrets: true, dependencies: true, migrations: true, infra: true, tests: true },
  });

  const authority = state.authority_snapshot;
  expect(authority).toBeDefined();
  if (authority === undefined) throw new Error("no authority snapshot was written");

  return {
    contribution,
    authority,
    findings: runResult.raw_results.findings,
    evaluation: evaluateScope({
      contribution,
      authority,
      findings: runResult.raw_results,
    }),
  };
}

describe("the evaluator against what start and end actually wrote", () => {
  it("evaluates real artifacts without a single integrity failure", async () => {
    const { evaluation, findings, contribution } = await evaluateRealSession();
    // The assertion this file exists for. Real detector paths attributing to
    // real change groups is the claim the synthetic matrix cannot make, and a
    // wrong attribution key would surface here as
    // `unattributed_eligible_finding`.
    expect(evaluation.outcome).toBe("evaluated");
    // Non-vacuous: there were findings to attribute and groups to attribute
    // them to.
    expect(findings.length).toBeGreaterThan(0);
    expect(contribution.entries.length).toBe(3);
  });

  it("classifies the three real change groups correctly", async () => {
    const { evaluation } = await evaluateRealSession();
    if (evaluation.outcome !== "evaluated") throw new Error("expected an evaluation");
    const byPath = new Map(
      evaluation.result.groups.map((g) => [g.paths.map((p) => p.path).join(","), g]),
    );
    expect(byPath.get("src/a.ts")?.classification).toBe("within_scope");
    expect(byPath.get("docs/guide.md")?.classification).toBe("outside_scope");
    expect(byPath.get(".github/workflows/ci.yml")?.classification).toBe("protected");
  });

  it("marks exactly the two crossing groups as violation candidates", async () => {
    const { evaluation } = await evaluateRealSession();
    if (evaluation.outcome !== "evaluated") throw new Error("expected an evaluation");
    const candidates = evaluation.result.groups
      .filter((g) => g.scope_violation_candidate)
      .flatMap((g) => g.paths.map((p) => p.path))
      .sort();
    expect(candidates).toEqual([".github/workflows/ci.yml", "docs/guide.md"]);
  });

  it("names the real first-matched rule per group, with nothing undetermined", async () => {
    const { evaluation } = await evaluateRealSession();
    if (evaluation.outcome !== "evaluated") throw new Error("expected an evaluation");
    const rules = new Map(
      evaluation.result.groups.map((g) => [
        g.paths.map((p) => p.path).join(","),
        { first: g.first_matched_rule_id, undetermined: g.undetermined_by },
      ]),
    );
    // A scope IS bound here, so no rule is unevaluable and the first match is
    // the governing rule rather than a provisional one.
    expect(rules.get(".github/workflows/ci.yml")).toEqual({
      first: "project.protect-ci",
      undetermined: [],
    });
    expect(rules.get("docs/guide.md")).toEqual({ first: "project.outside", undetermined: [] });
    expect(rules.get("src/a.ts")).toEqual({ first: "project.baseline", undetermined: [] });
  });

  it("judges the authority the session was STARTED with, not live config", async () => {
    // The evaluator takes the snapshot it is handed and reads no configuration,
    // which is what the session-start record exists for. Proven by widening the
    // config on disk after `start` and seeing the verdict stand.
    await run(StartCommand, "start");
    await writeFile(join(tmpRoot, "docs", "guide.md"), "# guide\n\nmore\n");
    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      "version: 1\n\nsession_scope:\n  paths:\n    allowed:\n      - '**'\n",
    );
    await run(EndCommand, "end");

    const { readdir } = await import("node:fs/promises");
    const sessions = (await readdir(join(tmpRoot, ".viberevert", "sessions"))).filter((e) =>
      e.startsWith("sess_"),
    );
    const sessionDir = join(tmpRoot, ".viberevert", "sessions", sessions[0] ?? "");
    const state = SessionStateSchema.parse(
      JSON.parse(await readFile(join(sessionDir, "session.json"), "utf8")),
    );
    const contribution = SessionContributionFileSchema.parse(
      JSON.parse(await readFile(join(tmpRoot, state.contribution_path ?? ""), "utf8")),
    );
    const authority = state.authority_snapshot;
    if (authority === undefined) throw new Error("no authority snapshot was written");
    const out = evaluateScope({
      contribution,
      authority,
      findings: { kind: "raw", findings: [] },
    });
    if (out.outcome !== "evaluated") throw new Error("expected an evaluation");
    // Still outside scope, judged against `src/**` as bound at start, even
    // though live config now allows everything.
    expect(out.result.groups[0]?.classification).toBe("outside_scope");
    expect(authority.scope?.contract.paths.allowed).toEqual(["src/**"]);
  });
});
