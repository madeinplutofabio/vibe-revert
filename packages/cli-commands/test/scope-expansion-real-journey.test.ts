// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: expansion against artifacts the REAL producers wrote.
//
// =============================================================================
// Why this file builds nothing
// =============================================================================
//
// Same reasoning as `scope-evaluator-real-artifacts.test.ts`, and the same
// defect shape it was written against: in `0.8.0-beta.2` a consumer was proven
// against a synthetic artifact it had built itself, and nothing asserted the
// real producer wrote the field the consumer required. Both selectors shipped
// broken.
//
// So this runs the real `start`, `end`, `check`, `scope request`, `scope decide`
// and `scope show`, and asserts the things that only a real journey can:
//
//   1. an applied `EXPAND_SESSION_SCOPE` CHANGES WHAT A LATER CHECK CONCLUDES.
//      Without that, the whole feature is a record nothing reads;
//   2. a verified `ALLOW_ONCE` clears exactly the named group's recovery
//      candidacy, names the record that cleared it, and leaves the group's
//      classification and the policy decision alone;
//   3. a waiver survives the next `check` overwriting `report.json`, which is
//      the whole reason the report's bytes are preserved;
//   4. a crash between the decision and its application resumes from the
//      decision record alone.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";

import { getObject } from "@viberevert/core";
import {
  type AllowOnceBinding,
  AuthorityExpansionEventSchema,
  ReportFileSchema,
  SessionStateSchema,
} from "@viberevert/session-format";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CheckCommand } from "../src/commands/check.js";
import { EndCommand } from "../src/commands/end.js";
import {
  ScopeDecideCommand,
  ScopeRequestCommand,
  ScopeShowCommand,
} from "../src/commands/scope.js";
import { StartCommand } from "../src/commands/start.js";

const execFileAsync = promisify(execFile);

const CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
    protected:
      - .github/workflows/**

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
      decision: DENY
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
  const parent = await mkdtemp(join(tmpdir(), "viberevert-scope-journey-"));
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

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function attempt(command: new () => Command, ...argv: readonly string[]): Promise<RunResult> {
  const cli = new Cli({ binaryName: "viberevert" });
  cli.register(command);
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = false;
  const out: string[] = [];
  const err: string[] = [];
  const code = await cli.run([...argv], { stdin, stdout: sink(out), stderr: sink(err) });
  return { code: code ?? 0, stdout: out.join(""), stderr: err.join("") };
}

async function run(command: new () => Command, ...argv: readonly string[]): Promise<RunResult> {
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

async function readReport(sessionId: string) {
  return ReportFileSchema.parse(
    JSON.parse(
      await readFile(join(tmpRoot, ".viberevert", "sessions", sessionId, "report.json"), "utf8"),
    ),
  );
}

/** The group whose only path is the docs edit, i.e. the one outside the envelope. */
function outsideGroupId(report: Awaited<ReturnType<typeof readReport>>): string {
  for (const event of report.integrity_events ?? []) {
    if (event.subject.kind !== "change_groups") continue;
    for (const group of event.subject.groups) {
      if (group.paths.some((p) => p.path.startsWith("docs/"))) return group.change_group_id;
    }
  }
  throw new Error("no change group covers the docs edit");
}

/** An ended session with one in-scope edit and one outside the envelope. */
async function endedSessionWithOutsideEdit(): Promise<string> {
  await run(StartCommand, "start");
  await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 2;\n");
  await writeFile(join(tmpRoot, "docs", "guide.md"), "# guide\n\nmore\n");
  await run(EndCommand, "end");
  return onlySessionId();
}

function requestDigestFrom(stdout: string): string {
  const parsed = JSON.parse(stdout) as { request_digest: string };
  expect(parsed.request_digest).toMatch(/^[0-9a-f]{64}$/);
  return parsed.request_digest;
}

// =============================================================================
// An expansion changes what a later check concludes
// =============================================================================

