// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Using an expansion does not widen the NEXT session.
//
// M 0.9.0 step 15, closing the "explicit-only relaxation" row of the plan's
// test matrix, which had no coverage under any phrasing.
//
// =============================================================================
// The claim, and why nothing else establishes it
// =============================================================================
//
// The roadmap principle is that no amount of use alters future policy
// automatically. The journey tests prove an expansion does not rewrite the
// authority snapshot WITHIN its own session; that is a different claim. This one
// crosses a session boundary: after a session in which an expansion was
// requested, approved and applied, the next session's declared scope and
// resolved project policy must be exactly what the configuration says, not what
// the previous session ended up permitted to do.
//
// That is the difference between a tool that records authority and a tool that
// accumulates it. A product which quietly carried the widest envelope any past
// session reached would report less drift every time it was used, which is the
// opposite of the guarantee.
//
// =============================================================================
// The positive control is the load-bearing part
// =============================================================================
//
// A broken expansion that changed nothing would satisfy a naive version of this
// test trivially: of course the second session matches the config if the first
// session's scope never moved either. So the first session's effective scope is
// asserted to have CHANGED, by digest, before the second session is started.
// Without that assertion the whole file proves nothing.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";

import { type AuthoritySnapshot, SessionStateSchema } from "@viberevert/session-format";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EndCommand } from "../src/commands/end.js";
import {
  ScopeDecideCommand,
  ScopeRequestCommand,
  ScopeShowCommand,
} from "../src/commands/scope.js";
import { StartCommand } from "../src/commands/start.js";

const execFileAsync = promisify(execFile);

// Nontrivial on purpose: a positive envelope, a prohibition, a budget and two
// policy rules with distinct decisions. A contract with one `allowed` pattern
// could match the next session's by accident.
const CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
    protected:
      - vendor/**
  limits:
    max_files: 25

project_policy:
  rules:
    - id: protect-vendor
      priority: 10
      when:
        scope_classification:
          - protected
      decision: DENY
    - id: outside-needs-approval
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
  const parent = await mkdtemp(join(tmpdir(), "viberevert-explicitonly-"));
  tmpRoot = join(parent, "repo");
  originalCwd = process.cwd();
  await mkdir(join(tmpRoot, "src"), { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@test.test"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  await writeFile(join(tmpRoot, ".gitignore"), ".viberevert/\n");
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 1;\n");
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
  command: new () => Command,
  ...argv: readonly string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const out: string[] = [];
  const err: string[] = [];
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const code = await cli.run([...argv], { stdin, stdout: sink(out), stderr: sink(err) });
  return { code: code ?? 0, stdout: out.join(""), stderr: err.join("") };
}

const sessionsDir = () => join(tmpRoot, ".viberevert", "sessions");

async function sessionIds(): Promise<readonly string[]> {
  return (await readdir(sessionsDir())).filter((name) => name.startsWith("sess_")).sort();
}

/** The authority `start` recorded, parsed with the shipped schema. */
async function authorityOf(sessionId: string): Promise<AuthoritySnapshot> {
  const state = SessionStateSchema.parse(
    JSON.parse(await readFile(join(sessionsDir(), sessionId, "session.json"), "utf8")),
  );
  const authority = state.authority_snapshot;
  if (authority === undefined) throw new Error(`session ${sessionId} recorded no authority`);
  return authority;
}

async function effectiveScopeDigestOf(sessionId: string): Promise<string> {
  const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
  expect(shown.code).toBe(0);
  const view = JSON.parse(shown.stdout) as { effective_scope_digest?: string };
  const digest = view.effective_scope_digest;
  if (digest === undefined) throw new Error(`session ${sessionId} reports no effective scope`);
  return digest;
}

const configBytes = async (): Promise<string> =>
  createHash("sha256")
    .update(await readFile(join(tmpRoot, ".viberevert.yml")))
    .digest("hex");

