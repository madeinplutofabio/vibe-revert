// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The COMPLETE refusal an operator reads when a real read-back verification
// rejects a real candidate.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Why a synthetic exception was not enough
// =============================================================================
//
// `scope-refusal-contract.test.ts` builds a `PublicationFailure` whose cause is
// a sentinel error, and proves the renderer shows the verifier's message at the
// `verification_rejected` stage. That is a true property of the renderer and it
// is blind to the defect that actually shipped here.
//
// The store's four verification messages each ended with "Nothing was
// published." The renderer shows the verifier's message verbatim at that stage,
// on the reasoning that VibeRevert wrote it and it names which check failed. So
// an ALLOW whose decision landed and whose application was rejected rendered, in
// one paragraph:
//
//   ... but this attempt did not publish its application.
//   ... The decision stands and the expansion has not taken effect.
//   ... Verification reported: ... Nothing was published.
//
// Every sentence the renderer owns was correct. The contradiction arrived
// through the interpolated diagnostic, from a message written in a package that
// cannot see the refusal carrying it. Only the assembled text shows it, and only
// with the real producer on the other end.
//
// =============================================================================
// What is real here and what is not
// =============================================================================
//
// Real: the repository, the session, the authority lock, the chain, the store,
// the publication primitive, the verifier, the refusal and the renderer.
//
// Faulted: `readFile` returns corrupted bytes for ONE temp, selected by the
// record it belongs to. The selector is the path of the application record's
// temp, not a call count: a count moves to a different read as soon as the
// number of reads changes, and would then certify nothing.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { promisify } from "node:util";
import { Cli, type Command } from "clipanion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Corrupt the read-back of the temp belonging to this record, when set. */
const corrupt = { forRecord: null as string | null };

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (target: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
      const asText = typeof target === "string" ? target : String(target);
      if (
        corrupt.forRecord !== null &&
        asText.includes(`${corrupt.forRecord}.tmp.`) &&
        rest.length === 0
      ) {
        // Different bytes, same length class: enough for the FIRST read-back
        // check, which compares the candidate against what was written.
        return Buffer.from("{}\n", "utf8");
      }
      return await (actual.readFile as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    },
  };
});

const { expansionsDir } = await import("@viberevert/core");
const { ScopeDecideCommand, ScopeRequestCommand } = await import("../src/commands/scope.js");
const { StartCommand } = await import("../src/commands/start.js");

const execFileAsync = promisify(execFile);

const CONFIG = `version: 1

session_scope:
  paths:
    allowed:
      - src/**
`;

let tmpRoot: string;
let originalCwd: string;

async function git(args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: tmpRoot });
}

beforeEach(async () => {
  corrupt.forRecord = null;
  const parent = await mkdtemp(join(tmpdir(), "viberevert-verifylive-"));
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
  corrupt.forRecord = null;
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
  const out: string[] = [];
  const err: string[] = [];
  const code = await cli.run([...argv], {
    stdin: process.stdin,
    stdout: sink(out),
    stderr: sink(err),
  });
  return { code: code ?? 0, stdout: out.join(""), stderr: err.join("") };
}

async function records(sessionId: string): Promise<readonly string[]> {
  try {
    return (await readdir(expansionsDir(tmpRoot, sessionId)))
      .filter((name) => /^\d{4}\.json$/.test(name))
      .sort();
  } catch {
    return [];
  }
}

describe("a real read-back rejection inside an ALLOW", () => {
  it("renders one consistent account, with no unscoped publication claim", async () => {
    const started = await attempt(StartCommand, "start");
    expect(started.code).toBe(0);
    const sessionId = (await readdir(join(tmpRoot, ".viberevert", "sessions"))).filter((name) =>
      name.startsWith("sess_"),
    )[0] as string;

    const made = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "vendor/**",
      "--json",
    );
    expect(made.code).toBe(0);
    const digest = (JSON.parse(made.stdout) as { request_digest: string }).request_digest;

    // 0001 is the request, 0002 the decision, 0003 the application. Only the
    // application's candidate is corrupted, so the decision publishes for real
    // and the refusal has a durable record to report.
    corrupt.forRecord = "0003.json";

    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );

    expect(refused.code).toBe(1);
    const copy = refused.stderr;

    // The real producer ran: this is the store's own first read-back check.
    expect(copy).toContain("does not match the bytes written");
    expect(copy).toContain("Verification reported:");

    // THE REGRESSION. An unscoped claim anywhere in the assembled text
    // contradicts the refusal that carries it.
    expect(copy).not.toContain("Nothing was published");
    expect(copy).toContain("This candidate record was not published");

    // And the account the operator reads is internally consistent.
    expect(copy).toContain("was recorded at sequence 2");
    expect(copy).toContain("but this attempt did not publish its application");
    expect(copy).toContain("The decision stands");
    expect(copy).toContain("Re-running is unlikely to differ");
    expect(copy).not.toContain("VibeRevert wrote nothing");

    // The disk agrees with the message: decision durable, application absent.
    expect(await records(sessionId)).toEqual(["0001.json", "0002.json"]);
  });

  it("resumes cleanly once the fault clears, publishing exactly one application", async () => {
    const started = await attempt(StartCommand, "start");
    expect(started.code).toBe(0);
    const sessionId = (await readdir(join(tmpRoot, ".viberevert", "sessions"))).filter((name) =>
      name.startsWith("sess_"),
    )[0] as string;
    const made = await attempt(
      ScopeRequestCommand,
      "scope",
      "request",
      "--session",
      sessionId,
      "--allow",
      "vendor/**",
      "--json",
    );
    const digest = (JSON.parse(made.stdout) as { request_digest: string }).request_digest;

    corrupt.forRecord = "0003.json";
    const refused = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );
    expect(refused.code).toBe(1);

    // The advice the refusal gave, followed literally.
    corrupt.forRecord = null;
    const resumed = await attempt(
      ScopeDecideCommand,
      "scope",
      "decide",
      "--session",
      sessionId,
      "--request",
      digest,
      "--allow",
    );
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain("Resumed and applied");
    expect(resumed.stdout).toContain("decision at sequence 2");
    expect(await records(sessionId)).toEqual(["0001.json", "0002.json", "0003.json"]);
  });
});