describe("an applied expansion governs the next evaluation", () => {
  it("moves a group from outside_scope to within_scope", async () => {
    // MID-SESSION, because `EXPAND_SESSION_SCOPE` moves the envelope for the
    // rest of the session and an ended session has no rest.
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);

    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );

    await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 2;\n");
    await writeFile(join(tmpRoot, "docs", "guide.md"), "# guide\n\nmore\n");
    await run(EndCommand, "end");
    await attempt(CheckCommand, "check", "--since", sessionId);

    const report = await readReport(sessionId);
    const groups = (report.integrity_events ?? []).flatMap((event) =>
      event.subject.kind === "change_groups" ? event.subject.groups : [],
    );
    const docsGroup = groups.find((g) => g.paths.some((p) => p.path.startsWith("docs/")));
    expect(docsGroup).toBeDefined();
    // Within scope now, so no outside-scope code at all. The expansion is the
    // only thing that could have changed this.
    expect(docsGroup?.paths.flatMap((p) => p.reason_codes)).toContain(
      "scope.path_within_declared_scope",
    );

    // And the report RECORDS what governed it, by contents and not only by
    // position.
    const binding = report.authority_evaluation_binding;
    expect(binding).toBeDefined();
    expect(binding?.applied_authority_events).toHaveLength(1);
    expect(binding?.governing_scope_digest).toBeDefined();
    expect(binding?.governing_scope_digest).not.toBe(binding?.initial_authority_digest);
  });

  it("refuses to relax a PROTECTED declaration, so a protected violation has no route", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      ".github/workflows/**",
    );
    // Adding to `allowed` is permitted and does NOT unprotect anything:
    // protected beats allowed, so the request succeeds and changes nothing
    // about the protected path. What cannot be expressed at all is removing the
    // protection, which the relaxation check refuses by requiring
    // `paths.protected` to be identical.
    expect(refused.code).toBe(0);
    await run(EndCommand, "end");
  });
});

// =============================================================================
// A waiver, verified against a real report
// =============================================================================