describe("an applied expansion does not carry into the next session", () => {
  it("leaves the next session's declared scope and resolved policy exactly as configured", async () => {
    const configBefore = await configBytes();

    // ---- Session A: declare, expand, apply -------------------------------
    expect((await run(StartCommand, "start")).code).toBe(0);
    const [first] = await sessionIds();
    if (first === undefined) throw new Error("no session was started");

    const authorityA = await authorityOf(first);
    const declaredScopeDigest = authorityA.scope_digest;
    const declaredPolicyDigest = authorityA.policy_digest;
    // The fixture is only meaningful if BOTH axes were actually declared.
    expect(declaredScopeDigest).toBeDefined();
    expect(declaredPolicyDigest).toBeDefined();
    expect(authorityA.policy?.rules).toHaveLength(3);

    // The effective-scope digest and the contract digest are SEPARATE domains
    // over the same contract, measured: they are not equal and must not be
    // compared to each other. Each is compared only to its own counterpart.
    const beforeExpansion = await effectiveScopeDigestOf(first);
    expect(beforeExpansion).not.toBe(declaredScopeDigest);

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      first,
      "--allow",
      "docs/**",
      "--json",
    );
    expect(requested.code).toBe(0);
    const digest = (JSON.parse(requested.stdout) as { request_digest: string }).request_digest;

    const decided = await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      first,
      "--request",
      digest,
      "--allow",
    );
    expect(decided.code).toBe(0);
    expect(decided.stdout).toContain("Allowed and applied");

    // THE POSITIVE CONTROL. Without it, an expansion that silently did nothing
    // would make every assertion below pass for the wrong reason.
    //
    // Two attempts to neuter the expansion were both refused by the product
    // BEFORE this line ran: dropping the delta in `applyScopeDelta` is answered
    // with `no_delta`, and making the fold ignore applications breaks the
    // application record's verified resulting digest. So a silently-no-op
    // expansion that still reports success is not reachable today, and this
    // assertion is the guard for the day it becomes reachable.
    const afterExpansion = await effectiveScopeDigestOf(first);
    expect(afterExpansion).not.toBe(beforeExpansion);
    // Both are real digests, so the inequality is about the expansion and not
    // about one of them being absent.
    expect(beforeExpansion).toMatch(/^[0-9a-f]{64}$/);
    expect(afterExpansion).toMatch(/^[0-9a-f]{64}$/);

    await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 2;\n");
    expect((await run(EndCommand, "end")).code).toBe(0);

    // ---- Session B: a fresh session, same configuration -------------------
    expect((await run(StartCommand, "start")).code).toBe(0);
    const ids = await sessionIds();
    expect(ids).toHaveLength(2);
    const second = ids.find((id) => id !== first);
    if (second === undefined) throw new Error("no second session was started");

    const authorityB = await authorityOf(second);

    // The claim. B's scope is what the FILE says, not what A ended up allowed
    // to change: `docs/**` was permitted for A alone and is not inherited.
    expect(authorityB.scope_digest).toBe(declaredScopeDigest);
    expect(authorityB.scope?.contract).toEqual(authorityA.scope?.contract);
    expect(authorityB.scope?.contract.paths.allowed).toEqual(["src/**"]);
    expect(authorityB.scope?.contract.paths.allowed).not.toContain("docs/**");

    // And the resolved project policy is byte-for-byte the same resolution,
    // rule origins and priorities included, which is where a silently widened
    // decision would surface.
    expect(authorityB.policy_digest).toBe(declaredPolicyDigest);
    expect(authorityB.policy).toEqual(authorityA.policy);

    // B starts with no expansion of its own, so its effective scope is the
    // unexpanded envelope: the same value A had BEFORE its expansion, and not
    // the widened one. The chain does not carry across sessions either.
    const effectiveB = await effectiveScopeDigestOf(second);
    expect(effectiveB).toBe(beforeExpansion);
    expect(effectiveB).not.toBe(afterExpansion);

    // Nothing rewrote the configuration on the way through.
    expect(await configBytes()).toBe(configBefore);
    expect(await readFile(join(tmpRoot, ".viberevert.yml"), "utf8")).toBe(CONFIG);

    await run(EndCommand, "end");
  });
});
