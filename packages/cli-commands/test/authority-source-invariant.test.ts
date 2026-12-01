// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 4: the authority-source invariant. Roadmap release GATE 2.
//
// Sealed deliberately BEFORE the step 8 evaluator exists, so the evaluator
// cannot introduce a live-configuration fallback without a test objecting. An
// invariant written after the thing it constrains has to argue with working
// code; written before, it is a constraint the next increment is built inside.
//
// No production change. This file is entirely assertions about the code that
// step 7 landed.
//
// =============================================================================
// The rule is TWO-SIDED, and it is NOT a biconditional
// =============================================================================
//
// Both halves assert different things, and an earlier draft of the roadmap
// stated the rule as an absolute, "no decision path reads live configuration",
// which a test would have failed against correct code.
//
//   WITH an authority snapshot:
//     authoritative decisions use it, and the path does not reach `loadConfig`.
//
//   WITHOUT one:
//     legacy CHECK configuration may be loaded from live config, and that is
//     CORRECT. What must not happen is that an authoritative 0.9 scope or
//     project-policy decision is manufactured from it. The absence of recorded
//     authority means there is no authority to decide against, not that live
//     config may stand in for it.
//
// The second half is an assertion about what is NOT emitted, which is why it
// needs both a behavioural and a structural form: behaviour proves today's code
// does not do it, structure makes tomorrow's code unable to start.
//
// =============================================================================
// What this file can and cannot prove today
// =============================================================================
//
// Nothing produces a policy DECISION yet; step 9 does. So the "authoritative
// decisions use it" half is proven in the strongest form currently available:
// the session-bound path succeeds with `.viberevert.yml` DELETED, which means
// it cannot have read it. When decisions arrive, this file gains their cases
// rather than being rewritten.
//
// Sited in its own file rather than inside `commands/check.test.ts` as the plan
// said. That file is already 1041 lines about a different subject, and this
// invariant is cited by name in the roadmap, so it is easier to find and harder
// to weaken when it stands alone.

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ReportFileSchema, SessionStateSchema } from "@viberevert/session-format";
import { Cli } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CheckCommand } from "../src/commands/check.js";
import { StartCommand } from "../src/commands/start.js";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");

const AUTHORITY_CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
    protected:
      - .env