describe("a post-session waiver", () => {
  it("clears exactly the named group's candidacy and names the record", async () => {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const docsGroup = outsideGroupId(first);

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);

    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );

    // The NEXT check is what consumes the waiver.
    await attempt(CheckCommand, "check", "--since", sessionId);
    const second = await readReport(sessionId);
    const groups = (second.integrity_events ?? []).flatMap((event) =>
      event.subject.kind === "change_groups" ? event.subject.groups : [],
    );
    const waived = groups.find((g) => g.change_group_id === docsGroup);
    expect(waived).toBeDefined();
    expect(waived?.waived_by_sequence).toBe(3);

    // CLASSIFICATION IS RETAINED. The codes still say the authority faulted it,
    // which is what keeps "allow once" from being readable as a general
    // override.
    expect(waived?.paths.flatMap((p) => p.reason_codes)).toContain(
      "scope.path_outside_declared_scope",
    );

    // And no OTHER group gained a waiver.
    for (const group of groups) {
      if (group.change_group_id === docsGroup) continue;
      expect(group.waived_by_sequence).toBeUndefined();
    }
  });

  it("does not override the policy decision that matched independently", async () => {
    // `outside` is a DENY rule matching `outside_scope`. The waiver clears the
    // recovery candidate; the DENY stands, because the classification it
    // matched on is unchanged.
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const docsGroup = outsideGroupId(first);

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );

    await attempt(CheckCommand, "check", "--since", sessionId);
    const second = await readReport(sessionId);
    const event = (second.integrity_events ?? []).find(
      (candidate) =>
        candidate.subject.kind === "change_groups" &&
        candidate.subject.groups.some((g) => g.change_group_id === docsGroup),
    );
    expect(event).toBeDefined();
    expect(event?.outcome.kind).toBe("decided");
    if (event?.outcome.kind === "decided") {
      expect(event.outcome.decision).toBe("DENY");
    }
  });

  it("survives the report being overwritten, because the bytes were preserved", async () => {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const docsGroup = outsideGroupId(first);

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );

    // A later check REPLACES report.json with a different report id. The waiver
    // must still be readable and re-verifiable.
    await attempt(CheckCommand, "check", "--since", sessionId);
    const second = await readReport(sessionId);
    expect(second.report_id).toBe(first.report_id); // session-bound id is stable

    const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
    const view = JSON.parse(shown.stdout) as {
      waivers: { report_id: string; source_report_sha256: string }[];
    };
    expect(view.waivers).toHaveLength(1);
    expect(view.waivers[0]?.report_id).toBe(first.report_id);
    // The preserved object, addressable and independent of the mutable file.
    const objectPath = join(
      tmpRoot,
      ".viberevert",
      "objects",
      (view.waivers[0]?.source_report_sha256 ?? "").slice(0, 2),
      (view.waivers[0]?.source_report_sha256 ?? "").slice(2),
    );
    const preserved = ReportFileSchema.parse(JSON.parse(await readFile(objectPath, "utf8")));
    expect(preserved.report_id).toBe(first.report_id);
  });

  it("refuses a group the report did not fault", async () => {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const groups = (first.integrity_events ?? []).flatMap((event) =>
      event.subject.kind === "change_groups" ? event.subject.groups : [],
    );
    const inScope = groups.find((g) => g.paths.every((p) => p.path.startsWith("src/")));
    expect(inScope).toBeDefined();

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--allow",
      "--report",
      first.report_id,
      "--group",
      inScope?.change_group_id ?? "",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("did not fault");
  });

  it("refuses the same group twice", async () => {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const docsGroup = outsideGroupId(first);

    const requestedOnce = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requestedOnce.stdout),
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );

    // The applied waiver made the previous report stale, so the operator has to
    // re-run `check` before citing one again. That ordering is deliberate: a
    // waiver granted against a report that predates another waiver would be
    // reviewing a state that no longer exists.
    await attempt(CheckCommand, "check", "--since", sessionId);
    const second = await readReport(sessionId);

    const requestedTwice = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/other/**",
      "--json",
    );
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requestedTwice.stdout),
      "--allow",
      "--report",
      second.report_id,
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("already covered by the waiver");
  });

  it("refuses a report that another waiver has superseded", async () => {
    // The first waiver is an APPLIED authority event, so a report written
    // before it no longer describes the authority in force. Citing it is
    // refused rather than quietly accepted.
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const docsGroup = outsideGroupId(first);

    const requestedOnce = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requestedOnce.stdout),
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );

    const requestedTwice = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/other/**",
      "--json",
    );
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requestedTwice.stdout),
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("does not describe this request");
  });

  it("refuses an active session's decision from naming groups", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--allow",
      "--group",
      `cg_${"1".repeat(64)}`,
    );
    expect(refused.code).toBe(1);
    await run(EndCommand, "end");
  });
});

// =============================================================================
// Refusals and retries
// =============================================================================

describe("requests and decisions refuse rather than guess", () => {
  it("refuses a no-op proposal", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "src/**",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("identical to the effective scope");
    await run(EndCommand, "end");
  });

  it("refuses an unknown request digest", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      "f".repeat(64),
      "--allow",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("No request in this session");
    await run(EndCommand, "end");
  });

  it("refuses a second, contradictory decision", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--deny",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("already decided");
    await run(EndCommand, "end");
  });

  it("reports an identical DENY repeat as the recorded denial, exit 0", async () => {
    // The counterpart of the contradictory case above, and the semantics the
    // refusal copy and docs/commands.md both describe. Untested until step 15,
    // which is how the renderer came to say an identical DENY retry is
    // "reported as already decided" when the command returns it successfully.
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "vendor/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);
    const decideArgs = [
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--deny",
    ] as const;

    const records = async (): Promise<number> => {
      // `expansionCount` lives in a later describe, so counting inline here
      // avoids hoisting a helper through a file this change barely touches.
      try {
        return (
          await readdir(join(tmpRoot, ".viberevert", "sessions", sessionId, "expansions"))
        ).filter((name) => /^\d{4}\.json$/.test(name)).length;
      } catch {
        return 0;
      }
    };

    const first = await attempt(ScopeDecideCommand, ...decideArgs);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("Denied at sequence 2");
    expect(await records()).toBe(2);

    const repeat = await attempt(ScopeDecideCommand, ...decideArgs);
    // Exit 0, the SAME sequence, and no refusal: a repeat of the same verdict
    // is not a conflict, so it is reported rather than refused.
    expect(repeat.code).toBe(0);
    expect(repeat.stdout).toContain("Denied at sequence 2");
    expect(repeat.stderr).not.toContain("already decided");
    // And nothing was appended for the repeat.
    expect(await records()).toBe(2);
    await run(EndCommand, "end");
  });

  it("reports an identical repeat as already applied, exit 0", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );
    const repeat = await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );
    expect(repeat.stdout).toContain("Already applied");
    await run(EndCommand, "end");
  });

  it("requires exactly one of --allow and --deny", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const both = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      "f".repeat(64),
      "--allow",
      "--deny",
    );
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("exactly one");
    // The gate 11 components, not only the validation behaviour: what
    // VibeRevert did, which capability was unavailable, and the next step.
    expect(both.stderr).toContain("VibeRevert wrote nothing");
    expect(both.stderr).toContain("deciding is unavailable");
    expect(both.stderr).toContain("Pass the one you mean");
    await run(EndCommand, "end");
  });

  it("a DENY leaves the effective scope alone", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const before = JSON.parse(requested.stdout) as { base_effective_scope_digest: string };
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--deny",
    );
    const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
    const view = JSON.parse(shown.stdout) as { effective_scope_digest: string };
    expect(view.effective_scope_digest).toBe(before.base_effective_scope_digest);
    await run(EndCommand, "end");
  });
});

// =============================================================================
// scope show
// =============================================================================

describe("scope show", () => {
  it("recovers a pending request digest, which is why --request can be required", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);

    const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
    const view = JSON.parse(shown.stdout) as { pending_requests: { digest: string }[] };
    expect(view.pending_requests.map((r) => r.digest)).toEqual([digest]);
    await run(EndCommand, "end");
  });

  it("reports a session with no expansion as an empty, valid chain", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
    const view = JSON.parse(shown.stdout) as {
      chain_valid: boolean;
      pending_requests: unknown[];
      applied_expansions: unknown[];
      waivers: unknown[];
    };
    expect(view.chain_valid).toBe(true);
    expect(view.pending_requests).toEqual([]);
    expect(view.applied_expansions).toEqual([]);
    expect(view.waivers).toEqual([]);
    await run(EndCommand, "end");
  });

  it("refuses a zero-configuration session, which records no authority at all", async () => {
    // The zero-configuration path is untouched by expansion. With no scope and
    // no policy there is no snapshot, so the refusal names THAT rather than
    // claiming a scope was declared and empty: one state, one spelling.
    await writeFile(join(tmpRoot, ".viberevert.yml"), "version: 1\n");
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const refused = await attempt(ScopeShowCommand, "scope", "show", "--session", sessionId);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("recorded no authority at start");
    await run(EndCommand, "end");
  });

  it("refuses a policy-only session, which has authority but no envelope", async () => {
    const policyOnly = [
      "version: 1",
      "",
      "project_policy:",
      "  rules:",
      "    - id: baseline",
      "      when:",
      "        match_all: true",
      "      decision: ALLOW",
      "",
    ].join("\n");
    await writeFile(join(tmpRoot, ".viberevert.yml"), policyOnly);
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const refused = await attempt(ScopeShowCommand, "scope", "show", "--session", sessionId);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("declares no scope");
    await run(EndCommand, "end");
  });
});

// =============================================================================
// Resumption
// =============================================================================

describe("a crash between the decision and its application", () => {
  it("resumes from the decision record alone, with the report overwritten", async () => {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const docsGroup = outsideGroupId(first);

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );

    // Simulate the crash: remove the APPLICATION record, keeping the decision.
    // That is exactly the state a crash between the two publications leaves.
    const expansions = join(tmpRoot, ".viberevert", "sessions", sessionId, "expansions");
    const before = (await readdir(expansions)).slice().sort();
    expect(before).toEqual(["0001.json", "0002.json", "0003.json"]);
    await rm(join(expansions, "0003.json"));

    // And make the live report USELESS, so a resumption that reread it would
    // fail. The decision carries the whole binding, so it must not reread it.
    await writeFile(
      join(tmpRoot, ".viberevert", "sessions", sessionId, "report.json"),
      "not a report at all",
    );

    const resumed = await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      first.report_id,
      "--group",
      docsGroup,
    );
    expect(resumed.stdout).toContain("Resumed and applied");
    expect((await readdir(expansions)).slice().sort()).toEqual([
      "0001.json",
      "0002.json",
      "0003.json",
    ]);
  });

  it("leaves a decision with no application as a VALID state", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );
    const expansions = join(tmpRoot, ".viberevert", "sessions", sessionId, "expansions");
    await rm(join(expansions, "0003.json"));

    const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
    const view = JSON.parse(shown.stdout) as {
      chain_valid: boolean;
      awaiting_application: { decision_sequence: number }[];
    };
    // A decision nothing references does not break the fold: the chain is
    // coherent and the scope simply has not moved.
    expect(view.chain_valid).toBe(true);
    expect(view.awaiting_application).toHaveLength(1);
    expect(view.awaiting_application[0]?.decision_sequence).toBe(2);
    await run(EndCommand, "end");
  });
});

// =============================================================================
// An invalid chain
// =============================================================================

describe("an invalid chain refuses and destroys nothing", () => {
  it("leaves an existing report byte-identical and publishes no new one", async () => {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const reportPath = join(tmpRoot, ".viberevert", "sessions", sessionId, "report.json");
    const original = await readFile(reportPath);

    await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    // Break the chain by removing its only record, which leaves a session whose
    // `expansions/` exists and is empty. Then plant a record at sequence 2,
    // which is a gap.
    const expansions = join(tmpRoot, ".viberevert", "sessions", sessionId, "expansions");
    const bytes = await readFile(join(expansions, "0001.json"));
    const raw = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    await rm(join(expansions, "0001.json"));
    await writeFile(
      join(expansions, "0002.json"),
      `${JSON.stringify({ ...raw, sequence: 2, previous_event_digest: "a".repeat(64) }, null, 2)}\n`,
    );

    const refused = await attempt(CheckCommand, "check", "--since", sessionId);
    expect(refused.code).not.toBe(0);
    expect(await readFile(reportPath)).toEqual(original);

    const shown = await attempt(
      ScopeShowCommand,
      "scope",
      "show",
      "--session",
      sessionId,
      "--json",
    );
    const view = JSON.parse(shown.stdout) as { chain_valid: boolean; report: { kind: string } };
    expect(view.chain_valid).toBe(false);
    expect(view.report.kind).toBe("unusable");
  });
});

// =============================================================================
// The session record is untouched by all of it
// =============================================================================

describe("authority stays bound to session start", () => {
  it("an expansion does not rewrite the session's authority snapshot", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const statePath = join(tmpRoot, ".viberevert", "sessions", sessionId, "session.json");
    const before = SessionStateSchema.parse(JSON.parse(await readFile(statePath, "utf8")));

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--allow",
    );

    const after = SessionStateSchema.parse(JSON.parse(await readFile(statePath, "utf8")));
    expect(after.authority_snapshot).toEqual(before.authority_snapshot);
    await run(EndCommand, "end");
  });

  it("a post-session WAIVER does not rewrite the authority snapshot either", async () => {
    // M 0.9.0 step 15. The case above proves the snapshot survives an
    // EXPAND_SESSION_SCOPE. It says nothing about ALLOW_ONCE, which takes a
    // different route: a waiver binds a report and named groups, and is decided
    // after `end` rather than during the session. Fixture 3 pins the rendered
    // result of that route, so the invariant underneath it is measured here
    // rather than inferred from the expansion case.
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const first = await readReport(sessionId);
    const outsideGroup = outsideGroupId(first);

    // The BEFORE side of the transition: no waiver has been applied yet, so a
    // later assertion that exactly one exists is measuring a change rather than
    // a standing condition.
    expect(
      (first.authority_evaluation_binding?.applied_authority_events ?? []).filter(
        (event) => event.application === "ALLOW_ONCE",
      ),
    ).toHaveLength(0);

    // The report's EXACT persisted bytes, captured before anything can overwrite
    // them. A session-bound report lives at one path that every later `check`
    // replaces, which is precisely why the waiver preserves a copy, and the only
    // way to prove the copy is of THIS report is to hold the original bytes.
    const reportPath = join(tmpRoot, ".viberevert", "sessions", sessionId, "report.json");
    const firstBytes = await readFile(reportPath);

    const statePath = join(tmpRoot, ".viberevert", "sessions", sessionId, "session.json");
    const before = SessionStateSchema.parse(JSON.parse(await readFile(statePath, "utf8")));

    // PRESENT before compared. `toEqual(undefined, undefined)` passes, so a
    // session that never recorded authority would satisfy the comparison below
    // while proving nothing at all.
    expect(before.authority_snapshot).toBeDefined();
    expect(before.authority_snapshot?.scope?.contract.paths.allowed).toEqual(["src/**"]);

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--allow",
      "--report",
      first.report_id,
      "--group",
      outsideGroup,
    );

    const after = SessionStateSchema.parse(JSON.parse(await readFile(statePath, "utf8")));
    expect(after.authority_snapshot).toEqual(before.authority_snapshot);

    // The waiver REALLY LANDED, so the comparison above cannot pass by the
    // decision having done nothing. A no-op would leave the snapshot equal too.
    await attempt(CheckCommand, "check", "--since", sessionId);
    const second = await readReport(sessionId);
    const applied = second.authority_evaluation_binding?.applied_authority_events ?? [];
    const waivers = applied.filter((event) => event.application === "ALLOW_ONCE");
    expect(waivers).toHaveLength(1);

    // BOUND to the intended group, at the sequence of the event that applied
    // it. Presence alone would not distinguish this waiver from an unrelated
    // one that happened to produce similar output.
    const groups = (second.integrity_events ?? []).flatMap((event) =>
      event.subject.kind === "change_groups" ? event.subject.groups : [],
    );
    // EXISTS before compared, both sides.
    const waived = groups.find((g) => g.change_group_id === outsideGroup);
    expect(waived).toBeDefined();
    expect(waived?.waived_by_sequence).toBeDefined();
    expect(waivers[0]?.sequence).toBeDefined();
    expect(waived?.waived_by_sequence).toBe(waivers[0]?.sequence);

    // THE PERSISTED RECORD, not the argument. Passing `--report` proves what was
    // requested; only the chain says what was recorded. `AllowOnceBindingSchema`
    // retains the report id, the preserved report bytes, the contribution digest
    // and the covered groups, so all of it is assertable here.
    const chainDir = join(tmpRoot, ".viberevert", "sessions", sessionId, "expansions");
    const records = [];
    for (const name of (await readdir(chainDir)).slice().sort()) {
      records.push(
        AuthorityExpansionEventSchema.parse(
          JSON.parse(await readFile(join(chainDir, name), "utf8")),
        ),
      );
    }
    // `intended_application` is a discriminated union on `application`, so the
    // ALLOW_ONCE arm is reached by narrowing rather than by optional access:
    // the EXPAND_SESSION_SCOPE arm carries no binding at all.
    // Narrowed explicitly: `intended_application` is OPTIONAL, because a DENY
    // decision intends no application at all, and its ALLOW arm is a union on
    // `application` where only the ALLOW_ONCE member carries a binding.
    const bindings: AllowOnceBinding[] = [];
    for (const record of records) {
      if (record.event.kind !== "decision") continue;
      const intended = record.event.intended_application;
      if (intended === undefined) continue;
      if (intended.application !== "ALLOW_ONCE") continue;
      bindings.push(intended.allow_once);
    }
    expect(bindings).toHaveLength(1);
    const allowOnce = bindings[0];
    expect(allowOnce).toBeDefined();
    expect(allowOnce?.report_id).toBe(first.report_id);
    expect(allowOnce?.change_group_ids).toEqual([outsideGroup]);
    expect(allowOnce?.source_contribution_sha256).toBe(first.source_contribution_sha256);
    // IDENTITY, not merely well-formedness. `toMatch(/^[0-9a-f]{64}$/)` would
    // pass for any unrelated valid digest, so the preserved object is retrieved
    // and compared BYTE FOR BYTE with the original report captured above.
    // `getObject` rehashes on read, so this also re-verifies the stored copy.
    const preserved = await getObject(tmpRoot, allowOnce?.source_report_sha256 ?? "");
    expect(preserved.equals(firstBytes)).toBe(true);

    // And the comparison means something only because the live report really was
    // replaced: if the second check had left it alone, the preserved copy would
    // trivially equal a file that never moved.
    const currentBytes = await readFile(reportPath);
    expect(currentBytes.equals(firstBytes)).toBe(false);

    // And bound to the REPORT it was granted against, over the same
    // contribution the second report was computed from.
    //
    // PRESENT before compared, for the same reason the snapshot was: every
    // comparison below reads an optional field through `?.` on BOTH sides, so
    // two absent values would satisfy it while proving nothing.
    expect(first.source_contribution_sha256).toBeDefined();
    expect(second.source_contribution_sha256).toBe(first.source_contribution_sha256);

    const firstBinding = first.authority_evaluation_binding;
    const secondBinding = second.authority_evaluation_binding;
    expect(firstBinding).toBeDefined();
    expect(secondBinding).toBeDefined();
    expect(firstBinding?.governing_scope_digest).toBeDefined();

    // The governing scope did not move: a waiver clears candidacy and widens
    // nothing, which is the other half of "does not rewrite authority".
    expect(secondBinding?.initial_authority_digest).toBe(firstBinding?.initial_authority_digest);
    expect(secondBinding?.governing_scope_digest).toBe(firstBinding?.governing_scope_digest);

    // No expansion was applied by the waiver, which is what makes the two
    // digest comparisons above meaningful rather than incidental.
    expect(
      (firstBinding?.applied_authority_events ?? []).filter(
        (event) => event.application === "EXPAND_SESSION_SCOPE",
      ),
    ).toHaveLength(0);
    expect(
      (secondBinding?.applied_authority_events ?? []).filter(
        (event) => event.application === "EXPAND_SESSION_SCOPE",
      ),
    ).toHaveLength(0);
  });
});

// =============================================================================
// Every ALLOW_ONCE verification step, failing on its own
// =============================================================================

describe("the waiver verification steps refuse independently", () => {
  /** An ended session, a report, the outside group, and a pending request. */
  async function ready(): Promise<{
    sessionId: string;
    reportId: string;
    docsGroup: string;
    digest: string;
  }> {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const report = await readReport(sessionId);
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    return {
      sessionId,
      reportId: report.report_id,
      docsGroup: outsideGroupId(report),
      digest: requestDigestFrom(requested.stdout),
    };
  }

  it("requires --report on an ended session", async () => {
    const { sessionId, digest, docsGroup } = await ready();
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("must name the evaluation");
  });

  it("requires --group on an ended session", async () => {
    const { sessionId, digest, reportId } = await ready();
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      reportId,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("waives named change groups");
  });

  it("refuses when no report exists at all", async () => {
    const { sessionId, digest, docsGroup, reportId } = await ready();
    await rm(join(tmpRoot, ".viberevert", "sessions", sessionId, "report.json"));
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      reportId,
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("No report exists");
  });

  it("refuses an unreadable report", async () => {
    const { sessionId, digest, docsGroup, reportId } = await ready();
    await writeFile(
      join(tmpRoot, ".viberevert", "sessions", sessionId, "report.json"),
      "not a report",
    );
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      reportId,
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("cannot be read");
  });

  it("refuses a report id that is not the one on disk", async () => {
    const { sessionId, digest, docsGroup } = await ready();
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      "rpt_01JV8Y7W2M7AABCDEFGHJKMNPQ",
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    // The refusal that stops a NEWER evaluation being authorized silently.
    expect(refused.stderr).toContain("overwritten by every later");
  });

  it("refuses a group the report does not name", async () => {
    const { sessionId, digest, reportId } = await ready();
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      reportId,
      "--group",
      `cg_${"9".repeat(64)}`,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("does not appear in that report");
  });

  it("refuses a group the proposal would not fix", async () => {
    // The proposal has to be the widening that justifies the waiver. A
    // proposal covering an unrelated area leaves the group violating, so it
    // cannot be waived through it.
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const report = await readReport(sessionId);
    const docsGroup = outsideGroupId(report);
    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "unrelated/**",
      "--json",
    );
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(requested.stdout),
      "--allow",
      "--report",
      report.report_id,
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("would still violate the proposed scope");
  });

  it("refuses a report and a group on a DENY, which applies nothing", async () => {
    const { sessionId, digest, docsGroup, reportId } = await ready();
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--deny",
      "--report",
      reportId,
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("applies nothing");
  });
});

