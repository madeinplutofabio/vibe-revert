// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 11: the two policy commands, through the real CLI.
//
// The model itself is covered exhaustively in core's
// `policy-introspection.test.ts`. What this file proves is what only the
// command can: the labelling a reader sees, the strict exit codes, the refusal
// copy release gate 11 requires, and the JSON contract where every unknown is
// explicit rather than omitted.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";

import { REASON_CODES } from "@viberevert/session-format";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EndCommand } from "../src/commands/end.js";
import { PolicyExplainCommand, PolicyTestCommand } from "../src/commands/policy.js";
import { StartCommand } from "../src/commands/start.js";

const execFileAsync = promisify(execFile);

const BASE_CONFIG = [
  "version: 1",
  "",
  "session_scope:",
  "  paths:",
  "    allowed:",
  "      - src/**",
  "    protected:",
  "      - .github/workflows/**",
  "",
  "project_policy:",
  "  rules:",
  "    - id: protect-ci",
  "      priority: 10",
  "      when:",
  "        scope_classification:",
  "          - protected",
  "      decision: DENY",
  "    - id: baseline",
  "      when:",
  "        match_all: true",
  "      decision: ALLOW",
  "",
].join("\n");

let tmpRoot: string;
let originalCwd: string;

async function git(args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: tmpRoot });
}

beforeEach(async () => {
  const parent = await mkdtemp(join(tmpdir(), "viberevert-policy-cmd-"));
  tmpRoot = join(parent, "repo");
  originalCwd = process.cwd();
  await mkdir(join(tmpRoot, "src"), { recursive: true });
  await mkdir(join(tmpRoot, ".github", "workflows"), { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(tmpRoot, ".github", "workflows", "ci.yml"), "name: ci\n");
  await writeFile(join(tmpRoot, ".viberevert.yml"), BASE_CONFIG);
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

async function attempt(
  command: new () => Command,
  ...argv: readonly string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const out: string[] = [];
  const err: string[] = [];
  const code = await cli.run([...argv], { stdin, stdout: sink(out), stderr: sink(err) });
  return { code: code ?? 0, stdout: out.join(""), stderr: err.join("") };
}

async function run(command: new () => Command, ...argv: readonly string[]) {
  const result = await attempt(command, ...argv);
  if (result.code !== 0) {
    throw new Error(`${argv.join(" ")} exited ${String(result.code)}: ${result.stderr}`);
  }
  return result;
}

async function onlySessionId(): Promise<string> {
  const entries = (await readdir(join(tmpRoot, ".viberevert", "sessions"))).filter((e) =>
    e.startsWith("sess_"),
  );
  expect(entries).toHaveLength(1);
  return entries[0] ?? "";
}

// =============================================================================
// explain
// =============================================================================

describe("policy explain", () => {
  it("labels the live sections by what they apply to", async () => {
    const out = await run(PolicyExplainCommand, "policy", "explain");
    expect(out.stdout).toContain("applies to ad-hoc checks now and to future sessions");
    expect(out.stdout).toContain("applies to future sessions");
    expect(out.stdout).toContain("project.protect-ci");
    expect(out.stdout).toContain("project.baseline");
  });

  it("says so plainly when no project policy is configured", async () => {
    await writeFile(join(tmpRoot, ".viberevert.yml"), "version: 1\n");
    const out = await run(PolicyExplainCommand, "policy", "explain");
    expect(out.stdout).toContain("no project policy configured");
    expect(out.code).toBe(0);
  });

  it("keeps the applicability wrapper in JSON even when the value is null", async () => {
    await writeFile(join(tmpRoot, ".viberevert.yml"), "version: 1\n");
    const out = await run(PolicyExplainCommand, "policy", "explain", "--json");
    const model = JSON.parse(out.stdout) as {
      live: { project_policy: { applies_to: string; value: unknown } };
      session: unknown;
    };
    expect(model.live.project_policy.applies_to).toBe("future_sessions");
    expect(model.live.project_policy.value).toBeNull();
    expect(model.session).toBeNull();
  });

  it("shows a session's bound sections and says live config cannot change them", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const out = await run(PolicyExplainCommand, "policy", "explain", "--session", sessionId);
    expect(out.stdout).toContain("what this session is judged by");
    expect(out.stdout).toContain("Live configuration cannot change anything below this line.");
    expect(out.stdout).toContain("initial declared scope: declared");
    expect(out.stdout).toContain("expansions that moved it: none");
    await run(EndCommand, "end");
  });

  it("refuses a session that does not exist", async () => {
    const out = await attempt(
      PolicyExplainCommand,
      "policy",
      "explain",
      "--session",
      "sess_01JV8Y7W2M7AABCDEFGHJKMNPZ",
    );
    expect(out.code).not.toBe(0);
  });

  it("is config-isolated: the session sections survive a config rewrite byte-for-byte", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const before = await run(
      PolicyExplainCommand,
      "policy",
      "explain",
      "--session",
      sessionId,
      "--json",
    );

    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      ["version: 1", "", "risk:", "  block_on: low", ""].join("\n"),
    );
    const after = await run(
      PolicyExplainCommand,
      "policy",
      "explain",
      "--session",
      sessionId,
      "--json",
    );

    const b = JSON.parse(before.stdout) as { live: unknown; session: unknown };
    const a = JSON.parse(after.stdout) as { live: unknown; session: unknown };
    expect(JSON.stringify(a.session)).toBe(JSON.stringify(b.session));
    expect(JSON.stringify(a.live)).not.toBe(JSON.stringify(b.live));
    await run(EndCommand, "end");
  });
});

