// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The deletion in the `session-scope-crossed` golden, asserted by fact.
//
// M 0.9.0 step 12. The golden suite verifies those three files BYTE for byte,
// which proves the output is stable and says nothing about what it means. This
// file names the five facts the fixture exists to demonstrate, so a future
// regeneration that quietly drops the deletion fails here with a sentence a
// reader can act on rather than as an opaque byte diff.
//
// =============================================================================
// Why it drives its own lifecycle
// =============================================================================
//
// `runFixture` removes its temporary repository, so the CONTRIBUTION it wrote
// cannot be inspected afterwards, and the contribution's `operation` is the one
// fact the report only shows downstream of. So the same lifecycle runs here,
// seeded from the fixture's OWN `setup.json` and `diff.patch`. Reading the
// fixture rather than restating it is what keeps this file from drifting into
// testing a scenario the golden no longer contains.
//
// =============================================================================
// The orthogonal case this fixture carries
// =============================================================================
//
// `src/legacy.ts` sits INSIDE the declared scope, `src/**`, and is named by
// `deletion_denied`. Deleting it therefore violates a constraint of a scope it
// never left. That pair is the whole point: before the deletion classifier was
// corrected, an unstaged deletion was recorded as `modified`, so neither
// deletion constraint could fire and this fixture avoided deletions entirely.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

import {
  BEFORE_ALL_TIMEOUT_MS,
  CLI_BIN_ABS_PATH,
  ensureCliBuilt,
} from "../../../tests/fixtures/cli-build.js";
import { runCliInRepo } from "../../../tests/fixtures/harness.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FIXTURE_DIR = join(REPO_ROOT, "tests", "fixtures", "session-scope-crossed");

/** The path the session deletes, and the constraint that forbids it. */
const DELETED = "src/legacy.ts";

const TEST_TIMEOUT_MS = 120_000;

const FIXED_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test User",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00 +0000",
  GIT_COMMITTER_NAME: "Test User",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00 +0000",
};

async function git(repoRoot: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd: repoRoot, env: FIXED_GIT_ENV, windowsHide: true });
}

interface FixtureSetup {
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly session: {
    readonly scope: {
      readonly allowed?: readonly string[];
      readonly protected?: readonly string[];
      readonly deletion_denied?: readonly string[];
    };
    readonly intent?: string;
  };
}

interface Prepared {
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly cleanup: () => Promise<void>;
}