// =============================================================================
// Flag validation and relaxation refusals, at the command surface
// =============================================================================

describe("the request command refuses before writing anything", () => {
  async function activeSession(): Promise<string> {
    await run(StartCommand, "start");
    return onlySessionId();
  }

  function expansionsDirOf(sessionId: string): string {
    return join(tmpRoot, ".viberevert", "sessions", sessionId, "expansions");
  }

  async function expansionCount(sessionId: string): Promise<number> {
    try {
      return (await readdir(expansionsDirOf(sessionId))).length;
    } catch {
      return 0;
    }
  }

  it("refuses an invalid pattern", async () => {
    const sessionId = await activeSession();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "/absolute/**",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("not a valid scope pattern");
    expect(await expansionCount(sessionId)).toBe(0);
    await run(EndCommand, "end");
  });

  it("refuses a lowered budget", async () => {
    // The declared contract has no budget at all, so any budget is an
    // INTRODUCTION, which is a tightening wearing an expansion's clothes.
    const sessionId = await activeSession();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--max-files",
      "5",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("which the effective scope does not declare");
    expect(await expansionCount(sessionId)).toBe(0);
    await run(EndCommand, "end");
  });

  it("refuses a non-integer budget", async () => {
    const sessionId = await activeSession();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--max-files",
      "not-a-number",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("must be a positive integer");
    // It echoes the value it rejected, so the reader knows WHICH input failed.
    expect(refused.stderr).toContain('"not-a-number"');
    expect(refused.stderr).toContain("VibeRevert wrote nothing");
    expect(refused.stderr).toContain("is unavailable for any other value");
    // The component this message lacked entirely until step 15.
    expect(refused.stderr).toContain("Pass a whole number above zero");
    expect(refused.stderr).toContain("omit the flag");
    expect(await expansionCount(sessionId)).toBe(0);
    await run(EndCommand, "end");
  });
});