describe("policy explain --strict", () => {
  const CONFLICTING = [
    "version: 1",
    "",
    "project_policy:",
    "  rules:",
    "    - id: first",
    "      priority: 10",
    "      when:",
    "        paths:",
    "          - src/**",
    "      decision: DENY",
    "    - id: second",
    "      priority: 20",
    "      when:",
    "        paths:",
    "          - src/**",
    "      decision: ALLOW",
    "",
  ].join("\n");

  const REDUNDANT = [
    "version: 1",
    "",
    "project_policy:",
    "  rules:",
    "    - id: first",
    "      priority: 10",
    "      when:",
    "        paths:",
    "          - src/**",
    "      decision: DENY",
    "    - id: second",
    "      priority: 20",
    "      when:",
    "        paths:",
    "          - src/**",
    "      decision: DENY",
    "",
  ].join("\n");

  const UNREACHABLE = [
    "version: 1",
    "",
    "project_policy:",
    "  rules:",
    "    - id: catch-all",
    "      priority: 10",
    "      when:",
    "        match_all: true",
    "      decision: ALLOW",
    "    - id: later",
    "      priority: 20",
    "      when:",
    "        paths:",
    "          - src/**",
    "      decision: DENY",
    "",
  ].join("\n");

  it("fails a CONFLICTING rule", async () => {
    await writeFile(join(tmpRoot, ".viberevert.yml"), CONFLICTING);
    const out = await attempt(PolicyExplainCommand, "policy", "explain", "--strict");
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("current project policy");
    expect(out.stdout).toContain("CONFLICT");
  });

  it("fails an UNREACHABLE rule", async () => {
    await writeFile(join(tmpRoot, ".viberevert.yml"), UNREACHABLE);
    const out = await attempt(PolicyExplainCommand, "policy", "explain", "--strict");
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("UNREACHABLE");
  });

  it("PASSES a redundant rule, which is a note rather than a fault", async () => {
    // Temporary shadowing and kill-switch configurations are legitimate, so the
    // same predicate with the same decision warns and does not fail.
    await writeFile(join(tmpRoot, ".viberevert.yml"), REDUNDANT);
    const out = await attempt(PolicyExplainCommand, "policy", "explain", "--strict");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("same predicate and decision as");
  });

  it("exits 0 without --strict on the same conflicting policy", async () => {
    // The PARSER stays lenient. Strict is an opt-in introspection gate, not a
    // change to what `.viberevert.yml` accepts.
    await writeFile(join(tmpRoot, ".viberevert.yml"), CONFLICTING);
    const out = await attempt(PolicyExplainCommand, "policy", "explain");
    expect(out.code).toBe(0);
  });
});

// =============================================================================
// test
// =============================================================================