project_policy:
  rules:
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
  const parent = await mkdtemp(join(tmpdir(), "viberevert-authority-source-"));
  tmpRoot = join(parent, "repo");
  originalCwd = process.cwd();
  await mkdir(tmpRoot, { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  await mkdir(join(tmpRoot, "src"), { recursive: true });
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 1;\n");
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
  command: typeof StartCommand | typeof CheckCommand,
  argv: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const exitCode = await cli.run([...argv], {
    stdin,
    stdout: sink(out),
    stderr: sink(err),
  });
  return { exitCode, stdout: out.join(""), stderr: err.join("") };
}

async function sessionId(): Promise<string> {
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(join(tmpRoot, ".viberevert", "sessions"));
  const found = entries.filter((e) => e.startsWith("sess_"));
  if (found.length !== 1 || found[0] === undefined) {
    throw new Error(`expected one session, saw ${JSON.stringify(entries)}`);
  }
  return found[0];
}

async function readSessionState(): Promise<unknown> {
  const path = join(tmpRoot, ".viberevert", "sessions", await sessionId(), "session.json");
  return JSON.parse(await readFile(path, "utf8"));
}

// =============================================================================
// Half one: WITH an authority snapshot, live configuration is not read
// =============================================================================

describe("with a bound authority, the session path does not read live config", () => {
  it("a session-bound check SUCCEEDS after .viberevert.yml is deleted", async () => {
    // The strongest available form of "never reads live configuration". If any
    // part of the session-bound path reached `loadConfig`, deleting the file
    // would surface as a ConfigNotFoundError rather than a clean run.
    //
    // `resolveRepoRoot` walks for `.git` OR `.viberevert.yml`, and `.git` is
    // present, so deleting the config does not break root resolution. That is
    // what makes this test about config reading and not about root discovery.
    await writeFile(join(tmpRoot, ".viberevert.yml"), AUTHORITY_CONFIG, "utf8");
    expect((await run(StartCommand, ["start"])).exitCode).toBe(0);

    const before = await readSessionState();
    await unlink(join(tmpRoot, ".viberevert.yml"));
    expect(existsSync(join(tmpRoot, ".viberevert.yml"))).toBe(false);

    await writeFile(join(tmpRoot, "src", "b.ts"), "export const b = 2;\n");
    const result = await run(CheckCommand, ["check"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("No .viberevert.yml");

    // And the record is untouched by the deletion.
    expect(await readSessionState()).toEqual(before);
  });

  it("a session-bound check succeeds after the config is replaced with a WIDER one", async () => {
    // The drift case from the other direction: a readable but different config
    // must not change the evaluation either, so this cannot pass merely because
    // the file was absent.
    await writeFile(join(tmpRoot, ".viberevert.yml"), AUTHORITY_CONFIG, "utf8");
    expect((await run(StartCommand, ["start"])).exitCode).toBe(0);
    const before = await readSessionState();

    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      "version: 1\n\nsession_scope:\n  paths:\n    allowed:\n      - '**'\n",
      "utf8",
    );
    await writeFile(join(tmpRoot, "src", "b.ts"), "export const b = 2;\n");
    const result = await run(CheckCommand, ["check"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await readSessionState()).toEqual(before);
  });

  it("an AD HOC check still reads live config, which is correct and not a violation", async () => {
    // The control that keeps the assertion above from being vacuous, and the
    // reason the invariant is two-sided rather than absolute: with no session
    // context there is no snapshot, so live check configuration is the only
    // source there is, and reading it is right.
    await writeFile(join(tmpRoot, ".viberevert.yml"), AUTHORITY_CONFIG, "utf8");
    await writeFile(join(tmpRoot, "src", "b.ts"), "export const b = 2;\n");
    const ok = await run(CheckCommand, ["check", "--since", "HEAD"]);
    expect(ok.exitCode, ok.stderr).toBe(0);

    await unlink(join(tmpRoot, ".viberevert.yml"));
    const refused = await run(CheckCommand, ["check", "--since", "HEAD"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("No .viberevert.yml");
  });
});

// =============================================================================
// Half two: WITHOUT one, no authority is manufactured
// =============================================================================

describe("without a bound authority, none is manufactured from live config", () => {
  it("a zero-authority session stays zero-authority after the config gains both keys", async () => {
    // The half that actually matters, and it is an assertion about what is NOT
    // emitted. A session started with no scope and no policy must not acquire
    // either from a file edited afterwards, however that file now reads.
    await writeFile(join(tmpRoot, ".viberevert.yml"), "version: 1\n", "utf8");
    expect((await run(StartCommand, ["start"])).exitCode).toBe(0);

    const path = join(tmpRoot, ".viberevert", "sessions", await sessionId(), "session.json");
    const bytesBefore = await readFile(path, "utf8");
    expect(SessionStateSchema.parse(JSON.parse(bytesBefore)).authority_snapshot).toBeUndefined();

    await writeFile(join(tmpRoot, ".viberevert.yml"), AUTHORITY_CONFIG, "utf8");
    await writeFile(join(tmpRoot, "src", "b.ts"), "export const b = 2;\n");
    const result = await run(CheckCommand, ["check"]);
    expect(result.exitCode, result.stderr).toBe(0);

    const bytesAfter = await readFile(path, "utf8");
    expect(bytesAfter).toBe(bytesBefore);
    expect(bytesAfter).not.toContain("authority_snapshot");
  });

  it("the report it writes carries no authority, scope, policy or decision", async () => {
    // Where a manufactured authority would have to surface if it existed. The
    // next assertion proves the schema has nowhere to put one, so this is the
    // behavioural half of a structural fact.
    await writeFile(join(tmpRoot, ".viberevert.yml"), "version: 1\n", "utf8");
    expect((await run(StartCommand, ["start"])).exitCode).toBe(0);
    await writeFile(join(tmpRoot, ".viberevert.yml"), AUTHORITY_CONFIG, "utf8");
    await writeFile(join(tmpRoot, "src", "b.ts"), "export const b = 2;\n");
    expect((await run(CheckCommand, ["check"])).exitCode).toBe(0);

    const reportPath = join(tmpRoot, ".viberevert", "sessions", await sessionId(), "report.json");
    const raw = await readFile(reportPath, "utf8");
    const parsed = ReportFileSchema.parse(JSON.parse(raw));
    expect(parsed.report_id).toBe(await sessionId());
    for (const forbidden of [
      "authority_snapshot",
      "scope_digest",
      "policy_digest",
      "acceptance",
      "user_declared",
    ]) {
      expect(raw, forbidden).not.toContain(forbidden);
    }
  });
});

// =============================================================================
// The structural seal, which is what makes this worth landing before step 8
// =============================================================================

function readSource(relative: string): string {
  return readFileSync(join(REPO_ROOT, relative), "utf8");
}

describe("the structural seal against a live-config fallback", () => {
  const CHECK_TS = "packages/cli-commands/src/commands/check.ts";

  it("check.ts reaches loadConfig from exactly ONE call site", () => {
    // The tripwire. Step 8 adds an evaluator to this very file, and the easiest
    // wrong thing it could do is load live configuration for a session that has
    // a bound authority. A second call site is not forbidden forever; it is
    // forbidden SILENTLY. Adding one fails here and forces the decision to be
    // made deliberately, with this comment in front of whoever makes it.
    const source = readSource(CHECK_TS);
    const calls = source
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*"))
      .filter((line) => line.includes("loadConfig("));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("const liveConfig = await loadConfig(repoRoot)");
  });

  it("that one call site sits on the NO-SNAPSHOT branch", () => {
    // Asserted against the structure that makes it checkable: step 6 changed
    // `resolveChecksConfigForBase` to return `liveConfig` only on the branch
    // that loaded one, so a live read is visible in the return type rather than
    // buried in a closure.
    const source = readSource(CHECK_TS);
    const signature = source.indexOf("async function resolveChecksConfigForBase(");
    const snapshotBranch = source.indexOf("if (snapshot !== undefined) {", signature);
    const loadSite = source.indexOf("await loadConfig(repoRoot)", signature);
    expect(signature).toBeGreaterThan(-1);
    expect(snapshotBranch).toBeGreaterThan(signature);
    // The load happens AFTER the snapshot branch returns, so the snapshot path
    // cannot reach it.
    expect(loadSite).toBeGreaterThan(snapshotBranch);
  });

  it("the ReportFile schema has nowhere to put an authority-derived field", () => {
    // Belt for the behavioural assertion above: a manufactured authority could
    // not leak into machine output even by accident, because the schema is
    // strict and has no such key. When step 9 adds decisions to the report,
    // THIS TEST FAILS, which is the intended prompt to re-derive the invariant
    // rather than discover later that it was quietly outgrown.
    const source = readSource("packages/session-format/src/schemas.ts");
    const start = source.indexOf("export const ReportFileSchema = z");
    const end = source.indexOf("export type ReportFile", start);
    const body = source.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    // `end` too: a -1 would silently truncate the slice and scan almost the
    // whole file, which would pass for the wrong reason.
    expect(end).toBeGreaterThan(start);
    for (const forbidden of ["authority", "scope_digest", "policy_digest", "acceptance"]) {
      expect(body, forbidden).not.toContain(forbidden);
    }
  });

  it("no production module outside core resolves an authority snapshot", () => {
    // One producer, called from one place. A second resolver is how two
    // answers to "what was this session authorized to do" would appear, and the
    // whole release rests on there being one.
    const offenders: string[] = [];
    const seen: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === "dist") continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!full.endsWith(".ts")) continue;
        const rel = full
          .slice(REPO_ROOT.length + 1)
          .split("\\")
          .join("/");
        if (!rel.includes("/src/")) continue;
        const source = readFileSync(full, "utf8");
        if (!source.includes("resolveAuthoritySnapshot")) continue;
        seen.push(rel);
        const permitted =
          rel === "packages/core/src/authority-resolve.ts" ||
          rel === "packages/core/src/index.ts" ||
          rel === "packages/cli-commands/src/operations/start-session.ts";
        if (!permitted) offenders.push(rel);
      }
    };
    walk(join(REPO_ROOT, "packages"));
    expect(offenders).toEqual([]);
    // The positive control, and the reason this is not vacuous. An empty
    // `offenders` would also be produced by a walk that found nothing at all,
    // which is exactly how an earlier absence assertion in this milestone
    // passed against a path that existed under no outcome.
    expect([...seen].sort()).toEqual([
      "packages/cli-commands/src/operations/start-session.ts",
      "packages/core/src/authority-resolve.ts",
      "packages/core/src/index.ts",
    ]);
  });
});