/** The fixture's own scope block, rendered as the config `check` will read. */
function scopeYaml(scope: FixtureSetup["session"]["scope"]): string {
  const lines = ["session_scope:"];
  const paths: readonly [string, readonly string[] | undefined][] = [
    ["allowed", scope.allowed],
    ["protected", scope.protected],
  ];
  const present = paths.filter((entry) => entry[1] !== undefined);
  if (present.length > 0) {
    lines.push("  paths:");
    for (const [field, patterns] of present) {
      lines.push(`    ${field}:`);
      for (const pattern of patterns ?? []) lines.push(`      - ${JSON.stringify(pattern)}`);
    }
  }
  if (scope.deletion_denied !== undefined) {
    lines.push("  limits:", "    deletion_denied:");
    for (const pattern of scope.deletion_denied) lines.push(`      - ${JSON.stringify(pattern)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Drive the fixture's own scenario, and keep the repository. */
async function prepare(): Promise<Prepared> {
  const setup = JSON.parse(await readFile(join(FIXTURE_DIR, "setup.json"), "utf8")) as FixtureSetup;
  const patch = await readFile(join(FIXTURE_DIR, "diff.patch"), "utf8");

  const tmp = await mkdtemp(join(tmpdir(), "viberevert-scope-deletion-"));
  const repoRoot = join(tmp, "repo");
  await mkdir(repoRoot, { recursive: true });
  const cleanup = async (): Promise<void> => {
    await rm(tmp, { recursive: true, force: true });
  };

  try {
    for (const file of setup.files) {
      const abs = join(repoRoot, ...file.path.split("/"));
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, file.content, "utf8");
    }
    await git(repoRoot, ["init", "-q", "-b", "main"]);
    await git(repoRoot, ["config", "user.email", "test@example.com"]);
    await git(repoRoot, ["config", "user.name", "Test User"]);
    await git(repoRoot, ["config", "commit.gpgsign", "false"]);
    await git(repoRoot, ["config", "core.autocrlf", "false"]);

    const init = await runCliInRepo(CLI_BIN_ABS_PATH, repoRoot, ["init"]);
    expect(init.exitCode, init.stderr).toBe(0);
    // The fixture's scope, appended to the config `init` wrote, exactly as the
    // golden harness does it.
    const configPath = join(repoRoot, ".viberevert.yml");
    const existing = await readFile(configPath, "utf8");
    const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
    await writeFile(configPath, `${prefix}${scopeYaml(setup.session.scope)}`);

    await git(repoRoot, ["add", "-A"]);
    await git(repoRoot, ["commit", "-q", "-m", "baseline"]);

    const start = await runCliInRepo(CLI_BIN_ABS_PATH, repoRoot, ["start"]);
    expect(start.exitCode, start.stderr).toBe(0);

    const patchPath = join(tmp, "diff.patch");
    await writeFile(patchPath, patch, "utf8");
    await git(repoRoot, ["apply", patchPath]);

    const end = await runCliInRepo(CLI_BIN_ABS_PATH, repoRoot, ["end"]);
    expect(end.exitCode, end.stderr).toBe(0);

    const sessions = await readdir(join(repoRoot, ".viberevert", "sessions"));
    const sessionId = sessions[0];
    if (sessionId === undefined) throw new Error("no session was recorded");
    return { repoRoot, sessionId, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

describe("the session-scope-crossed deletion", () => {
  beforeAll(async () => {
    await ensureCliBuilt();
  }, BEFORE_ALL_TIMEOUT_MS);

  it(
    "is recorded as a deletion and faulted as a scope-constraint violation",
    async () => {
      const prepared = await prepare();
      try {
        // ---- 1. The CONTRIBUTION says `deleted` ---------------------------
        //
        // The fact everything downstream rests on. A released classifier wrote
        // `modified` here, and every assertion below would have passed anyway
        // except the reason code, which is why this one is asserted first and
        // from the artifact rather than from the report.
        const contribution = JSON.parse(
          await readFile(
            join(
              prepared.repoRoot,
              ".viberevert",
              "sessions",
              prepared.sessionId,
              "contribution.json",
            ),
            "utf8",
          ),
        ) as { entries: { path: string; operation: string }[] };
        const entry = contribution.entries.find((e) => e.path === DELETED);
        expect(entry, `${DELETED} must appear in the contribution`).toBeDefined();
        expect(entry?.operation).toBe("deleted");

        // ---- 2 and 3. The REPORT carries the status and the reason code ----
        const json = await runCliInRepo(CLI_BIN_ABS_PATH, prepared.repoRoot, [
          "check",
          "--since",
          prepared.sessionId,
          "--json",
        ]);
        expect(json.exitCode, json.stderr).toBe(0);
        const report = JSON.parse(json.stdout) as {
          report: { changed_files: { path: string; status: string }[] };
          integrity_events?: {
            subject: {
              kind: string;
              groups?: { paths: { path: string; reason_codes: string[] }[] }[];
            };
          }[];
        };

        expect(report.report.changed_files.find((c) => c.path === DELETED)?.status).toBe("deleted");

        const codes = (report.integrity_events ?? [])
          .flatMap((e) => (e.subject.kind === "change_groups" ? (e.subject.groups ?? []) : []))
          .flatMap((g) => g.paths)
          .filter((p) => p.path === DELETED)
          .flatMap((p) => p.reason_codes);
        expect(codes).toContain("scope.deletion_denied_path");
        // BOTH axes, on one path: inside the declared scope, and violating a
        // constraint of it. Neither code displaces the other.
        expect(codes).toContain("scope.path_within_declared_scope");

        // ---- 4 and 5. Both human renderings show `D` ----------------------
        // `report`, not `check --markdown`: the human views are rendered from
        // the report `check` persisted, which is how the golden harness
        // produces `report.terminal.txt` and `report.markdown.md` too.
        const terminal = await runCliInRepo(CLI_BIN_ABS_PATH, prepared.repoRoot, ["report"]);
        expect(terminal.exitCode, terminal.stderr).toBe(0);
        expect(terminal.stdout).toContain(`D  ${DELETED}`);

        const markdown = await runCliInRepo(CLI_BIN_ABS_PATH, prepared.repoRoot, [
          "report",
          "--markdown",
        ]);
        expect(markdown.exitCode, markdown.stderr).toBe(0);
        expect(markdown.stdout).toContain(`\`D\` ${DELETED}`);

        // And the summary names the CONSTRAINT, not a scope the path never
        // left, in both surfaces.
        for (const [label, out] of [
          ["terminal", terminal.stdout],
          ["markdown", markdown.stdout],
        ] as const) {
          expect(out, label).toContain("violated constraints in the scope you declared");
          expect(out, label).not.toContain("left the scope you declared");
        }
      } finally {
        await prepared.cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