describe("policy test", () => {
  it("names the first match and its decision", async () => {
    const out = await run(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      ".github/workflows/ci.yml",
    );
    expect(out.stdout).toContain("Against the CURRENT project policy");
    expect(out.stdout).toContain("project.protect-ci");
    expect(out.stdout).toContain("DENY");
    expect(out.stdout).toContain("scope:        protected");
  });

  it("derives the classification rather than taking it from a flag", async () => {
    const inside = await run(PolicyTestCommand, "policy", "test", "--path", "src/a.ts");
    expect(inside.stdout).toContain("scope:        within_scope");
    const outside = await run(PolicyTestCommand, "policy", "test", "--path", "docs/guide.md");
    expect(outside.stdout).toContain("scope:        outside_scope");
  });

  it("matches a MULTI-PATH subject through any one of its paths", async () => {
    const out = await run(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      "src/a.ts",
      "--path",
      ".github/workflows/ci.yml",
    );
    // The worst alias governs, which is what makes a rename group testable.
    expect(out.stdout).toContain("project.protect-ci");
  });

  it("produces byte-identical JSON regardless of path order", async () => {
    const a = await run(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      "src/a.ts",
      "--path",
      ".github/workflows/ci.yml",
      "--json",
    );
    const b = await run(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      ".github/workflows/ci.yml",
      "--path",
      "src/a.ts",
      "--json",
    );
    expect(a.stdout).toBe(b.stdout);
  });

  it("serialises every unknown EXPLICITLY", async () => {
    // Omission must never be readable as "not matched".
    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      [
        "version: 1",
        "",
        "project_policy:",
        "  rules:",
        "    - id: payments",
        "      when:",
        "        paths:",
        "          - src/payments/**",
        "      decision: DENY",
        "",
      ].join("\n"),
    );
    const out = await run(PolicyTestCommand, "policy", "test", "--path", "src/a.ts", "--json");
    // Typed rather than `Record<string, unknown>`: an index signature makes
    // every dot access a TS4111 error, and the key names are the thing under
    // test, so spelling them in the type is also the assertion.
    const json = JSON.parse(out.stdout) as {
      first_matched_rule_id: string | null;
      provisional_decision: string | null;
      undetermined_by: readonly string[];
      classification: string | null;
      governing_rule_proven: boolean;
      subject: { risk: string | null };
    };
    // The KEY must be present, not merely falsy: omission must never be
    // readable as "not matched".
    expect(Object.keys(json)).toContain("first_matched_rule_id");
    expect(json.first_matched_rule_id).toBeNull();
    expect(json.provisional_decision).toBeNull();
    expect(json.undetermined_by).toEqual([]);
    // No scope is declared in this config, so classification is explicit null.
    expect(json.classification).toBeNull();
    expect(json.governing_rule_proven).toBe(false);
    expect(json.subject.risk).toBeNull();
  });

  it("reports unknown risk as not_evaluable and refuses to call the match proven", async () => {
    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      [
        "version: 1",
        "",
        "project_policy:",
        "  rules:",
        "    - id: high",
        "      priority: 10",
        "      when:",
        "        risk_at_or_above: high",
        "      decision: DENY",
        "    - id: baseline",
        "      priority: 20",
        "      when:",
        "        match_all: true",
        "      decision: ALLOW",
        "",
      ].join("\n"),
    );
    const unknown = await run(PolicyTestCommand, "policy", "test", "--path", "src/a.ts", "--json");
    const json = JSON.parse(unknown.stdout) as {
      undetermined_by: string[];
      governing_rule_proven: boolean;
      rules: { rule_id: string; fields: { field: string; verdict: string }[] }[];
    };
    expect(json.undetermined_by).toEqual(["project.high"]);
    expect(json.governing_rule_proven).toBe(false);
    expect(
      json.rules
        .find((r) => r.rule_id === "project.high")
        ?.fields.find((f) => f.field === "risk_at_or_above")?.verdict,
    ).toBe("not_evaluable");

    const human = await run(PolicyTestCommand, "policy", "test", "--path", "src/a.ts");
    expect(human.stdout).toContain("NO GOVERNING RULE IS PROVEN");
    expect(human.stdout).toContain("unknown (risk rules cannot be evaluated)");
  });

  it("treats --risk none as a KNOWN EMPTY stream, which is a definite answer", async () => {
    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      [
        "version: 1",
        "",
        "project_policy:",
        "  rules:",
        "    - id: high",
        "      priority: 10",
        "      when:",
        "        risk_at_or_above: high",
        "      decision: DENY",
        "    - id: baseline",
        "      priority: 20",
        "      when:",
        "        match_all: true",
        "      decision: ALLOW",
        "",
      ].join("\n"),
    );
    const out = await run(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      "src/a.ts",
      "--risk",
      "none",
      "--json",
    );
    const json = JSON.parse(out.stdout) as {
      undetermined_by: string[];
      first_matched_rule_id: string;
      governing_rule_proven: boolean;
      subject: { risk: string };
    };
    expect(json.undetermined_by).toEqual([]);
    expect(json.first_matched_rule_id).toBe("project.baseline");
    expect(json.governing_rule_proven).toBe(true);
    expect(json.subject.risk).toBe("none");
  });

  it("exits 0 for a not_evaluable result, which is a successful answer", async () => {
    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      [
        "version: 1",
        "",
        "project_policy:",
        "  rules:",
        "    - id: high",
        "      when:",
        "        risk_at_or_above: high",
        "      decision: DENY",
        "",
      ].join("\n"),
    );
    const out = await attempt(PolicyTestCommand, "policy", "test", "--path", "src/a.ts");
    expect(out.code).toBe(0);
  });

  it("refuses a duplicate path rather than silently deduping", async () => {
    const out = await attempt(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      "src/a.ts",
      "--path",
      "src/a.ts",
    );
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("more than once");
  });

  it("refuses a duplicate change type", async () => {
    const out = await attempt(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      "src/a.ts",
      "--change-type",
      "modified",
      "--change-type",
      "modified",
    );
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("more than once");
  });

  it("refuses an absolute or escaping path", async () => {
    for (const bad of ["/etc/passwd", "../outside.ts"]) {
      const out = await attempt(PolicyTestCommand, "policy", "test", "--path", bad);
      expect(out.code).toBe(1);
      expect(out.stderr).toContain("repository-relative");
    }
  });

  it("refuses an unknown change type and names the valid set", async () => {
    const out = await attempt(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      "src/a.ts",
      "--change-type",
      "mangled",
    );
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("added, deleted, modified, renamed");
  });

  it("refuses an unknown risk value", async () => {
    const out = await attempt(
      PolicyTestCommand,
      "policy",
      "test",
      "--path",
      "src/a.ts",
      "--risk",
      "catastrophic",
    );
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("none, low, medium, high or critical");
  });

  it("refuses with no --path at all", async () => {
    const out = await attempt(PolicyTestCommand, "policy", "test");
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("at least one --path");
  });

  it("refuses rather than inventing a decision when no policy is configured", async () => {
    await writeFile(join(tmpRoot, ".viberevert.yml"), "version: 1\n");
    const out = await attempt(PolicyTestCommand, "policy", "test", "--path", "src/a.ts");
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("invented no decision");
  });
});