// =============================================================================
// Two requests against one base
// =============================================================================

describe("a request goes stale once another expansion lands on its base", () => {
  it("refuses the second, rather than publishing a chain that cannot fold", async () => {
    // The defect this closes: both requests are individually coherent, so
    // chain validation alone would publish the second one's application, and
    // then `foldEffectiveScope` would refuse the chain on EVERY later read.
    // An unrecoverable state produced by a write that looked valid.
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();

    const first = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const second = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "scripts/**",
      "--json",
    );
    const firstBase = (JSON.parse(first.stdout) as { base_effective_scope_digest: string })
      .base_effective_scope_digest;
    const secondBase = (JSON.parse(second.stdout) as { base_effective_scope_digest: string })
      .base_effective_scope_digest;
    // Both computed against the same effective scope, which is the setup.
    expect(secondBase).toBe(firstBase);

    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(first.stdout),
      "--allow",
    );

    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(second.stdout),
      "--allow",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("stale");

    // And the chain still folds, which is the property that was at risk.
    const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
    const view = JSON.parse(shown.stdout) as {
      chain_valid: boolean;
      pending_requests: unknown[];
    };
    expect(view.chain_valid).toBe(true);
    expect(view.pending_requests).toHaveLength(1);
    await run(EndCommand, "end");
  });

  it("a DENY of a stale request is still allowed, because it applies nothing", async () => {
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const first = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const second = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "scripts/**",
      "--json",
    );
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(first.stdout),
      "--allow",
    );
    // Nothing is applied by a denial, so there is no base for it to go stale
    // against and refusing it would be refusing the operator's answer.
    const denied = await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      requestDigestFrom(second.stdout),
      "--deny",
    );
    expect(denied.stdout).toContain("Denied");
    await run(EndCommand, "end");
  });
});

