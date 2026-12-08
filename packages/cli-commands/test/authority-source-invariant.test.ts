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
import { EndCommand } from "../src/commands/end.js";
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
  command: typeof StartCommand | typeof CheckCommand | typeof EndCommand,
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
      "config_declared",
    ]) {
      expect(raw, forbidden).not.toContain(forbidden);
    }
  });
});

// =============================================================================
// Half three: a PERSISTED decision derives only from the snapshot and the
// evaluation (M 0.9.0 step 9)
// =============================================================================
//
// The two halves above prove the session path does not READ live
// configuration. Step 9 persists decisions, so the rule gets its stronger
// form: the artifact a run writes must be byte-identical whatever the live
// file now says.
//
// Each case runs `check` TWICE against the SAME ended session, changing only
// the config between runs. Same contribution, same authority, same findings,
// so the config is the only variable, and a fixed clock pins the one timestamp
// the events carry.
//
// `--since <session id>` is REQUIRED here, and finding that out was worth the
// trip: with no `--since` and no ACTIVE session, `check` defaults to a
// `git-ref HEAD~1` diff, which is an AD HOC check that evaluates no session at
// all. So an ended session is only evaluable by naming it, which is also where
// step 12's output and the gate 13 journey will have to go through.

/** The events a fresh `check` persisted, as exact JSON. */
async function persistedEvents(): Promise<string> {
  const reportPath = join(tmpRoot, ".viberevert", "sessions", await sessionId(), "report.json");
  const raw: unknown = JSON.parse(await readFile(reportPath, "utf8"));
  return JSON.stringify((raw as { integrity_events?: unknown }).integrity_events);
}

/** start, change one file inside the envelope and one outside it, end. */
async function runEndedSessionJourney(config: string): Promise<void> {
  await writeFile(join(tmpRoot, ".viberevert.yml"), config, "utf8");
  expect((await run(StartCommand, ["start"])).exitCode).toBe(0);
  await writeFile(join(tmpRoot, "src", "b.ts"), "export const b = 2;\n");
  await mkdir(join(tmpRoot, "docs"), { recursive: true });
  await writeFile(join(tmpRoot, "docs", "note.md"), "# note\n");
  expect((await run(EndCommand, ["end"])).exitCode).toBe(0);
}