// =============================================================================
// Gate 10: progressive disclosure
// =============================================================================

describe("the default human output discloses progressively", () => {
  // ## Why this asserts LITERAL registered strings (M 0.9.0 step 12 correction)
  //
  // The step-11 form matched `/\bscope\.[a-z_]+\b/` and required no hit. That
  // is a PREFIX pattern, and it would reject a legitimate output: a user may
  // name a policy rule `scope.my-own-rule`, the renderer prints the rule id
  // because the reader needs to know which of their rules decided, and the
  // test would fail on correct behavior.
  //
  // The invariant is narrower than the pattern implied: the renderer must
  // never emit the `reason_codes` field verbatim as SYSTEM copy. So the
  // assertion compares against the actual registered strings, on a fixture
  // whose rule ids are PROVEN disjoint from the registry. Without the
  // disjointness guard the test would still be ambiguous, because a user could
  // choose a rule id exactly equal to a reason code and a renderer printing
  // THAT is printing the user's own string.
  it("the fixture's rule ids are disjoint from the reason-code registry", () => {
    // Guards the assertion below rather than the product: if someone adds a
    // rule to BASE_CONFIG named after a reason code, the next test stops
    // meaning what it says, and this fails first with that explanation.
    const ruleIds = [...BASE_CONFIG.matchAll(/^\s*- id: (.+)$/gm)].map((m) => (m[1] ?? "").trim());
    expect(ruleIds.length).toBeGreaterThan(0);
    for (const id of ruleIds) {
      expect(
        REASON_CODES as readonly string[],
        `fixture rule id ${id} collides with a registered reason code, which makes the progressive-disclosure assertion ambiguous`,
      ).not.toContain(id);
    }
  });

  it("names no reason code, digest or expansion vocabulary", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const explain = await run(PolicyExplainCommand, "policy", "explain", "--session", sessionId);
    const test = await run(PolicyTestCommand, "policy", "test", "--path", "src/a.ts");
    for (const text of [explain.stdout, test.stdout]) {
      // Every registered code, by literal value. Derived from the registry so
      // a code added later is covered without editing this test.
      for (const code of REASON_CODES) {
        expect(text, `human output must not print the reason code ${code}`).not.toContain(code);
      }
      expect(text).not.toContain("reason_codes");
      expect(text).not.toContain("initial_authority_digest");
      expect(text).not.toContain("governing_scope_digest");
      expect(text).not.toContain("ALLOW_ONCE");
      expect(text).not.toContain("EXPAND_SESSION_SCOPE");
    }
    await run(EndCommand, "end");
  });
});