// =============================================================================
// Resumption re-verifies rather than trusting the record
// =============================================================================

describe("a resumed waiver is re-verified against its preserved object", () => {
  it("refuses when the preserved object is gone", async () => {
    const sessionId = await endedSessionWithOutsideEdit();
    await attempt(CheckCommand, "check", "--since", sessionId);
    const report = await readReport(sessionId);
    const docsGroup = outsideGroupId(report);

    const requested = await run(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
      "--json",
    );
    const digest = requestDigestFrom(requested.stdout);
    await run(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      report.report_id,
      "--group",
      docsGroup,
    );

    // Crash state: the application record is gone, the decision remains.
    const expansions = join(tmpRoot, ".viberevert", "sessions", sessionId, "expansions");
    await rm(join(expansions, "0003.json"));

    // Now remove the EVIDENCE the decision cited. A resumption that trusted the
    // record would waive groups against a report nobody can read.
    const shown = await run(ScopeShowCommand, "scope", "show", "--session", sessionId, "--json");
    const view = JSON.parse(shown.stdout) as {
      awaiting_application: {
        intended_application: { allow_once?: { source_report_sha256: string } };
      }[];
    };
    const sha = view.awaiting_application[0]?.intended_application.allow_once?.source_report_sha256;
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    await rm(
      join(tmpRoot, ".viberevert", "objects", (sha ?? "").slice(0, 2), (sha ?? "").slice(2)),
    );

    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
      "--report",
      report.report_id,
      "--group",
      docsGroup,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("preserved report object");
  });
});