describe("a persisted decision cannot come from live configuration", () => {
  const FIXED_NOW_VAR = "VIBEREVERT_TEST_FIXED_NOW";
  let previousNow: string | undefined;

  beforeEach(() => {
    // A fixed clock, so `evaluated_at` and `written_at` are comparable across
    // two runs. Without it the only difference between the two artifacts would
    // be a timestamp, and the assertion would have to ignore the very field
    // the wrapper refines.
    previousNow = process.env[FIXED_NOW_VAR];
    process.env[FIXED_NOW_VAR] = "2026-01-01T00:00:00Z";
  });

  afterEach(() => {
    if (previousNow === undefined) delete process.env[FIXED_NOW_VAR];
    else process.env[FIXED_NOW_VAR] = previousNow;
  });

  it("writes BYTE-IDENTICAL events after .viberevert.yml is deleted", async () => {
    await runEndedSessionJourney(AUTHORITY_CONFIG);
    const first = await run(CheckCommand, ["check", "--since", await sessionId()]);
    expect(first.exitCode, first.stderr).toBe(0);
    const before = await persistedEvents();
    // Non-vacuous: there are events, and they describe a real crossing.
    expect(before).toContain("change_groups");
    expect(before).toContain("scope.path_outside_declared_scope");

    await unlink(join(tmpRoot, ".viberevert.yml"));
    expect(existsSync(join(tmpRoot, ".viberevert.yml"))).toBe(false);
    const second = await run(CheckCommand, ["check", "--since", await sessionId()]);
    expect(second.exitCode, second.stderr).toBe(0);
    expect(await persistedEvents()).toBe(before);
  });

  it("writes BYTE-IDENTICAL events after the config is replaced with a WIDER one", async () => {
    // The direction a deletion cannot prove: a readable file that would have
    // produced a different verdict must not produce one, because the authority
    // was bound at start.
    await runEndedSessionJourney(AUTHORITY_CONFIG);
    const first = await run(CheckCommand, ["check", "--since", await sessionId()]);
    expect(first.exitCode, first.stderr).toBe(0);
    const before = await persistedEvents();
    // The widened config WOULD have changed this, which is what makes the
    // equality below meaningful rather than coincidental.
    expect(before).toContain("scope.path_outside_declared_scope");

    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      "version: 1\n\nsession_scope:\n  paths:\n    allowed:\n      - '**'\n",
      "utf8",
    );
    const second = await run(CheckCommand, ["check", "--since", await sessionId()]);
    expect(second.exitCode, second.stderr).toBe(0);
    expect(await persistedEvents()).toBe(before);
  });

  it("writes NO events for a zero-authority session, however the config now reads", async () => {
    // The absent-authority half, with teeth. `[]` means evaluated with no
    // subjects and absence means no bound authority, so a manufactured
    // authority would have to appear as a field that is not there at all.
    await runEndedSessionJourney("version: 1\n");
    await writeFile(join(tmpRoot, ".viberevert.yml"), AUTHORITY_CONFIG, "utf8");
    const checked = await run(CheckCommand, ["check", "--since", await sessionId()]);
    expect(checked.exitCode, checked.stderr).toBe(0);

    const reportPath = join(tmpRoot, ".viberevert", "sessions", await sessionId(), "report.json");
    const raw = await readFile(reportPath, "utf8");
    expect(raw).not.toContain("integrity_events");
    expect(ReportFileSchema.parse(JSON.parse(raw)).integrity_events).toBeUndefined();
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

  it("the ReportFile schema's authority-derived fields are EXACTLY the recorded set", () => {
    // REPLACED in M 0.9.0 step 9, in the commit that made the previous version
    // fail. It used to assert that the wrapper had NOWHERE to put an
    // authority-derived field, and its own comment said step 9 adding decisions
    // would fail it, as the prompt to re-derive the invariant rather than
    // discover later that it had been quietly outgrown.
    //
    // Deleting it would have removed the only structural guard on the wrapper.
    // Weakening it to ignore authority-ish names would have removed the guard
    // and kept the appearance of one. So it is now BIDIRECTIONAL over a
    // recorded set: exactly one authority-derived field exists, and a second
    // cannot appear without this test naming it.
    //
    // EXTENDED in M 0.9.0 step 10b, again in the commit that made the previous
    // version fail. `authority_evaluation_binding` is the second
    // authority-derived wrapper field, and it exists because
    // `integrity_events: []` is a valid state: authority was evaluated and had
    // no subjects, and without a wrapper-level binding that report could not
    // say what it was evaluated against.
    const AUTHORITY_DERIVED_WRAPPER_FIELDS = ["integrity_events", "authority_evaluation_binding"];
    const source = readSource("packages/session-format/src/schemas.ts");
    const start = source.indexOf("export const ReportFileSchema = z");
    const end = source.indexOf("export type ReportFile", start);
    const body = source.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    // `end` too: a -1 would silently truncate the slice and scan almost the
    // whole file, which would pass for the wrong reason.
    expect(end).toBeGreaterThan(start);

    // Forward: every recorded field is really there.
    for (const field of AUTHORITY_DERIVED_WRAPPER_FIELDS) {
      expect(body, field).toContain(`${field}:`);
    }
    // Backward: no OTHER authority-derived field is. The wrapper may not carry
    // a snapshot, a digest or an acceptance. Those belong to the session
    // record, and a copy here would be a second authority a reader could
    // believe.
    //
    // Matched as PATTERNS rather than bare substrings as of step 10b.
    // `governing_scope_digest` is a legitimate derived field, the digest of the
    // FOLDED scope this evaluation judged against, and a plain
    // `toContain("scope_digest")` would reject it. The negative lookbehind
    // keeps the guard exact: a COPY of the session record's `scope_digest`
    // still fails, which is the thing being forbidden.
    const FORBIDDEN_WRAPPER_FIELDS: readonly [string, RegExp][] = [
      ["authority_snapshot", /authority_snapshot/],
      ["scope_digest", /(?<!governing_)scope_digest/],
      ["policy_digest", /policy_digest/],
      ["acceptance", /acceptance/],
    ];
    for (const [name, pattern] of FORBIDDEN_WRAPPER_FIELDS) {
      expect(pattern.test(body), name).toBe(false);
    }
  });

  it("persisted events derive ONLY from the snapshot and the evaluation, by signature", () => {
    // The producer's parameter type, read from the source. A future parameter
    // carrying live configuration fails HERE rather than being caught in
    // review, which is the point of recording the set.
    const source = readSource("packages/cli-commands/src/authority-decision-producer.ts");
    const start = source.indexOf("export interface AuthorityDecisionInput {");
    const end = source.indexOf("\n}", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const members = source
      .slice(start, end)
      .split(/\r?\n/)
      .map((line) => /^\s*readonly (\w+)/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined)
      .sort();
    expect(members).toEqual(["authority", "binding", "evaluatedAt", "evaluation"]);
  });

  it("and by IMPORTS, because signature purity alone is not enough", () => {
    // A transitive configuration read would satisfy the signature assertion
    // above while breaking the rule. So the producer's direct imports are a
    // recorded allowlist: the session format for its schemas and digest, and
    // the evaluator for one type. No `node:*`, and nothing from
    // `@viberevert/core`, which is where `loadConfig` lives.
    const source = readSource("packages/cli-commands/src/authority-decision-producer.ts");
    const specifiers = [...source.matchAll(/from "([^"]+)";/g)]
      .map((match) => match[1])
      .filter((specifier): specifier is string => specifier !== undefined)
      .sort();
    expect(specifiers).toEqual(["./scope-evaluator.js", "@viberevert/session-format"]);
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