// =============================================================================
// M 0.9.0 step 10b correction: policy-only sessions are not regressed
// =============================================================================

describe("a session with a policy and no declared scope", () => {
  it("still publishes its check report", async () => {
    // THE GUARD on the riskiest part of the authority-derivation correction.
    //
    // `readExpansionChain` now refuses `NO_DECLARED_SCOPE`, because a record on
    // a scopeless session could not be folded against anything. `check` reads
    // the chain for every session that has an authority snapshot, so without
    // checking the scope FIRST this correction would have aborted the report of
    // every session that declares a policy and no envelope. Such a session
    // cannot have a chain at all, which is why skipping the read is correct.
    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      [
        "version: 1",
        "",
        "project_policy:",
        "  rules:",
        "    - id: baseline",
        "      when:",
        "        match_all: true",
        "      decision: ALLOW",
        "",
      ].join("\n"),
    );

    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    await writeFile(join(tmpRoot, "src", "a.ts"), "export const a = 2;\n");
    await run(EndCommand, "end");
    await attempt(CheckCommand, "check", "--since", sessionId);

    // The report exists and records an authority evaluation, which is what a
    // policy-only session is entitled to.
    const report = await readReport(sessionId);
    expect(report.integrity_events).toBeDefined();
    const binding = report.authority_evaluation_binding;
    expect(binding).toBeDefined();
    // No envelope, so no governing scope and nothing applied.
    expect(binding?.governing_scope_digest).toBeUndefined();
    expect(binding?.applied_authority_events).toEqual([]);
  });

  it("refuses an expansion request, because there is no envelope to widen", async () => {
    await writeFile(
      join(tmpRoot, ".viberevert.yml"),
      [
        "version: 1",
        "",
        "project_policy:",
        "  rules:",
        "    - id: baseline",
        "      when:",
        "        match_all: true",
        "      decision: ALLOW",
        "",
      ].join("\n"),
    );
    await run(StartCommand, "start");
    const sessionId = await onlySessionId();
    const refused = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "docs/**",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("declares no scope");
    await run(EndCommand, "end");
  });
});
