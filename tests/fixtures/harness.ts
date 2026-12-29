// tests/fixtures/harness.ts
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori
//
// Shared golden-fixture harness used by:
//   - scripts/regen-goldens.ts (write-mode: produces expected/* files)
//   - packages/cli/test/golden-reports.test.ts (verify-mode for report goldens)
//   - packages/cli/test/golden-receipts.test.ts (verify-mode for rollback receipt goldens)
//
// All consumers MUST agree on the exact same mechanics — env vars,
// subprocess invocation, artifact discovery, comparison/write —
// otherwise CI verification could pass while regenerated goldens
// silently encode different bytes. This shared module is the single
// source of truth for that machinery.
//
// =============================================================================
// Design lock (per the Step 10.1 spec; extended by M D Step 8 for receipts)
// =============================================================================
//
// Boring and narrow:
//   - No framework, no clever abstraction.
//   - Two public entrypoints:
//       * `runFixture` for M C report fixtures under tests/fixtures/
//       * `runReceiptFixture` for M D rollback receipt fixtures under tests/fixtures-rollback/
//   - Shared private helpers for env vars, subprocess invocation, git setup,
//     file writing, and verify/write comparison.
//   - Schema validation on setup.json is hand-rolled (no zod dep here —
//     this file lives outside any workspace package and shouldn't pull
//     transitive deps).
//
// Determinism env-vars (locked, must match across regen + verify):
//   - VIBEREVERT_TEST_FIXED_NOW       → "2026-01-01T00:00:00Z"
//   - VIBEREVERT_TEST_FIXED_ULID_SEED → "golden"
//   - VIBEREVERT_TEST_FIXED_SHA       → "0000000000000000000000000000000000000000"
//   - VIBEREVERT_TEST_FIXED_VERSION   → "0.7.0-beta"
//
// Git commit env (set ONLY on the harness's own `git commit` calls;
// CLI commands don't commit, so not needed on CLI invocations):
//   - GIT_AUTHOR_DATE / GIT_COMMITTER_DATE → "2026-01-01T00:00:00 +0000"
//   - GIT_AUTHOR_NAME / GIT_COMMITTER_NAME → "Test User"
//   - GIT_AUTHOR_EMAIL / GIT_COMMITTER_EMAIL → "test@example.com"

import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  EXPANSION_CAPABILITIES,
  type ExpansionCapability,
  POLICY_CAPABILITIES,
  type PolicyCapability,
  SCOPE_CAPABILITIES,
  type ScopeCapability,
  SESSION_CAPABILITIES,
  type SessionCapability,
  unknownCapabilityKeys,
  WAIVER_CAPABILITIES,
  type WaiverCapability,
} from "./capabilities.js";

const execFileAsync = promisify(execFile);

// =============================================================================
// Public types
// =============================================================================

/**
 * Per-fixture content file: `path` is repo-relative POSIX, `content`
 * is the literal file body. Used for `files`,
 * `pre_checkpoint_changes`, and `pre_checkpoint_untracked_files`.
 *
 * Path safety is enforced by `validateFixtureFile` at setup.json
 * parse time. The unified segments check (length===0 / "." / "..")
 * rejects absolute paths, empty/dot/dotdot segments (`foo//bar`,
 * `foo/./bar`, `../foo`), trailing slashes (`foo/`), the literal
 * `.`; the colon check rejects Windows drive letters AND alternate-
 * data-stream syntax (`C:/foo`, `foo:bar`); the backslash check
 * rejects Windows path style; and the case-insensitive `.git/`
 * check rejects writes inside the harness's own git state (defending
 * against case-insensitive filesystems like NTFS where `.GIT/config`
 * would otherwise slip through).
 */
export interface FixtureFile {
  readonly path: string;
  readonly content: string;
}

/**
 * Strict shape of `tests/fixtures/<scenario>/setup.json` per D49.
 *
 * `expected_check_exit_code` is REQUIRED — without it, the harness
 * would treat a valid blocker finding (exit 2) as a failed process
 * and the fixture's intent would be ambiguous. Exit 1 is NEVER a
 * valid fixture-expected outcome (it indicates a tool bug).
 */
/**
 * A declared session scope, as a fixture states it (M 0.9.0 step 12).
 *
 * Only the fields a golden needs. It is NOT a mirror of
 * `SessionScopeInputSchema`: the harness writes YAML that the real config
 * loader then validates, so a field spelled wrong here fails at `start` with
 * the loader's own message rather than being silently accepted.
 */
export interface FixtureSessionScope {
  readonly allowed?: readonly string[];
  readonly denied?: readonly string[];
  readonly protected?: readonly string[];
  readonly deletion_denied?: readonly string[];
  readonly max_files?: number;
  readonly max_change_groups?: number;
}

/**
 * A project policy, as a fixture states it (M 0.9.0 step 15).
 *
 * Written into `.viberevert.yml` and validated by the real loader, exactly as
 * the scope is. The eight representative policies release gate 12 requires are
 * pinned at UNIT level in `project-policy-fixtures.test.ts`; a fixture declares
 * one representative rule so a golden can pin the Policy subsection's decided
 * branch, and deliberately does not duplicate that matrix.
 */
export interface FixtureProjectPolicyRule {
  readonly id: string;
  readonly decision: string;
  readonly when: Readonly<Record<string, unknown>>;
}

export interface FixtureProjectPolicy {
  readonly rules: readonly FixtureProjectPolicyRule[];
}

/**
 * An expansion applied WHILE the session is active (M 0.9.0 step 15).
 *
 * Runs `scope request` then `scope decide`, both real commands, between `start`
 * and `end`, so the expansion is applied while the session is ACTIVE. That is
 * what this capability exists to produce and what its lifecycle test asserts.
 * What a decision taken after `end` does instead is not claimed here: the
 * waiver capability below needs report and group binding of its own, so the two
 * are not one mechanism distinguished only by timing.
 *
 * The request digest is NOT declared here. It is captured from the command's
 * own `--json` output, because a fixture stating a digest would be injecting
 * the identifier the command exists to produce.
 */
export interface FixtureExpansion {
  readonly allow?: readonly string[];
  readonly max_files?: number;
  readonly max_change_groups?: number;
  /** `allow` permits the request, `deny` refuses it. Default `allow`. */
  readonly decision?: "allow" | "deny";
}

/**
 * A post-session waiver clearing named groups (M 0.9.0 step 15).
 *
 * Runs after the FIRST check, because `scope decide --report` needs a report
 * that exists. The golden therefore pins the SECOND report, which is the only
 * one that can show a group as cleared.
 *
 * Groups are named by PATH, never by `change_group_id`: a group id is a digest
 * the fixture cannot know, and stating one would inject the identifier the
 * contribution exists to derive. The harness resolves each path against the
 * first report and requires EXACTLY ONE matching group, so an ambiguous or
 * absent path fails the fixture instead of silently waiving the wrong thing.
 */
export interface FixtureWaiver {
  readonly groups_by_path: readonly string[];
  /**
   * What the PRE-waiver check is expected to exit with.
   *
   * Separate from `FixtureSetup.expected_check_exit_code`, which keeps its
   * meaning as the check whose report the goldens pin. A waiver fixture exists
   * because the first check found a violation, so a non-zero first check is the
   * normal case and must not be read as a harness failure.
   */
  readonly expected_first_check_exit_code: 0 | 2;
}

/**
 * Drive the fixture as a SESSION rather than against a checkpoint.
 *
 * M 0.9.0 step 12. Authority evaluation needs all three of a bound authority
 * snapshot, a verified contribution and a raw finding stream, and only a
 * started-then-ended session produces the middle one. Without this the
 * end-to-end goldens could not exercise the authority section at all, and the
 * section would be proven only by unit fixtures the renderer built itself.
 * That is the beta.2 defect shape, which this project has already paid for
 * once: a consumer proven against a synthetic artifact nothing real produces.
 *
 * `intent` becomes `viberevert start --task`, which is the STORED intent.
 * `FixtureSetup.task` stays what it was, `viberevert check --task`, the
 * explicit check-time task. Keeping them separate is what lets a golden
 * exercise each `task_provenance` source.
 */
export interface FixtureSession {
  readonly scope: FixtureSessionScope;
  readonly intent?: string;
  readonly policy?: FixtureProjectPolicy;
  readonly expansion?: FixtureExpansion;
  readonly waiver?: FixtureWaiver;
}

// =============================================================================
// The registry tie, enforced by `pnpm typecheck`
// =============================================================================
//
// `capabilities.ts` is the ONE registry, and these assertions are what make it
// one rather than a second list. Adding a field to an interface above without
// adding it to the registry, or the reverse, fails compilation here with the
// mismatching key named. Without them the registry would be a copy, and a copy
// is what let `denied` and `max_files` sit unused and unnoticed.
//
// `Exclude` in both directions rather than a single equality: the error then
// says WHICH side is missing the key, which is the difference between a
// one-line fix and a hunt.

type MustBeNever<T extends never> = T;
type _ScopeKeysAreDeclared = MustBeNever<Exclude<keyof FixtureSessionScope, ScopeCapability>>;
type _DeclaredScopeKeysExist = MustBeNever<Exclude<ScopeCapability, keyof FixtureSessionScope>>;
type _PolicyKeysAreDeclared = MustBeNever<Exclude<keyof FixtureProjectPolicy, PolicyCapability>>;
type _DeclaredPolicyKeysExist = MustBeNever<Exclude<PolicyCapability, keyof FixtureProjectPolicy>>;
type _ExpansionKeysAreDeclared = MustBeNever<Exclude<keyof FixtureExpansion, ExpansionCapability>>;
type _DeclaredExpansionKeysExist = MustBeNever<
  Exclude<ExpansionCapability, keyof FixtureExpansion>
>;
type _WaiverKeysAreDeclared = MustBeNever<Exclude<keyof FixtureWaiver, WaiverCapability>>;
type _DeclaredWaiverKeysExist = MustBeNever<Exclude<WaiverCapability, keyof FixtureWaiver>>;
type _SessionKeysAreDeclared = MustBeNever<Exclude<keyof FixtureSession, SessionCapability>>;
type _DeclaredSessionKeysExist = MustBeNever<Exclude<SessionCapability, keyof FixtureSession>>;

export interface FixtureSetup {
  readonly files: readonly FixtureFile[];
  readonly git_init: true;
  readonly checkpoint: boolean;
  readonly checkpoint_name?: string;
  readonly task?: string;
  readonly pre_checkpoint_changes?: readonly FixtureFile[];
  readonly pre_checkpoint_untracked_files?: readonly FixtureFile[];
  readonly frameworks?: readonly string[];
  /**
   * Session mode (M 0.9.0 step 12). Mutually exclusive with `checkpoint`,
   * because `viberevert start` captures its own inner checkpoint and a fixture
   * declaring both would be asking for two bases.
   */
  readonly session?: FixtureSession;
  readonly expected_check_exit_code: 0 | 2;
}

export type FixtureMode = "verify" | "regen";

export interface RunFixtureOptions {
  /** Absolute path to `tests/fixtures/<scenario>/`. */
  readonly fixtureDir: string;
  /** Absolute path to `packages/cli/dist/index.js` (the built CLI binary). */
  readonly cliBinAbsPath: string;
  /** "verify" → compare actual to expected/*; "regen" → write expected/*. */
  readonly mode: FixtureMode;
  /**
   * Verifies and normalizes the ALLOW_ONCE applied digest, injected.
   *
   * A FUNCTION rather than an import, because this file carries a design lock
   * against workspace dependencies and recomputing that digest needs the
   * production one. `tests/fixtures/allow-once-digest.ts` holds the
   * implementation; both the verify and regen callers inject the same one, which
   * is what keeps the two byte-identical.
   *
   * Optional in the TYPE and mandatory in EFFECT: a fixture that declares a
   * waiver and reaches this code without a verifier throws. An optional verifier
   * must never become optional verification, because the unverified fallback
   * would redact exactly the evidence the check exists to protect.
   */
  readonly verifyAllowOnceDigest?: AllowOnceDigestVerifier;
}

/** See `tests/fixtures/allow-once-digest.ts`. Declared structurally so this
 * file imports nothing from it. */
export type AllowOnceDigestVerifier = (args: {
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly reportJson: string;
  readonly waiverExpected: boolean;
}) => Promise<string>;

// =============================================================================
// Locked constants
// =============================================================================

const FIXED_CLI_ENV: Readonly<Record<string, string>> = {
  VIBEREVERT_TEST_FIXED_NOW: "2026-01-01T00:00:00Z",
  VIBEREVERT_TEST_FIXED_ULID_SEED: "golden",
  VIBEREVERT_TEST_FIXED_SHA: "0000000000000000000000000000000000000000",
  VIBEREVERT_TEST_FIXED_VERSION: "0.7.0-beta",
};

const FIXED_GIT_COMMIT_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00 +0000",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00 +0000",
  GIT_AUTHOR_NAME: "Test User",
  GIT_COMMITTER_NAME: "Test User",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/**
 * Subprocess buffer cap (stdout AND stderr each). `execFile`'s default
 * is 1MB, which would silently truncate large fixture outputs — e.g.,
 * markdown rendering of 50 findings + 100 changed files could approach
 * or exceed that. 10MB gives substantial headroom for current and
 * near-future fixture sizes without inviting truly pathological
 * cases.
 */
const EXEC_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

// Canonical ULID-bearing dir-name regexes (kept inline — duplicating
// 2 regex lines is cheaper than importing from session-format and
// configuring the cross-workspace import path resolution).
const RPT_DIR_RE = /^rpt_[0-9A-HJKMNP-TV-Z]{26}$/;
const SESS_DIR_RE = /^sess_[0-9A-HJKMNP-TV-Z]{26}$/;

// =============================================================================
// Public entrypoint
// =============================================================================

/**
 * Run one fixture end-to-end. Either verifies against `expected/*`
 * (mode: "verify") or writes `expected/*` (mode: "regen"). Throws on
 * any mismatch (verify) or unexpected failure (both modes); silent
 * success on regen-mode write.
 *
 * Always cleans up the temp dir, even on throw.
 */
export async function runFixture(opts: RunFixtureOptions): Promise<void> {
  const setup = await loadFixtureSetup(opts.fixtureDir);

  const tmpParent = await mkdtemp(join(tmpdir(), "viberevert-fixture-"));
  const repoRoot = join(tmpParent, "repo");
  try {
    await mkdir(repoRoot, { recursive: true });
    await initGitRepo(repoRoot);
    await writeFixtureFiles(repoRoot, setup.files);

    // Step: viberevert init. Must succeed before downstream steps —
    // a silent init failure would cascade into confusing later
    // errors (commit succeeds on partial state, checkpoint then
    // fails with a config-load error pointing at the symptom not
    // the cause).
    const initResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, ["init"]);
    if (initResult.exitCode !== 0) {
      throw new Error(
        `Fixture setup: \`viberevert init\` failed (exit ${initResult.exitCode}).\nstdout:\n${initResult.stdout}\nstderr:\n${initResult.stderr}`,
      );
    }

    if (setup.frameworks !== undefined) {
      await patchFrameworksInConfig(repoRoot, setup.frameworks);
    }
    // BEFORE the commit, so the declared scope is part of the clean tree the
    // session starts from. A scope written after the commit would show up as
    // an uncommitted change and land inside the session's own contribution.
    if (setup.session !== undefined) {
      await patchSessionScopeInConfig(repoRoot, setup.session.scope);
      // Same placement and the same reason as the scope: a policy written after
      // the commit would be an uncommitted change inside the session's own
      // contribution, so the session would report on its own configuration.
      if (setup.session.policy !== undefined) {
        await patchProjectPolicyInConfig(repoRoot, setup.session.policy);
      }
    }
    await runGitInRepo(repoRoot, ["add", "."], FIXED_GIT_COMMIT_ENV);
    await runGitInRepo(repoRoot, ["commit", "-q", "-m", "initial"], FIXED_GIT_COMMIT_ENV);

    if (setup.pre_checkpoint_changes !== undefined) {
      await writeFixtureFiles(repoRoot, setup.pre_checkpoint_changes);
    }
    if (setup.pre_checkpoint_untracked_files !== undefined) {
      await writeFixtureFiles(repoRoot, setup.pre_checkpoint_untracked_files);
    }

    if (setup.checkpoint) {
      const name = setup.checkpoint_name ?? "baseline";
      const checkpointResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, [
        "checkpoint",
        "--name",
        name,
      ]);
      if (checkpointResult.exitCode !== 0) {
        throw new Error(
          `Fixture setup: \`viberevert checkpoint --name ${name}\` failed (exit ${checkpointResult.exitCode}).\nstdout:\n${checkpointResult.stdout}\nstderr:\n${checkpointResult.stderr}`,
        );
      }
    }

    // Session mode: start BEFORE the diff is applied, so the agent's changes
    // are what the session contributed. Starting afterwards would fold the
    // diff into the session-start state and the contribution would be empty
    // (M 0.9.0 step 12).
    let sessionId: string | undefined;
    if (setup.session !== undefined) {
      const startArgs = ["start"];
      if (setup.session.intent !== undefined) startArgs.push("--task", setup.session.intent);
      const startResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, startArgs);
      if (startResult.exitCode !== 0) {
        throw new Error(
          `Fixture setup: \`viberevert ${startArgs.join(" ")}\` failed (exit ${startResult.exitCode}).\nstdout:\n${startResult.stdout}\nstderr:\n${startResult.stderr}`,
        );
      }
      sessionId = await findStartedSessionId(repoRoot);

      // An expansion is applied HERE, while the session is active, which is
      // what `FixtureExpansion` exists to produce. The documented constraint
      // behind the placement is that a budget can only be widened while a
      // session is active; what a decision taken after `end` does instead is
      // the waiver capability's business, not an inference drawn here.
      if (setup.session.expansion !== undefined) {
        await applySessionExpansion({
          cliBinAbsPath: opts.cliBinAbsPath,
          repoRoot,
          sessionId,
          expansion: setup.session.expansion,
        });
      }
    }

    // Apply diff.patch ONLY when non-empty. Whitespace-only or
    // zero-byte patches would fail `git apply` with an opaque
    // empty-input error — the locked harness rule per D49 is to
    // skip in that case.
    const diffPath = join(opts.fixtureDir, "diff.patch");
    const diffContent = await readFile(diffPath, "utf8");
    if (diffContent.trim().length > 0) {
      await runGitInRepo(repoRoot, ["apply", diffPath]);
    }

    // And end it, because the persisted contribution is written by `end` and
    // authority evaluation runs only where a verified contribution exists.
    if (sessionId !== undefined) {
      const endResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, ["end"]);
      if (endResult.exitCode !== 0) {
        throw new Error(
          `Fixture setup: \`viberevert end\` failed (exit ${endResult.exitCode}).\nstdout:\n${endResult.stdout}\nstderr:\n${endResult.stderr}`,
        );
      }
    }

    // 1) viberevert check — produces persisted report.json AND has
    // the assertable exit code. Stdout from this invocation is NOT
    // compared to any expected/* artifact (the locked design has
    // `viberevert report` produce the terminal/markdown views).
    const checkArgs = buildCheckArgs(setup, sessionId);
    const waiver = setup.session?.waiver;
    // A waiver fixture runs check TWICE. The first run exists because
    // `scope decide --report` needs a report that exists, and that first run is
    // EXPECTED to find the violation the waiver then clears, so its non-zero
    // exit is the normal case rather than a harness failure. The goldens pin the
    // SECOND report, which is the only one that can show a group as cleared.
    // `expected_check_exit_code` therefore keeps its meaning throughout: it is
    // asserted on the check whose report the goldens pin.
    if (waiver !== undefined) {
      if (sessionId === undefined) {
        throw new Error("Fixture setup: `session.waiver` requires session mode.");
      }
      const firstCheck = await runCliInRepo(opts.cliBinAbsPath, repoRoot, checkArgs);
      if (firstCheck.exitCode !== waiver.expected_first_check_exit_code) {
        throw new Error(
          `\`viberevert ${checkArgs.join(" ")}\` (pre-waiver) exited ${firstCheck.exitCode}, ` +
            `expected ${waiver.expected_first_check_exit_code}.\n` +
            `stdout:\n${firstCheck.stdout}\nstderr:\n${firstCheck.stderr}`,
        );
      }
      const firstReportJson = await readFile(await findPersistedReport(repoRoot), "utf8");
      await applySessionWaiver({
        cliBinAbsPath: opts.cliBinAbsPath,
        repoRoot,
        sessionId,
        reportJson: firstReportJson,
        waiver,
      });
    }

    const checkResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, checkArgs);
    if (checkResult.exitCode !== setup.expected_check_exit_code) {
      throw new Error(
        `\`viberevert ${checkArgs.join(" ")}\` exited ${checkResult.exitCode}, expected ${setup.expected_check_exit_code}.\nstdout:\n${checkResult.stdout}\nstderr:\n${checkResult.stderr}`,
      );
    }

    const persistedReportPath = await findPersistedReport(repoRoot);
    const actualReportJson = await readFile(persistedReportPath, "utf8");

    // 2) viberevert report (no flag) — terminal rendering of the
    // just-persisted report. Exit 0 always expected (report is a
    // read-only viewer per D47 — never exits 2).
    const reportTerminalResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, ["report"]);
    if (reportTerminalResult.exitCode !== 0) {
      throw new Error(
        `\`viberevert report\` exited ${reportTerminalResult.exitCode}, expected 0.\nstderr:\n${reportTerminalResult.stderr}`,
      );
    }
    const actualTerminal = reportTerminalResult.stdout;

    // 3) viberevert report --markdown — CommonMark rendering.
    const reportMarkdownResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, [
      "report",
      "--markdown",
    ]);
    if (reportMarkdownResult.exitCode !== 0) {
      throw new Error(
        `\`viberevert report --markdown\` exited ${reportMarkdownResult.exitCode}, expected 0.\nstderr:\n${reportMarkdownResult.stderr}`,
      );
    }
    const actualMarkdown = reportMarkdownResult.stdout;

    const expectedDir = join(opts.fixtureDir, "expected");
    await mkdir(expectedDir, { recursive: true });
    // Two values a report cannot pin across platforms, and NOTHING else. The
    // contribution digest, and the ALLOW_ONCE applied digest that embeds it.
    // See `redactReportContributionDigest` and `allow-once-digest.ts`.
    //
    // ORDER: the ALLOW_ONCE verifier runs on the ORIGINAL report, before any
    // redaction, so it recomputes against exactly what the product wrote.
    // Contribution redaction follows, and the two substitute disjoint values.
    const waiverExpected = setup.session?.waiver !== undefined;
    let verifiedReportJson = actualReportJson;
    if (opts.verifyAllowOnceDigest !== undefined) {
      // UNCONDITIONAL when supplied. The verifier decides whether anything needs
      // normalizing, which keeps that judgement in one place rather than
      // duplicating a weaker version of it here.
      if (sessionId === undefined && waiverExpected) {
        throw new Error("Fixture setup: `session.waiver` requires session mode.");
      }
      if (sessionId !== undefined) {
        verifiedReportJson = await opts.verifyAllowOnceDigest({
          repoRoot,
          sessionId,
          reportJson: actualReportJson,
          waiverExpected,
        });
      }
    } else if (requiresAllowOnceVerification(actualReportJson, waiverExpected)) {
      // MANDATORY IN EFFECT. Falling back to unverified redaction would erase
      // the evidence of a wrong digest, which is the one outcome the verifier
      // exists to prevent, so a missing verifier is a hard failure.
      throw new Error(
        "Fixture setup: this report carries an ALLOW_ONCE application and no " +
          "`verifyAllowOnceDigest` was injected. The digest is platform-dependent and must be " +
          "VERIFIED before it is normalized; unverified redaction is never acceptable.",
      );
    }
    await verifyOrWrite(
      join(expectedDir, "report.json"),
      redactReportContributionDigest(verifiedReportJson),
      opts.mode,
    );
    await verifyOrWrite(join(expectedDir, "report.terminal.txt"), actualTerminal, opts.mode);
    await verifyOrWrite(join(expectedDir, "report.markdown.md"), actualMarkdown, opts.mode);

    // 4) viberevert prompt-fix — M E D91 / Step 4 extension. Data-
    // driven: branch on the ACTUAL persisted report's findings count
    // (NOT on a setup.json field — the harness verifies behavior
    // against the persisted artifact, never a reconstruction).
    // Two paths:
    //
    //   - Non-empty findings: prompt-fix MUST exit 0 with empty
    //     stderr, persist the sibling fix-prompt.txt, AND emit a
    //     stdout that is byte-identical to the persisted file (D81
    //     dual-sink contract — compared as raw bytes via
    //     Buffer.equals, not string equality). The persisted bytes
    //     are LF-only checked, then verifyOrWrite'd against
    //     expected/fix-prompt.txt.
    //
    //   - Empty findings: prompt-fix MUST exit 1 with the EXACT D86
    //     refusal copy on stderr (locks against any other exit-1
    //     path — repo-not-found, parse-failure, drift, etc. — that
    //     would otherwise silently pass a count-only check) and
    //     empty stdout. The sibling fix-prompt.txt MUST NOT exist
    //     after the refusal. expected/fix-prompt.txt MUST NOT exist
    //     for the fixture (regen-mode deletes any stale one AFTER
    //     the command-refusal checks pass; verify-mode fails if
    //     present) — empty-findings fixtures intentionally have no
    //     prompt golden, so a leftover from a prior non-empty
    //     iteration cannot silently survive a fixture revision.
    //
    // VIBEREVERT_TEST_FIXED_VERSION is in FIXED_CLI_ENV so the
    // footer "Generated by VibeRevert v<version>" is byte-stable
    // across Windows/Linux runs AND across the workspace's actual
    // package version.
    //
    // The persisted report is re-read from disk (NOT reusing
    // actualReportJson) so the branch is tied to the persisted
    // artifact at persistedReportPath — survives a future refactor
    // where actualReportJson might come from a different source.
    const persistedReportJson = await readFile(persistedReportPath, "utf8");
    const reportData = JSON.parse(persistedReportJson) as {
      report_id?: unknown;
      report?: { results?: unknown };
    };
    const persistedResults = reportData.report?.results;
    if (!Array.isArray(persistedResults)) {
      throw new Error(
        `Persisted report at ${persistedReportPath} has no \`report.results\` array — fixture is corrupt OR the M C schema has drifted.`,
      );
    }
    const reportId = reportData.report_id;
    if (typeof reportId !== "string") {
      throw new Error(
        `Persisted report at ${persistedReportPath} has no string \`report_id\` — fixture is corrupt OR the M C schema has drifted.`,
      );
    }
    const findingsCount = persistedResults.length;

    // D82 at the harness layer: the persisted sibling fix-prompt.txt
    // MUST live in the same directory as the source report.json.
    // Catches a regression where the resolver routes the sibling
    // write to a different location.
    const siblingFixPromptPath = join(dirname(persistedReportPath), "fix-prompt.txt");
    const expectedFixPromptPath = join(expectedDir, "fix-prompt.txt");

    if (findingsCount > 0) {
      const promptFixResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, ["prompt-fix"]);
      if (promptFixResult.exitCode !== 0) {
        throw new Error(
          `\`viberevert prompt-fix\` exited ${promptFixResult.exitCode}, expected 0 (fixture has ${findingsCount} findings).\nstdout:\n${promptFixResult.stdout}\nstderr:\n${promptFixResult.stderr}`,
        );
      }
      // Locks no silent warnings on success — any stderr output
      // would otherwise become golden-approved on the next regen.
      if (promptFixResult.stderr !== "") {
        throw new Error(
          `\`viberevert prompt-fix\` wrote unexpected stderr on success:\n${promptFixResult.stderr}`,
        );
      }
      // D81 dual-sink byte-identity — compare raw bytes via
      // Buffer.equals (NOT string equality, which could
      // theoretically pass under degenerate Unicode normalization
      // edge cases).
      const persistedFixPromptBytes = await readFile(siblingFixPromptPath);
      const stdoutBytes = Buffer.from(promptFixResult.stdout, "utf8");
      if (!stdoutBytes.equals(persistedFixPromptBytes)) {
        throw new Error(
          `\`viberevert prompt-fix\` stdout differs from persisted fix-prompt.txt at ${siblingFixPromptPath} — D81 dual-sink contract violation.\nstdout (${stdoutBytes.length} bytes):\n${promptFixResult.stdout}\npersisted (${persistedFixPromptBytes.length} bytes):\n${persistedFixPromptBytes.toString("utf8")}`,
        );
      }
      // LF-only invariant — catches accidental CRLF persistence on
      // Windows BEFORE goldens normalize the wrong line endings.
      // Byte 13 (0x0D) is CR; the renderer's normalizers should
      // strip CRLF / lone CR from all dynamic content per D85.7,
      // and the template-owned text is ASCII-only.
      if (persistedFixPromptBytes.includes(13)) {
        throw new Error(
          `Persisted fix-prompt.txt at ${siblingFixPromptPath} contains CR bytes (0x0D); golden prompts must be LF-only.`,
        );
      }
      await verifyOrWrite(
        expectedFixPromptPath,
        persistedFixPromptBytes.toString("utf8"),
        opts.mode,
      );
    } else {
      const promptFixResult = await runCliInRepo(opts.cliBinAbsPath, repoRoot, ["prompt-fix"]);
      if (promptFixResult.exitCode !== 1) {
        throw new Error(
          `\`viberevert prompt-fix\` against empty-findings fixture exited ${promptFixResult.exitCode}, expected 1 (D86 empty-findings refusal).\nstdout:\n${promptFixResult.stdout}\nstderr:\n${promptFixResult.stderr}`,
        );
      }
      // Lock the EXACT D86 refusal copy on stderr — without this,
      // ANY exit-1 path (repo-not-found, parse-failure, drift,
      // I/O failure, etc.) would silently pass the count check
      // above. The expected stderr embeds reportId from the parsed
      // persisted report so a future schema/wording drift surfaces
      // here too.
      const expectedEmptyFindingsStderr =
        `Report ${reportId} contains no findings; nothing to prompt-fix. ` +
        "Run `viberevert check ...` against fresh changes to generate a report with findings.\n";
      if (promptFixResult.stderr !== expectedEmptyFindingsStderr) {
        throw new Error(
          `\`viberevert prompt-fix\` empty-findings stderr drifted from D86 verbatim.\nexpected:\n${expectedEmptyFindingsStderr}\nactual:\n${promptFixResult.stderr}`,
        );
      }
      // Empty-findings refusal MUST NOT emit stdout — no prompt
      // text to a user who just got a refusal.
      if (promptFixResult.stdout !== "") {
        throw new Error(
          `\`viberevert prompt-fix\` emitted stdout on empty-findings refusal:\n${promptFixResult.stdout}`,
        );
      }
      // Sibling fix-prompt.txt MUST NOT exist after the refusal.
      let siblingExists = false;
      try {
        await lstat(siblingFixPromptPath);
        siblingExists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (siblingExists) {
        throw new Error(
          `\`viberevert prompt-fix\` empty-findings refusal left a sibling fix-prompt.txt at ${siblingFixPromptPath} — D86 contract violation.`,
        );
      }
      // expected/fix-prompt.txt MUST NOT exist for empty-findings
      // fixtures. Order matters: only delete the stale golden AFTER
      // proving the command refused correctly above — otherwise a
      // broken command could still leave the fixture looking clean.
      let expectedExists = false;
      try {
        await lstat(expectedFixPromptPath);
        expectedExists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (opts.mode === "regen") {
        if (expectedExists) {
          await rm(expectedFixPromptPath, { force: true });
        }
      } else if (expectedExists) {
        throw new Error(
          `expected/fix-prompt.txt exists for empty-findings fixture at ${expectedFixPromptPath} — empty-findings fixtures must NOT have a golden prompt artifact (per the locked Step 4 design). Run \`pnpm regen-goldens\` to remove it.`,
        );
      }
    }
  } finally {
    // Cleanup temp dir. Restore-of-cwd not needed because the
    // harness uses cwd-as-arg (passed to execFile) — never chdirs.
    await rm(tmpParent, { recursive: true, force: true });
  }
}

/**
 * Read and validate `tests/fixtures/<scenario>/setup.json`. Throws
 * on missing file, invalid JSON, OR violation of the FixtureSetup
 * shape. Validation is hand-rolled (no zod dep in this module).
 */
export async function loadFixtureSetup(fixtureDir: string): Promise<FixtureSetup> {
  const setupPath = join(fixtureDir, "setup.json");
  const raw = await readFile(setupPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Fixture setup.json is not valid JSON at ${setupPath}: ${(err as Error).message}`,
    );
  }
  return validateFixtureSetup(parsed, setupPath);
}

// =============================================================================
// Internal helpers
// =============================================================================

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Invoke the built CLI binary via `node <bin> <args>`. Captures
 * stdout/stderr/exitCode. Does NOT throw on non-zero exit — the
 * caller decides whether the exit code is acceptable (e.g.,
 * `viberevert check` exits 2 on blocker findings, which is a valid
 * outcome for risky fixtures).
 *
 * Always merges FIXED_CLI_ENV on top of process.env so determinism
 * env vars propagate. The CLI's internal git invocations inherit
 * the same env.
 *
 * Buffer cap is EXEC_MAX_BUFFER_BYTES (10MB) instead of the default
 * 1MB — fixture-driven output can grow substantial. On spawn failure
 * (ENOENT, EACCES) where execFile produces no stderr at all, falls
 * back to the error's `.message` so the caller never sees an empty
 * diagnostic.
 */
/**
 * System variables a spawned `git` or `node` genuinely needs.
 *
 * An allowlist rather than a denylist, because the point of
 * `environment: "production_like"` is that NOTHING VibeRevert-specific reaches
 * the child, and a denylist cannot promise that: it only excludes the names
 * someone remembered. Windows needs more of these than POSIX does, and listing
 * both keeps one definition rather than a platform fork.
 */
const PRODUCTION_LIKE_ENV_ALLOWLIST: readonly string[] = [
  // Process and shell essentials.
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "COMSPEC",
  "ComSpec",
  "SHELL",
  // Temp.
  "TEMP",
  "TMP",
  "TMPDIR",
  // Home, which git needs to find its global configuration.
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  // Locale and terminal, so output encoding matches a real invocation.
  "LANG",
  "LC_ALL",
];

/**
 * The environment a REAL user's invocation has: no VibeRevert variables at all.
 *
 * Built from an allowlist, so a `VIBEREVERT_*` variable in the test runner's
 * own environment cannot leak into the child and quietly turn a behavioural
 * assertion into an assertion about the harness. `git` identity is pinned
 * per-repository with `git config` by the caller, so no `GIT_*` override is
 * needed or wanted here.
 */
function productionLikeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of PRODUCTION_LIKE_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Which environment a spawned CLI sees. */
export type CliEnvironment = "golden" | "production_like";

/**
 * Spawn the WORKSPACE-BUILT CLI with an argv array.
 *
 * Exported so an end-to-end test outside this file uses the same invocation
 * discipline the golden runner does: `process.execPath` plus the built
 * `index.js`, never a shell and never a globally installed binary.
 *
 * ## The two environments
 *
 * `golden`, the DEFAULT, applies `FIXED_CLI_ENV`: a pinned clock, ULID seed,
 * resolved SHA and version, so golden BYTES are reproducible. Every existing
 * fixture keeps exactly this.
 *
 * `production_like` is what a real user's shell provides, built from an
 * allowlist with nothing VibeRevert-specific in it. A test asserting
 * BEHAVIOUR, rather than bytes, must use it for the WHOLE lifecycle, because
 * the pinning that makes goldens reproducible is not neutral: a
 * `rollback --apply` was measured to decline under `FIXED_CLI_ENV` and to
 * succeed without it, on the same session. Mixing the two across one
 * lifecycle is the worst case, since the artifacts are then written under one
 * set of assumptions and read under another.
 */
export async function runCliInRepo(
  cliBinAbsPath: string,
  repoRoot: string,
  args: readonly string[],
  opts: { readonly environment?: CliEnvironment } = {},
): Promise<CliResult> {
  const env: NodeJS.ProcessEnv =
    opts.environment === "production_like"
      ? productionLikeEnv()
      : { ...process.env, ...FIXED_CLI_ENV };
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliBinAbsPath, ...args], {
      cwd: repoRoot,
      env,
      windowsHide: true,
      maxBuffer: EXEC_MAX_BUFFER_BYTES,
    });
    return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      message?: string;
    };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    return {
      exitCode,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? e.message ?? ""),
    };
  }
}

/**
 * Invoke `git <args>` in `repoRoot`. Optional `extraEnv` merges on
 * top of process.env — used to inject GIT_AUTHOR_DATE etc. for
 * deterministic commits. Same buffer cap as runCliInRepo.
 */
async function runGitInRepo(
  repoRoot: string,
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  await execFileAsync("git", args as string[], {
    cwd: repoRoot,
    env,
    windowsHide: true,
    maxBuffer: EXEC_MAX_BUFFER_BYTES,
  });
}

/**
 * Initialize a git repo with deterministic config (no gpg signing,
 * no autocrlf line-ending conversion that would diverge between
 * Windows and Linux fixture runs).
 */
async function initGitRepo(repoRoot: string): Promise<void> {
  await runGitInRepo(repoRoot, ["init", "-q", "-b", "main"]);
  await runGitInRepo(repoRoot, ["config", "user.email", "test@example.com"]);
  await runGitInRepo(repoRoot, ["config", "user.name", "Test User"]);
  await runGitInRepo(repoRoot, ["config", "commit.gpgsign", "false"]);
  await runGitInRepo(repoRoot, ["config", "core.autocrlf", "false"]);
}

/**
 * Write each FixtureFile to `repoRoot`. Parent dirs created as
 * needed. Pre-existing files are overwritten (used both for initial
 * files AND for `pre_checkpoint_changes` which modify already-
 * committed files).
 *
 * Path safety is enforced UPSTREAM by `validateFixtureFile` at
 * setup.json parse time — by the time we reach this function, every
 * `file.path` is guaranteed to be a safe repo-relative POSIX file
 * path.
 */
async function writeFixtureFiles(repoRoot: string, files: readonly FixtureFile[]): Promise<void> {
  for (const file of files) {
    const absPath = join(repoRoot, file.path);
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, file.content);
  }
}

/**
 * Overwrite the `frameworks: [...]` line in `.viberevert.yml` (or
 * insert if absent). Used when setup.frameworks is provided — lets
 * fixtures override auto-detection without depending on whatever
 * `viberevert init` decided.
 *
 * Intentionally simple string-replace (no YAML parser): the config
 * file is small and structurally predictable since `viberevert init`
 * just wrote it.
 *
 * Strip regex handles ALL realistic init outputs:
 *   - block form with trailing newline:  `frameworks:\n  - foo\n`
 *   - block form WITHOUT trailing newline at EOF: `frameworks:\n  - foo`
 *   - inline form with trailing newline:  `frameworks: []\n`
 *   - inline form WITHOUT trailing newline at EOF: `frameworks: []`
 *   - inline form with content: `frameworks: [foo, bar]`
 * The terminator `(?:\n|$)` accepts EOF — without it, a no-trailing-
 * newline file would leave the old block in place AND the harness
 * would append a new one, producing duplicate top-level
 * `frameworks:` keys → YAML parse error.
 *
 * Empty-array handling: `frameworks: []` is the canonical YAML
 * inline form for "no frameworks". Emitting the block form
 * (`frameworks:\n` with no items) would parse as `null` rather
 * than as an empty list — a fixture explicitly passing `[]` to
 * force "no frameworks" would silently get null. The conditional
 * below emits the inline form for the empty case.
 *
 * Newline safety: ensures the prefix ends in `\n` before appending
 * the frameworks block — otherwise an init-written config missing
 * a trailing newline (or one whose trailing newline got stripped by
 * the regex above) would produce `version: 1frameworks:\n...`
 * (invalid YAML).
 *
 * YAML-safe value quoting: each framework name flows through
 * `JSON.stringify` so any name containing YAML-sensitive characters
 * (`:`, `#`, quotes, etc.) is emitted as a double-quoted scalar.
 * YAML 1.2 accepts JSON-style quoted strings, so this works without
 * pulling a YAML dep — defense-in-depth against future framework
 * names like `"foo:bar"` or `"with #pound"`.
 */
async function patchFrameworksInConfig(
  repoRoot: string,
  frameworks: readonly string[],
): Promise<void> {
  const configPath = join(repoRoot, ".viberevert.yml");
  const existing = await readFile(configPath, "utf8");
  const yamlList = frameworks.map((f) => `  - ${JSON.stringify(f)}`).join("\n");
  const frameworksBlock =
    frameworks.length === 0 ? "frameworks: []\n" : `frameworks:\n${yamlList}\n`;
  const stripped = existing.replace(/^frameworks:.*(?:\n {2}-.*)*(?:\n|$)/m, "");
  const prefix = stripped.length === 0 || stripped.endsWith("\n") ? stripped : `${stripped}\n`;
  await writeFile(configPath, `${prefix}${frameworksBlock}`);
}

/**
 * Build `viberevert check` args from a FixtureSetup. Locked rules:
 *   - checkpoint:true  → `--since <checkpoint_name ?? "baseline">`
 *   - checkpoint:false → `--since HEAD~1`
 *   - task:"..."       → append `--task "..."`
 *
 * The harness doesn't currently support `--staged` fixtures; if a
 * future fixture needs that mode, add a `staged: true` field to
 * FixtureSetup and a branch here.
 */
function buildCheckArgs(setup: FixtureSetup, sessionId: string | undefined): string[] {
  const args = ["check"];
  if (sessionId !== undefined) {
    // Session mode. `--since <session-id>` is the only base that reaches
    // authority evaluation, because it is the only one with a contribution
    // behind it.
    args.push("--since", sessionId);
  } else if (setup.checkpoint) {
    args.push("--since", setup.checkpoint_name ?? "baseline");
  } else {
    args.push("--since", "HEAD~1");
  }
  if (setup.task !== undefined) {
    args.push("--task", setup.task);
  }
  return args;
}

/**
 * Append a `session_scope:` block to the config `init` wrote.
 *
 * Follows `patchFrameworksInConfig` exactly: emit YAML and let the real loader
 * validate it. A fixture whose scope is malformed therefore fails at
 * `viberevert start` with the loader's message, which is the error a user
 * would see, rather than passing a hand-built object straight into a schema
 * the fixture bypassed.
 *
 * Values flow through `JSON.stringify`, which YAML 1.2 accepts as a quoted
 * scalar, so a pattern containing a colon or a hash is emitted safely.
 */
async function patchSessionScopeInConfig(
  repoRoot: string,
  scope: FixtureSessionScope,
): Promise<void> {
  const configPath = join(repoRoot, ".viberevert.yml");
  const existing = await readFile(configPath, "utf8");
  const lines: string[] = ["session_scope:"];
  const pathFields: readonly [string, readonly string[] | undefined][] = [
    ["allowed", scope.allowed],
    ["denied", scope.denied],
    ["protected", scope.protected],
  ];
  const paths = pathFields.filter((entry) => entry[1] !== undefined);
  if (paths.length > 0) {
    lines.push("  paths:");
    for (const [field, patterns] of paths) {
      lines.push(`    ${field}:`);
      for (const pattern of patterns ?? []) lines.push(`      - ${JSON.stringify(pattern)}`);
    }
  }
  const hasLimits =
    scope.deletion_denied !== undefined ||
    scope.max_files !== undefined ||
    scope.max_change_groups !== undefined;
  if (hasLimits) {
    lines.push("  limits:");
    if (scope.max_files !== undefined) lines.push(`    max_files: ${String(scope.max_files)}`);
    if (scope.max_change_groups !== undefined) {
      lines.push(`    max_change_groups: ${String(scope.max_change_groups)}`);
    }
    if (scope.deletion_denied !== undefined) {
      lines.push("    deletion_denied:");
      for (const pattern of scope.deletion_denied) lines.push(`      - ${JSON.stringify(pattern)}`);
    }
  }
  const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  await writeFile(configPath, `${prefix}${lines.join("\n")}\n`);
}

/**
 * Request an expansion and decide it, both through the real commands.
 *
 * Two invocations rather than one because that is what the product exposes:
 * requesting and deciding are separate operations, and the digest that binds
 * them is produced by the first and consumed by the second. A fixture that
 * stated the digest would be asserting an identifier it cannot compute.
 *
 * RETURNS the canonical request digest. Nothing in the fixture path needs it,
 * but a denial leaves no applied expansion and no digest change, so without the
 * request's own identifier a test cannot distinguish a recorded refusal from a
 * helper that never ran.
 */
async function applySessionExpansion(args: {
  readonly cliBinAbsPath: string;
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly expansion: FixtureExpansion;
}): Promise<{ readonly requestDigest: string }> {
  const requestArgs = ["scope", "request", "--session", args.sessionId, "--json"];
  for (const pattern of args.expansion.allow ?? []) requestArgs.push("--allow", pattern);
  if (args.expansion.max_files !== undefined) {
    requestArgs.push("--max-files", String(args.expansion.max_files));
  }
  if (args.expansion.max_change_groups !== undefined) {
    requestArgs.push("--max-change-groups", String(args.expansion.max_change_groups));
  }
  const requestResult = await runCliInRepo(args.cliBinAbsPath, args.repoRoot, requestArgs);
  if (requestResult.exitCode !== 0) {
    throw new Error(
      `Fixture setup: \`viberevert ${requestArgs.join(" ")}\` failed (exit ${requestResult.exitCode}).\n` +
        `stdout:\n${requestResult.stdout}\nstderr:\n${requestResult.stderr}`,
    );
  }
  const digest = requestDigestFromJson(requestResult.stdout, "Fixture setup");

  const decideArgs = [
    "scope",
    "decide",
    "--session",
    args.sessionId,
    "--request",
    digest,
    args.expansion.decision === "deny" ? "--deny" : "--allow",
  ];
  const decideResult = await runCliInRepo(args.cliBinAbsPath, args.repoRoot, decideArgs);
  if (decideResult.exitCode !== 0) {
    throw new Error(
      `Fixture setup: \`viberevert scope decide\` failed (exit ${decideResult.exitCode}).\n` +
        `stdout:\n${decideResult.stdout}\nstderr:\n${decideResult.stderr}`,
    );
  }
  return { requestDigest: digest };
}

/**
 * Grant a post-session waiver against a report that already exists.
 *
 * Group ids come from `changeGroupIdForPath`, which requires exactly one match
 * per declared path. The report id comes from the persisted report rather than
 * from the fixture, for the same reason.
 */
async function applySessionWaiver(args: {
  readonly cliBinAbsPath: string;
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly reportJson: string;
  readonly waiver: FixtureWaiver;
}): Promise<void> {
  // ONE parse, shared with group resolution below. See `parsePersistedReport`.
  const report = parsePersistedReport(args.reportJson, "Fixture setup (waiver)");

  // Resolve every group BEFORE issuing any command, so a fixture naming two
  // aliases of one group fails before a request exists rather than after. Two
  // `--group` flags carrying one id would ask the product to waive the same
  // group twice, which is a fixture mistake, not a product question.
  const groupIds: string[] = [];
  for (const path of args.waiver.groups_by_path) {
    const id = changeGroupIdForPath(report, path, "Fixture setup");
    if (groupIds.includes(id)) {
      throw new Error(
        `Fixture setup: \`session.waiver.groups_by_path\` names more than one path in change ` +
          `group ${id}, so \`--group\` would be passed twice for it.\n` +
          "Selection is group-atomic: name ONE path per group.",
      );
    }
    groupIds.push(id);
  }

  const requestArgs = ["scope", "request", "--session", args.sessionId, "--json"];
  // A waiver still goes through a request, because a decision answers a
  // request. The groups it waives are named on the DECISION rather than here.
  // Whether this request also widens anything is not asserted by the helper; the
  // lifecycle test measures the effective-scope digest across the waiver to
  // establish that it does not.
  for (const path of args.waiver.groups_by_path) requestArgs.push("--allow", path);
  const requestResult = await runCliInRepo(args.cliBinAbsPath, args.repoRoot, requestArgs);
  if (requestResult.exitCode !== 0) {
    throw new Error(
      `Fixture setup: \`viberevert scope request\` for the waiver failed (exit ${requestResult.exitCode}).\n` +
        `stdout:\n${requestResult.stdout}\nstderr:\n${requestResult.stderr}`,
    );
  }
  const digest = requestDigestFromJson(requestResult.stdout, "Fixture setup (waiver)");

  const decideArgs = [
    "scope",
    "decide",
    "--session",
    args.sessionId,
    "--request",
    digest,
    "--allow",
    "--report",
    report.reportId,
  ];
  for (const id of groupIds) decideArgs.push("--group", id);
  const decideResult = await runCliInRepo(args.cliBinAbsPath, args.repoRoot, decideArgs);
  if (decideResult.exitCode !== 0) {
    throw new Error(
      `Fixture setup: \`viberevert scope decide\` for the waiver failed (exit ${decideResult.exitCode}).\n` +
        `stdout:\n${decideResult.stdout}\nstderr:\n${decideResult.stderr}`,
    );
  }
}

/**
 * Whether a report needs ALLOW_ONCE verification, decided STRUCTURALLY.
 *
 * Parsed rather than searched. An earlier version tested the serialized text for
 * `"application": "ALLOW_ONCE"`, which depends on whitespace: compact or
 * differently formatted JSON would have slipped past the guard and taken the
 * fail-closed guarantee with it.
 *
 * Hand-rolled to respect this file's design lock. It answers only "is there an
 * ALLOW_ONCE application here", which needs no schema; the verifier module owns
 * everything that does.
 */
function requiresAllowOnceVerification(reportJson: string, waiverExpected: boolean): boolean {
  if (waiverExpected) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reportJson);
  } catch {
    // An unparseable report is not evidence of absence. Requiring verification
    // makes the next step fail loudly rather than writing a golden nobody checked.
    return true;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return true;
  const binding = (parsed as { authority_evaluation_binding?: unknown })
    .authority_evaluation_binding;
  if (typeof binding !== "object" || binding === null || Array.isArray(binding)) return false;
  const applied = (binding as { applied_authority_events?: unknown }).applied_authority_events;
  if (!Array.isArray(applied)) return false;
  return applied.some(
    (event) =>
      typeof event === "object" &&
      event !== null &&
      !Array.isArray(event) &&
      (event as { application?: unknown }).application === "ALLOW_ONCE",
  );
}

/**
 * The persisted digest representation: 64 lowercase hex characters.
 *
 * Duplicated rather than imported. `DIGEST_PATTERN` in
 * `packages/core/src/object-store.ts` is the owner and says the same thing, but
 * this file carries a DESIGN LOCK against pulling workspace dependencies: it
 * lives outside every package and hand-rolls its validation precisely so the
 * fixture machinery does not acquire transitive deps. A duplicated four-token
 * regex is the cheaper of the two prices, and this comment is what keeps the
 * duplication honest.
 */
const CANONICAL_DIGEST = /^[0-9a-f]{64}$/;

/**
 * The request digest, read STRUCTURALLY from `scope request --json`.
 *
 * Parsed as JSON and type-checked, never matched as text. A regex over stdout
 * would silently pick up a digest-shaped substring from a warning or a path,
 * and the fixture would then decide a request that does not exist.
 *
 * Fails closed: anything other than one CANONICALLY FORMED digest at
 * `request_digest`, meaning 64 lowercase hex characters, throws with the
 * payload attached. A fixture that cannot name its own request must stop rather
 * than guess, and a malformed value would be diagnosed much later by `scope
 * decide` as a request that does not exist.
 */
function requestDigestFromJson(stdout: string, context: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `${context}: \`scope request --json\` did not emit JSON.\n` +
        `${error instanceof Error ? error.message : String(error)}\nstdout:\n${stdout}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `${context}: \`scope request --json\` emitted a non-object.\nstdout:\n${stdout}`,
    );
  }
  const digest = (parsed as { request_digest?: unknown }).request_digest;
  // EXACT, not merely non-blank. A malformed digest returned here would be
  // handed to `scope decide`, which would refuse it with a message about a
  // request that does not exist, and the fixture author would go looking for a
  // missing request rather than for a broken parse. Validate at the boundary
  // where the fact is known.
  if (typeof digest !== "string" || !CANONICAL_DIGEST.test(digest)) {
    throw new Error(
      `${context}: \`scope request --json\` emitted no usable \`request_digest\`.\n` +
        "Expected 64 lowercase hex characters; a fixture never states a digest, " +
        `so there is nothing to fall back to.\nstdout:\n${stdout}`,
    );
  }
  return digest;
}

/**
 * The ONE change group a path belongs to, resolved from a persisted report.
 *
 * A fixture names a path because it cannot know a `change_group_id`: the id is
 * a digest the contribution derives, and stating one would inject the very
 * identifier the pipeline exists to produce.
 *
 * Requires EXACTLY ONE match and fails closed otherwise. Zero means the fixture
 * names a path no group covers, which usually means the diff and the waiver
 * disagree. More than one means the path is ambiguous, and waiving an
 * arbitrarily chosen group would make the golden pin whichever one the
 * iteration order happened to reach. Both messages name the path and what was
 * found, because the person reading them is editing a fixture.
 */
/**
 * A persisted report, parsed ONCE and validated contextually.
 *
 * One parse rather than two. `applySessionWaiver` needs `report_id` and
 * `changeGroupIdForPath` needs the group index, and parsing separately in each
 * meant two different validation strengths over one document: a report that was
 * structurally broken could satisfy one reader and silently read as empty to the
 * other.
 */
interface ParsedReport {
  readonly reportId: string;
  /** Path to the distinct change groups covering it. */
  readonly groupsByPath: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Parse and index a persisted report, failing CONTEXTUALLY.
 *
 * Malformed evidence must never read as "no group covers this path". That
 * conflation is the dangerous one: the waiver would then report a fixture
 * authoring mistake when the real fault is a broken or unexpected report, and
 * the author would go edit a correct `groups_by_path`.
 */
function parsePersistedReport(reportJson: string, context: string): ParsedReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reportJson);
  } catch (error) {
    throw new Error(
      `${context}: the persisted report is not valid JSON.\n` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${context}: the persisted report is not a JSON object.`);
  }
  const root = parsed as { report_id?: unknown; integrity_events?: unknown };
  if (typeof root.report_id !== "string" || root.report_id.trim().length === 0) {
    throw new Error(`${context}: the persisted report carries no \`report_id\`.`);
  }
  // ABSENT is legal and means no authority was evaluated. PRESENT-but-not-an-
  // array is malformed and must say so rather than index to nothing.
  const events = root.integrity_events;
  if (events !== undefined && !Array.isArray(events)) {
    throw new Error(
      `${context}: the persisted report's \`integrity_events\` is ${
        events === null ? "null" : typeof events
      }, not an array.`,
    );
  }
  const groupsByPath = new Map<string, Set<string>>();
  for (const [index, rawEvent] of (events ?? []).entries()) {
    if (typeof rawEvent !== "object" || rawEvent === null || Array.isArray(rawEvent)) {
      throw new Error(`${context}: \`integrity_events[${String(index)}]\` is not an object.`);
    }
    const subject = (rawEvent as { subject?: unknown }).subject;
    if (subject === undefined) continue;
    if (typeof subject !== "object" || subject === null || Array.isArray(subject)) {
      throw new Error(
        `${context}: \`integrity_events[${String(index)}].subject\` is not an object.`,
      );
    }
    const typed = subject as { kind?: unknown; groups?: unknown };
    if (typed.kind !== "change_groups") continue;
    if (!Array.isArray(typed.groups)) {
      throw new Error(
        `${context}: \`integrity_events[${String(index)}].subject\` is a change_groups subject ` +
          "with no `groups` array.",
      );
    }
    for (const [groupIndex, rawGroup] of typed.groups.entries()) {
      const where = `integrity_events[${String(index)}].subject.groups[${String(groupIndex)}]`;
      if (typeof rawGroup !== "object" || rawGroup === null || Array.isArray(rawGroup)) {
        throw new Error(`${context}: \`${where}\` is not an object.`);
      }
      const group = rawGroup as { change_group_id?: unknown; paths?: unknown };
      if (typeof group.change_group_id !== "string" || group.change_group_id.length === 0) {
        throw new Error(`${context}: \`${where}.change_group_id\` is missing or not a string.`);
      }
      if (!Array.isArray(group.paths)) {
        throw new Error(`${context}: \`${where}.paths\` is missing or not an array.`);
      }
      for (const [pathIndex, rawPath] of group.paths.entries()) {
        if (typeof rawPath !== "object" || rawPath === null || Array.isArray(rawPath)) {
          throw new Error(`${context}: \`${where}.paths[${String(pathIndex)}]\` is not an object.`);
        }
        const value = (rawPath as { path?: unknown }).path;
        if (typeof value !== "string" || value.length === 0) {
          throw new Error(
            `${context}: \`${where}.paths[${String(pathIndex)}].path\` is missing or not a string.`,
          );
        }
        const existing = groupsByPath.get(value);
        if (existing === undefined) groupsByPath.set(value, new Set([group.change_group_id]));
        else existing.add(group.change_group_id);
      }
    }
  }
  return { reportId: root.report_id, groupsByPath };
}

function changeGroupIdForPath(report: ParsedReport, path: string, context: string): string {
  const found = [...(report.groupsByPath.get(path) ?? [])];
  if (found.length === 1) return found[0] as string;
  if (found.length === 0) {
    throw new Error(
      `${context}: no change group in the report covers \`${path}\`.\n` +
        "A waiver names a path the session actually changed; check `diff.patch` against `session.waiver.groups_by_path`.",
    );
  }
  throw new Error(
    `${context}: \`${path}\` is covered by ${String(found.length)} change groups (${found.join(", ")}).\n` +
      "Waiving one of several would make the golden depend on iteration order. Name a path that belongs to exactly one group.",
  );
}

/**
 * Append a `project_policy:` block to the config `init` wrote.
 *
 * Follows `patchSessionScopeInConfig` exactly, for the same reason: emit YAML
 * and let the real loader validate it, so a malformed policy fails at
 * `viberevert start` with the message a user would see rather than being
 * accepted by a schema the fixture bypassed.
 *
 * `when` is emitted generically from its own keys rather than field by field.
 * The alternative, a typed emitter per predicate, would be a second copy of
 * `project_policy.rules[].when` that drifts from the schema; emitting whatever
 * the fixture declared and letting the strict loader refuse an unknown
 * predicate keeps the loader the only authority on what a predicate is.
 *
 * LOSSLESS OR REFUSE. Every key and every string goes through
 * `JSON.stringify`, which YAML 1.2 reads as a quoted scalar, so a value can
 * never change the document's STRUCTURE on its way to the loader. A value this
 * emitter cannot represent exactly is refused rather than coerced: a nested
 * object would otherwise serialize as `[object Object]` and the fixture would
 * silently test a predicate nobody wrote.
 *
 * NON-FINITE NUMBERS ARE REFUSED for the same reason, and they are the case
 * "lossless" would otherwise have been wrong about: `JSON.stringify(NaN)` and
 * `JSON.stringify(Infinity)` both yield `null`, so emitting them would quietly
 * substitute a different value rather than fail.
 *
 * A quoted scalar is not a weaker statement than a bare one. `"DENY"` and
 * `DENY` both parse to the string `DENY`, and the enum accepts either.
 */
async function patchProjectPolicyInConfig(
  repoRoot: string,
  policy: FixtureProjectPolicy,
): Promise<void> {
  const configPath = join(repoRoot, ".viberevert.yml");
  const existing = await readFile(configPath, "utf8");
  // A duplicate root key is ambiguous or outright invalid depending on the
  // parser, so what the fixture ends up declaring is not something this emitter
  // can state. Refuse rather than guess which block wins.
  if (/^project_policy:/m.test(existing)) {
    throw new Error(
      `Fixture setup: \`${configPath}\` already declares \`project_policy\`.\n` +
        "A duplicate root key is ambiguous or invalid, so a second block is refused.",
    );
  }
  /** A value this emitter can write WITHOUT changing it. */
  const isEmittableScalar = (v: unknown): v is string | number | boolean =>
    typeof v === "string" ||
    typeof v === "boolean" ||
    // Finite only. `JSON.stringify` maps NaN and both infinities to `null`, so
    // emitting one would substitute a different value silently.
    (typeof v === "number" && Number.isFinite(v));

  const describe = (v: unknown): string => {
    if (v === null) return "null";
    if (typeof v === "number") return Number.isNaN(v) ? "NaN" : String(v);
    return typeof v;
  };

  const lines: string[] = ["project_policy:", "  rules:"];
  for (const rule of policy.rules) {
    lines.push(`    - id: ${JSON.stringify(rule.id)}`);
    lines.push(`      decision: ${JSON.stringify(rule.decision)}`);
    lines.push("      when:");
    for (const [predicate, value] of Object.entries(rule.when)) {
      if (Array.isArray(value)) {
        lines.push(`        ${JSON.stringify(predicate)}:`);
        for (const item of value) {
          if (!isEmittableScalar(item)) {
            throw new Error(
              `Fixture setup.json: \`session.policy\` rule \`${rule.id}\` predicate ` +
                `\`${predicate}\` has a list item of ${describe(item)}, which this emitter ` +
                "cannot write without changing it.",
            );
          }
          lines.push(`          - ${JSON.stringify(item)}`);
        }
      } else if (isEmittableScalar(value)) {
        lines.push(`        ${JSON.stringify(predicate)}: ${JSON.stringify(value)}`);
      } else {
        throw new Error(
          `Fixture setup.json: \`session.policy\` rule \`${rule.id}\` predicate \`${predicate}\` ` +
            `is ${describe(value)}, which this emitter cannot write without changing it.\n` +
            "Predicates take finite scalars or lists of them; an object becomes [object Object] " +
            "and NaN or Infinity becomes null.",
        );
      }
    }
  }
  const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
  await writeFile(configPath, `${prefix}${lines.join("\n")}\n`);
}

/**
 * The one session directory `viberevert start` created.
 *
 * Asserts exactly one, for the same reason `findPersistedReport` does: zero or
 * several is a fixture-setup bug, and failing here names it rather than
 * letting a later `--since` resolve against the wrong session.
 */
async function findStartedSessionId(repoRoot: string): Promise<string> {
  const sessionsDir = join(repoRoot, ".viberevert", "sessions");
  const ids = (await readdirSafe(sessionsDir)).filter((name) => SESS_DIR_RE.test(name));
  if (ids.length !== 1) {
    throw new Error(
      `Fixture setup: expected exactly 1 session under ${sessionsDir}, found ${ids.length}`,
    );
  }
  const [only] = ids;
  if (only === undefined) throw new Error("unreachable: ids.length === 1");
  return only;
}

/**
 * Locate the persisted `report.json` the CLI just wrote. Checks
 * ad-hoc storage first (`.viberevert/reports/rpt_<ULID>/report.json`),
 * then session-bound (`.viberevert/sessions/sess_<ULID>/report.json`).
 *
 * Asserts exactly one report exists across both locations. Throws
 * with a precise message on zero or multiple — both are fixture-
 * setup bugs (the harness should have driven the CLI to produce
 * exactly one report).
 */
async function findPersistedReport(repoRoot: string): Promise<string> {
  const candidates: string[] = [];

  const reportsDir = join(repoRoot, ".viberevert", "reports");
  const rptEntries = await readdirSafe(reportsDir);
  for (const name of rptEntries) {
    if (!RPT_DIR_RE.test(name)) continue;
    candidates.push(join(reportsDir, name, "report.json"));
  }

  const sessionsDir = join(repoRoot, ".viberevert", "sessions");
  const sessEntries = await readdirSafe(sessionsDir);
  for (const name of sessEntries) {
    if (!SESS_DIR_RE.test(name)) continue;
    const candidate = join(sessionsDir, name, "report.json");
    // Session dirs always exist after `viberevert start`, but they
    // only contain `report.json` after `viberevert check` runs
    // against that session. Probe with readFile + ignore-ENOENT.
    try {
      await readFile(candidate, "utf8");
      candidates.push(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  if (candidates.length === 0) {
    throw new Error(`No persisted report.json found under ${repoRoot}/.viberevert/`);
  }
  if (candidates.length > 1) {
    throw new Error(
      `Expected exactly 1 persisted report.json under ${repoRoot}/.viberevert/, found ${candidates.length}:\n  ${candidates.join("\n  ")}`,
    );
  }
  // Length === 1; non-null assertion would be cleaner but the
  // codebase prefers explicit narrowing.
  const [only] = candidates;
  if (only === undefined) {
    throw new Error("unreachable: candidates.length === 1 but candidates[0] is undefined");
  }
  return only;
}

/**
 * `readdir` that returns `[]` on ENOENT instead of throwing. Used
 * to probe `.viberevert/reports/` and `.viberevert/sessions/` which
 * may or may not exist depending on which CLI commands ran.
 */
async function readdirSafe(absDir: string): Promise<readonly string[]> {
  try {
    return await readdir(absDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * In verify mode: byte-compare `actualContent` to the file at
 * `expectedPath` and throw with a diff-friendly message on mismatch.
 *
 * In regen mode: write `actualContent` to `expectedPath`. Parent dir
 * was created by the caller (`mkdir(expectedDir, { recursive: true })`
 * in runFixture).
 *
 * UTF-8 throughout. Files committed to git are LF-pinned via
 * .gitattributes, so byte equality is consistent across platforms.
 */
async function verifyOrWrite(
  expectedPath: string,
  actualContent: string,
  mode: FixtureMode,
): Promise<void> {
  if (mode === "regen") {
    await writeFile(expectedPath, actualContent);
    return;
  }
  let expectedContent: string;
  try {
    expectedContent = await readFile(expectedPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `Expected fixture artifact missing: ${expectedPath}\nRun \`pnpm regen-goldens\` to create it (review the diff before committing).`,
      );
    }
    throw err;
  }
  if (actualContent !== expectedContent) {
    throw new Error(
      `Fixture artifact byte mismatch at ${expectedPath}\n` +
        `--- expected (${expectedContent.length} bytes)\n` +
        `${expectedContent}\n` +
        `--- actual (${actualContent.length} bytes)\n` +
        `${actualContent}\n` +
        `Re-run \`pnpm regen-goldens\` if this change is intentional (and review the diff carefully).`,
    );
  }
}

// =============================================================================
// FixtureSetup runtime validator (hand-rolled, no zod)
//
// All property accesses on the parsed object use DOT notation via
// per-validator typed-optional-fields shapes (`RawFixtureSetup` /
// `RawFixtureFile`, declared just above each validator). This
// satisfies BOTH conflicting rules:
//   - TypeScript's `noPropertyAccessFromIndexSignature` (enforced
//     by the CLI package's tsconfig, which includes this file via
//     the `tests/fixtures/**/*.ts` glob): the rule forbids dot
//     access on `Record<string, unknown>` index signatures; dot
//     access on a declared property (even optional, even typed
//     `unknown`) is allowed.
//   - Biome's `useLiteralKeys`: prefers `obj.foo` over `obj["foo"]`
//     when the key is a string literal.
// The conflict only arises on `Record<string, unknown>`; typed
// shapes sidestep it entirely. Bonus: typos in the validator
// (`obj.fles` instead of `obj.files`) become compile-time errors
// instead of silent `unknown`.
// =============================================================================

/**
 * Raw-shape cast target for `validateFixtureSetup`. Every field is
 * declared as optional `unknown` so dot access compiles cleanly
 * under both TS strict rules and biome's `useLiteralKeys`; runtime
 * checks below narrow each value before use.
 */
interface RawFixtureSetup {
  files?: unknown;
  git_init?: unknown;
  checkpoint?: unknown;
  checkpoint_name?: unknown;
  task?: unknown;
  pre_checkpoint_changes?: unknown;
  pre_checkpoint_untracked_files?: unknown;
  frameworks?: unknown;
  session?: unknown;
  expected_check_exit_code?: unknown;
}

interface RawFixtureSession {
  scope?: unknown;
  intent?: unknown;
  policy?: unknown;
  expansion?: unknown;
  waiver?: unknown;
}

interface RawFixtureProjectPolicyRule {
  id?: unknown;
  decision?: unknown;
  when?: unknown;
}

interface RawFixtureExpansion {
  allow?: unknown;
  max_files?: unknown;
  max_change_groups?: unknown;
  decision?: unknown;
}

interface RawFixtureWaiver {
  groups_by_path?: unknown;
  expected_first_check_exit_code?: unknown;
}

interface RawFixtureSessionScope {
  allowed?: unknown;
  denied?: unknown;
  protected?: unknown;
  deletion_denied?: unknown;
  max_files?: unknown;
  max_change_groups?: unknown;
}

function validatePatternArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string" && s.trim().length > 0)) {
    throw new Error(`Fixture setup.json: \`${label}\` must be an array of non-empty strings`);
  }
  return value as readonly string[];
}

/**
 * Reject a key the capability registry does not declare.
 *
 * The reason this exists at all: a misspelled `protcted` used to be ignored,
 * so a fixture written to pin protected-path behavior would silently declare
 * nothing and its golden would pin the ABSENCE of the thing it was written for.
 * A green suite would then be evidence of nothing.
 */
function rejectUnknownCapabilities(
  value: object,
  declared: readonly string[],
  label: string,
  sourcePath: string,
): void {
  const unknown = unknownCapabilityKeys(value, declared);
  if (unknown.length > 0) {
    throw new Error(
      `Fixture setup.json: \`${label}\` declares unknown ${unknown.length === 1 ? "key" : "keys"} ` +
        `${unknown.map((k) => `\`${k}\``).join(", ")} at ${sourcePath}.\n` +
        `Declared: ${declared.join(", ")}. Add the capability to \`tests/fixtures/capabilities.ts\` if it is real.`,
    );
  }
}

/**
 * Reject a key outside an exact STRUCTURAL field set.
 *
 * Separate from `rejectUnknownCapabilities` because the remediation differs and
 * the wrong one sends people to the wrong file. A policy rule's fields are
 * structure within a capability, not capabilities, so "add it to
 * capabilities.ts" would be actively misleading advice.
 */
function rejectUnknownFields(
  value: object,
  declared: readonly string[],
  label: string,
  sourcePath: string,
): void {
  const unknown = unknownCapabilityKeys(value, declared);
  if (unknown.length > 0) {
    throw new Error(
      `Fixture setup.json: \`${label}\` declares unknown ${unknown.length === 1 ? "field" : "fields"} ` +
        `${unknown.map((k) => `\`${k}\``).join(", ")} at ${sourcePath}.\n` +
        `This object takes exactly: ${declared.join(", ")}. These are structural fields rather than ` +
        "fixture capabilities, so they are NOT declared in `tests/fixtures/capabilities.ts`; " +
        "widen `POLICY_RULE_FIELDS` in this file if the field is real.",
    );
  }
}

/**
 * A policy rule's exact fields.
 *
 * Deliberately NOT in `capabilities.ts`. The census answers "is this fixture
 * capability exercised by some fixture", and a rule's fields are structure
 * within one capability rather than capabilities themselves. They still have to
 * be checked, because an unchecked misspelling is discarded before the real
 * loader can refuse it.
 */
const POLICY_RULE_FIELDS = ["id", "decision", "when"] as const;

/**
 * A non-negative integer. Zero is ACCEPTED and is a real constraint.
 *
 * `max_deletions: 0` means no deletion is permitted, which is different from
 * declaring no budget at all, so zero must not be rejected or treated as
 * absent.
 *
 * `Number.isSafeInteger` rather than `Number.isInteger`: a budget beyond
 * 2^53-1 cannot round-trip through JSON, so the value the loader reads would
 * not be the value the fixture wrote. `isInteger` accepts those silently.
 */
function validateNonNegativeInteger(value: unknown, label: string, sourcePath: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Fixture setup.json: \`${label}\` must be a non-negative safe integer at ${sourcePath}`,
    );
  }
  return value;
}

function validateFixtureProjectPolicy(value: unknown, sourcePath: string): FixtureProjectPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Fixture setup.json: \`session.policy\` must be an object at ${sourcePath}`);
  }
  rejectUnknownCapabilities(value, POLICY_CAPABILITIES, "session.policy", sourcePath);
  const rules = (value as { rules?: unknown }).rules;
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new Error(
      `Fixture setup.json: \`session.policy.rules\` must be a non-empty array at ${sourcePath}`,
    );
  }
  return {
    rules: rules.map((rule, index) => {
      if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
        throw new Error(
          `Fixture setup.json: \`session.policy.rules[${String(index)}]\` must be an object at ${sourcePath}`,
        );
      }
      // An exact key set, NOT a capability: a rule's fields are not something
      // the census counts, but a misspelled one must still fail. Without this
      // the destructure below would silently discard `decison` and the fixture
      // would declare a rule the loader never sees the decision for.
      rejectUnknownFields(
        rule,
        POLICY_RULE_FIELDS,
        `session.policy.rules[${String(index)}]`,
        sourcePath,
      );
      const { id, decision, when } = rule as RawFixtureProjectPolicyRule;
      if (typeof id !== "string" || id.trim().length === 0) {
        throw new Error(
          `Fixture setup.json: \`session.policy.rules[${String(index)}].id\` must be a non-empty string at ${sourcePath}`,
        );
      }
      if (typeof decision !== "string" || decision.trim().length === 0) {
        throw new Error(
          `Fixture setup.json: \`session.policy.rules[${String(index)}].decision\` must be a non-empty string at ${sourcePath}`,
        );
      }
      if (typeof when !== "object" || when === null || Array.isArray(when)) {
        throw new Error(
          `Fixture setup.json: \`session.policy.rules[${String(index)}].when\` must be an object at ${sourcePath}`,
        );
      }
      // `decision` and the `when` predicates are NOT validated against an enum
      // here on purpose: the real loader owns that vocabulary, and a second
      // copy would drift from it. A bad value fails at `viberevert start`.
      return { id, decision, when: when as Readonly<Record<string, unknown>> };
    }),
  };
}

function validateFixtureExpansion(value: unknown, sourcePath: string): FixtureExpansion {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Fixture setup.json: \`session.expansion\` must be an object at ${sourcePath}`);
  }
  rejectUnknownCapabilities(value, EXPANSION_CAPABILITIES, "session.expansion", sourcePath);
  const raw = value as RawFixtureExpansion;
  const decision = raw.decision;
  if (decision !== undefined && decision !== "allow" && decision !== "deny") {
    throw new Error(
      `Fixture setup.json: \`session.expansion.decision\` must be "allow" or "deny" at ${sourcePath}`,
    );
  }
  const expansion: FixtureExpansion = {
    ...(raw.allow !== undefined
      ? { allow: validatePatternArray(raw.allow, "session.expansion.allow") }
      : {}),
    ...(raw.max_files !== undefined
      ? {
          max_files: validateNonNegativeInteger(
            raw.max_files,
            "session.expansion.max_files",
            sourcePath,
          ),
        }
      : {}),
    ...(raw.max_change_groups !== undefined
      ? {
          max_change_groups: validateNonNegativeInteger(
            raw.max_change_groups,
            "session.expansion.max_change_groups",
            sourcePath,
          ),
        }
      : {}),
    ...(decision !== undefined ? { decision } : {}),
  };
  // `scope request` requires something to request. An expansion declaring only
  // a decision would refuse at the command with a message about flags, which
  // points at the harness rather than at the fixture.
  if (
    expansion.allow === undefined &&
    expansion.max_files === undefined &&
    expansion.max_change_groups === undefined
  ) {
    throw new Error(
      `Fixture setup.json: \`session.expansion\` must request at least one of ` +
        `\`allow\`, \`max_files\` or \`max_change_groups\` at ${sourcePath}`,
    );
  }
  return expansion;
}

function validateFixtureWaiver(value: unknown, sourcePath: string): FixtureWaiver {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Fixture setup.json: \`session.waiver\` must be an object at ${sourcePath}`);
  }
  rejectUnknownCapabilities(value, WAIVER_CAPABILITIES, "session.waiver", sourcePath);
  const raw = value as RawFixtureWaiver;
  const groups = validatePatternArray(raw.groups_by_path, "session.waiver.groups_by_path");
  if (groups.length === 0) {
    throw new Error(
      `Fixture setup.json: \`session.waiver.groups_by_path\` must name at least one path at ${sourcePath}`,
    );
  }
  // A repeated path would pass `--group <id>` twice for one group. Caught here
  // for the literal case; two DIFFERENT paths resolving to the same group is
  // only knowable once a report exists, and `applySessionWaiver` refuses it
  // there.
  const duplicate = groups.find((path, index) => groups.indexOf(path) !== index);
  if (duplicate !== undefined) {
    throw new Error(
      `Fixture setup.json: \`session.waiver.groups_by_path\` repeats \`${duplicate}\` at ${sourcePath}.`,
    );
  }
  const first = raw.expected_first_check_exit_code;
  if (first !== 0 && first !== 2) {
    throw new Error(
      `Fixture setup.json: \`session.waiver.expected_first_check_exit_code\` must be 0 or 2 at ${sourcePath}.\n` +
        "Exit 1 is never a valid fixture-expected outcome; it indicates a tool bug.",
    );
  }
  return { groups_by_path: groups, expected_first_check_exit_code: first };
}

function validateFixtureSession(value: unknown, sourcePath: string): FixtureSession {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Fixture setup.json: \`session\` must be an object at ${sourcePath}`);
  }
  rejectUnknownCapabilities(value, SESSION_CAPABILITIES, "session", sourcePath);
  const raw = value as RawFixtureSession;
  const scopeValue = raw.scope;
  if (typeof scopeValue !== "object" || scopeValue === null || Array.isArray(scopeValue)) {
    throw new Error(`Fixture setup.json: \`session.scope\` must be an object at ${sourcePath}`);
  }
  rejectUnknownCapabilities(scopeValue, SCOPE_CAPABILITIES, "session.scope", sourcePath);
  const rawScope = scopeValue as RawFixtureSessionScope;
  const scope: FixtureSessionScope = {
    ...(rawScope.allowed !== undefined
      ? { allowed: validatePatternArray(rawScope.allowed, "session.scope.allowed") }
      : {}),
    ...(rawScope.denied !== undefined
      ? { denied: validatePatternArray(rawScope.denied, "session.scope.denied") }
      : {}),
    ...(rawScope.protected !== undefined
      ? { protected: validatePatternArray(rawScope.protected, "session.scope.protected") }
      : {}),
    ...(rawScope.deletion_denied !== undefined
      ? {
          deletion_denied: validatePatternArray(
            rawScope.deletion_denied,
            "session.scope.deletion_denied",
          ),
        }
      : {}),
    ...(rawScope.max_files !== undefined
      ? {
          max_files: ((): number => {
            if (typeof rawScope.max_files !== "number" || !Number.isInteger(rawScope.max_files)) {
              throw new Error(
                `Fixture setup.json: \`session.scope.max_files\` must be an integer at ${sourcePath}`,
              );
            }
            return rawScope.max_files;
          })(),
        }
      : {}),
    ...(rawScope.max_change_groups !== undefined
      ? {
          max_change_groups: validateNonNegativeInteger(
            rawScope.max_change_groups,
            "session.scope.max_change_groups",
            sourcePath,
          ),
        }
      : {}),
  };
  if (Object.keys(scope).length === 0) {
    // The real loader refuses a scope that declares nothing, so a fixture
    // declaring nothing would fail at `start` with a message about config
    // rather than about the fixture. Fail here instead.
    throw new Error(
      `Fixture setup.json: \`session.scope\` must declare at least one field at ${sourcePath}`,
    );
  }
  const intentValue = raw.intent;
  if (
    intentValue !== undefined &&
    (typeof intentValue !== "string" || intentValue.trim().length === 0)
  ) {
    throw new Error(
      `Fixture setup.json: \`session.intent\` must be a non-empty string when set at ${sourcePath}`,
    );
  }
  const policyValue = raw.policy;
  const expansionValue = raw.expansion;
  const waiverValue = raw.waiver;
  return {
    scope,
    ...(typeof intentValue === "string" ? { intent: intentValue } : {}),
    ...(policyValue !== undefined
      ? { policy: validateFixtureProjectPolicy(policyValue, sourcePath) }
      : {}),
    ...(expansionValue !== undefined
      ? { expansion: validateFixtureExpansion(expansionValue, sourcePath) }
      : {}),
    ...(waiverValue !== undefined
      ? { waiver: validateFixtureWaiver(waiverValue, sourcePath) }
      : {}),
  };
}

function validateFixtureSetup(parsed: unknown, sourcePath: string): FixtureSetup {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Fixture setup.json must be an object at ${sourcePath}`);
  }
  const obj = parsed as RawFixtureSetup;

  const filesValue = obj.files;
  if (!Array.isArray(filesValue)) {
    throw new Error(`Fixture setup.json: \`files\` must be an array at ${sourcePath}`);
  }
  const files = filesValue.map((f, i) => validateFixtureFile(f, `${sourcePath}: files[${i}]`));

  if (obj.git_init !== true) {
    throw new Error(`Fixture setup.json: \`git_init\` must be literal \`true\` at ${sourcePath}`);
  }

  const checkpointValue = obj.checkpoint;
  if (typeof checkpointValue !== "boolean") {
    throw new Error(`Fixture setup.json: \`checkpoint\` must be boolean at ${sourcePath}`);
  }

  // checkpoint_name (when set) MUST be a non-empty, non-whitespace
  // string — it flows directly into a `--name` CLI argument and the
  // checkpoint command would reject blank/whitespace values later
  // anyway. Failing here at fixture-validation time gives a clearer
  // error pointing at setup.json rather than at a "viberevert
  // checkpoint failed" wrapping.
  const checkpointNameValue = obj.checkpoint_name;
  if (
    checkpointNameValue !== undefined &&
    (typeof checkpointNameValue !== "string" || checkpointNameValue.trim().length === 0)
  ) {
    throw new Error(
      `Fixture setup.json: \`checkpoint_name\` must be a non-empty string when set at ${sourcePath}`,
    );
  }

  const taskValue = obj.task;
  if (taskValue !== undefined && typeof taskValue !== "string") {
    throw new Error(`Fixture setup.json: \`task\` must be string when set at ${sourcePath}`);
  }

  let pre_checkpoint_changes: readonly FixtureFile[] | undefined;
  const preChangesValue = obj.pre_checkpoint_changes;
  if (preChangesValue !== undefined) {
    if (!Array.isArray(preChangesValue)) {
      throw new Error(
        `Fixture setup.json: \`pre_checkpoint_changes\` must be an array when set at ${sourcePath}`,
      );
    }
    pre_checkpoint_changes = preChangesValue.map((f, i) =>
      validateFixtureFile(f, `${sourcePath}: pre_checkpoint_changes[${i}]`),
    );
  }

  let pre_checkpoint_untracked_files: readonly FixtureFile[] | undefined;
  const preUntrackedValue = obj.pre_checkpoint_untracked_files;
  if (preUntrackedValue !== undefined) {
    if (!Array.isArray(preUntrackedValue)) {
      throw new Error(
        `Fixture setup.json: \`pre_checkpoint_untracked_files\` must be an array when set at ${sourcePath}`,
      );
    }
    pre_checkpoint_untracked_files = preUntrackedValue.map((f, i) =>
      validateFixtureFile(f, `${sourcePath}: pre_checkpoint_untracked_files[${i}]`),
    );
  }

  // frameworks (when set) MUST be an array of non-empty strings.
  // An EMPTY array is explicitly allowed and signals "force no
  // frameworks" — `[].every(...) === true` naturally accepts this.
  // patchFrameworksInConfig emits the canonical inline form
  // `frameworks: []\n` for the empty case.
  let frameworks: readonly string[] | undefined;
  const frameworksValue = obj.frameworks;
  if (frameworksValue !== undefined) {
    if (
      !Array.isArray(frameworksValue) ||
      !frameworksValue.every((s) => typeof s === "string" && s.trim().length > 0)
    ) {
      throw new Error(
        `Fixture setup.json: \`frameworks\` must be an array of non-empty strings; an empty array is allowed to force no frameworks (${sourcePath})`,
      );
    }
    frameworks = frameworksValue as readonly string[];
  }

  let session: FixtureSession | undefined;
  if (obj.session !== undefined) {
    session = validateFixtureSession(obj.session, sourcePath);
    if (checkpointValue) {
      throw new Error(
        `Fixture setup.json: \`session\` and \`checkpoint: true\` are mutually exclusive at ${sourcePath} (\`viberevert start\` captures its own inner checkpoint)`,
      );
    }
  }

  const exitCodeValue = obj.expected_check_exit_code;
  if (exitCodeValue !== 0 && exitCodeValue !== 2) {
    throw new Error(
      `Fixture setup.json: \`expected_check_exit_code\` must be literal 0 or 2 at ${sourcePath} (exit 1 is never a valid fixture outcome)`,
    );
  }

  return {
    files,
    git_init: true,
    checkpoint: checkpointValue,
    ...(typeof checkpointNameValue === "string" ? { checkpoint_name: checkpointNameValue } : {}),
    ...(typeof taskValue === "string" ? { task: taskValue } : {}),
    ...(pre_checkpoint_changes !== undefined ? { pre_checkpoint_changes } : {}),
    ...(pre_checkpoint_untracked_files !== undefined ? { pre_checkpoint_untracked_files } : {}),
    ...(frameworks !== undefined ? { frameworks } : {}),
    ...(session !== undefined ? { session } : {}),
    // exitCodeValue is typed `unknown` and TS can't narrow `unknown`
    // through negative-equality checks; the runtime check above
    // proves it is 0 or 2, so the cast is sound.
    expected_check_exit_code: exitCodeValue as 0 | 2,
  };
}

/**
 * Raw-shape cast target for `validateFixtureFile`. See the
 * RawFixtureSetup docstring for the design rationale.
 */
interface RawFixtureFile {
  path?: unknown;
  content?: unknown;
}

function validateFixtureFile(parsed: unknown, source: string): FixtureFile {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${source} must be an object`);
  }
  const obj = parsed as RawFixtureFile;
  const pathValue = obj.path;
  const contentValue = obj.content;

  if (typeof pathValue !== "string" || pathValue.length === 0) {
    throw new Error(`${source}.path must be a non-empty string`);
  }

  const segments = pathValue.split("/");
  const lowerPath = pathValue.toLowerCase();

  // Path safety: reject paths that aren't safe repo-relative POSIX
  // file paths. Without these checks, a malformed setup.json could:
  //   - escape the temp repo (`/etc/passwd`, `../../../foo`, `C:/foo`,
  //     `foo:bar` alternate-data-stream on Windows NTFS)
  //   - corrupt the harness's git state (`.git/config`, `.GIT/config`
  //     on case-insensitive filesystems)
  //   - confuse the writer with directory-like paths (`.`, `foo/`,
  //     `foo//bar`, `foo/./bar`)
  //
  // The unified segments check (length===0 / "." / "..") subsumes
  // standalone checks for trailing-slash, dot, and dotdot variants —
  // any path whose split-on-"/" produces an empty / "." / ".."
  // segment is rejected. Includes-":" covers BOTH Windows drive
  // letters AND ADS-style names. Case-insensitive `.git`/`.git/`
  // covers NTFS where `.GIT/config` would otherwise slip through.
  //
  // `.gitignore` is explicitly allowed — sibling of `.git/`, not
  // inside (the prefix check is `.git/` with the trailing slash).
  if (
    pathValue.startsWith("/") ||
    pathValue.includes(":") ||
    pathValue.includes("\\") ||
    segments.some((segment) => segment.length === 0 || segment === "." || segment === "..") ||
    lowerPath === ".git" ||
    lowerPath.startsWith(".git/")
  ) {
    throw new Error(`${source}.path must be a safe repo-relative POSIX file path`);
  }

  if (typeof contentValue !== "string") {
    throw new Error(`${source}.content must be a string`);
  }

  return { path: pathValue, content: contentValue };
}

// =============================================================================
// Receipt-fixture extension (M D Step 8)
//
// Parallel public entrypoint `runReceiptFixture` for the M D rollback-receipt
// golden fixtures. Lives in the same file as the report-fixture machinery
// (NOT extracted to a sibling module) because the locked env-var constants
// + private helpers (runCliInRepo, initGitRepo, writeFixtureFiles,
// verifyOrWrite, validateFixtureFile) are SHARED with the report path, and
// the file-header lock makes that sharing canonical.
//
// =============================================================================
// Receipt-fixture design (locked per Step 8 Substep B)
// =============================================================================
//
// 1. **Refusal vs receipt-producing split is by `expected_receipt`, NOT
//    by exit code.** Lock #16 (M D Step 7) decouples the two: an apply
//    attempt that reaches the receipt-build stage writes a receipt
//    regardless of whether restoreCheckpoint succeeded. So a fixture can
//    have `expected_rollback_exit_code: 1` AND `expected_receipt: true`
//    (e.g., extraction-conflict failures). The harness branches on the
//    explicit `expected_receipt` flag — never on exit code as a proxy.
//
// 2. **Validator cross-checks on exit-code × expected_receipt × mode.**
//      - `expected_receipt: false` ⇒ exit code MUST be 1 (refusals
//        never exit 0).
//      - `expected_receipt: true` + `mode: dry_run` + `force: true` is
//        impossible (--force without --apply triggers the CLI's
//        flag-validation refusal in rollback.ts BEFORE any receipt is
//        built).
//      - `expected_receipt: true` + `mode: dry_run` requires exit 0
//        (D66: successful dry-run always exits 0).
//
// 3. **Receipt-producing scenarios run THREE times per fixture.** Each
//    format flag (terminal / markdown / json) gets a fresh setup-and-end
//    sequence because `viberevert rollback --apply` mutates state and
//    D70 blocks re-apply. Dry-run scenarios technically could share one
//    setup but use the same fresh-per-format discipline for shape
//    uniformity.
//
// 4. **JSON byte-identity assertion between stdout and persisted file.**
//    Per `rollback.ts`'s `writeReceiptAtomically` + `--json` rendering
//    path, the stdout `JSON.stringify(receipt, null, 2) + "\n"` is
//    byte-identical to the persisted file content. The json-format run
//    asserts this identity explicitly — locks the contract at the
//    harness seam.
//
// 5. **Stream-discipline assertions per scenario class.**
//      - Receipt-producing: stderr MUST be empty. Receipt rendering
//        goes to stdout exclusively; any stderr write indicates an
//        unexpected diagnostic / warning / CLI error.
//      - Refusal: stdout MUST be empty. Refusals write the user-
//        facing message to stderr only; any stdout output indicates
//        a leaked render or partial success.
//      - Both classes assert exit code matches setup.
//
// 6. **D68 path-split discipline assertion (receipt-producing only).**
//    After confirming the expected receipt path exists, the harness
//    additionally asserts the WRONG path is ABSENT — a dry-run scenario
//    must NOT create the apply receipt path, and an apply scenario must
//    NOT create the dry-run receipt path. Locks the named-path discipline
//    (lock #4 in rollback.ts) at the fixture seam too.
//
// 7. **Session id parsed from start's stdout via forgiving regex.** First
//    `/sess_[0-9A-HJKMNP-TV-Z]{26}/` match anywhere; cp_/rb_ prefixes
//    won't false-match.
//
// 8. **Pre-session untracked files semantics.**
//    `pre_session_untracked_files` writes files AFTER the initial
//    commit but BEFORE `viberevert start`, so they exist as untracked
//    at session-start time and get captured into the checkpoint's
//    untracked archive. The `partial-failure-extraction-conflict`
//    fixture uses this to write `subdir/file.txt` pre-session so the
//    checkpoint's untracked tarball contains it — the extraction-
//    conflict mechanism then re-creates a directory at the same path
//    (see lock #9 below) to force `tar.extract` to fail.
//
//    By contrast, `session.untracked_files` writes happen AFTER start,
//    so they're "during-session changes" rather than checkpoint-captured
//    state. Both fields coexist for different semantics; the fixture
//    picks the right one for what it's testing.
//
// 9. **`post_end_transformations` ordering is LOCKED.** Three fields,
//    applied in EXACTLY this order:
//      1. `delete_paths` — rm -rf each path.
//      2. `create_dirs`  — recursive mkdir each path.
//      3. `create_files` — write each regular file.
//
//    The order matters because the extraction-conflict fixture depends
//    on an EMPTY SUBDIRECTORY surviving the delete pass. Mechanism for
//    `partial-failure-extraction-conflict`:
//      - `pre_session_untracked_files` captures `subdir/file.txt`.
//      - `delete_paths: ["subdir/file.txt", "subdir"]` clears the
//        original captured tree.
//      - `create_dirs: ["subdir/file.txt/blocker"]` creates a directory
//        at `subdir/file.txt/` containing an empty `blocker/` subdir.
//    At rollback-apply time:
//      - `git ls-files --others` does NOT enumerate empty directories,
//        so `deleteUncapturedUntracked` cannot delete `blocker/`.
//      - `clearExtractionPathConflicts` lstat's `subdir/file.txt`,
//        sees a non-empty directory, tries `rmdir`, gets ENOTEMPTY,
//        pushes a structured conflict, and `restoreCheckpoint` throws
//        `RestoreExtractionConflictError` per restore.ts file header
//        invariant #1. Per Lock #16, the apply receipt is still
//        persisted with populated `failures[]` and empty `results[]`.
//
//    DO NOT replace the empty-subdir mechanism with a regular-file
//    blocker (e.g., `create_files: [{path: "subdir", ...}]`). A regular
//    file at `subdir` would be enumerated by `git ls-files --others`,
//    classified as uncaptured-untracked, and DELETED by the delete
//    pass BEFORE the cleanup pass runs. The captured path's parent
//    would then be clearable, restore would succeed, and the fixture
//    would no longer test `extraction_conflict`. The empty-subdir
//    mechanism is the locked recipe — mirrored 1:1 from the existing
//    git-test at `packages/git/test/restore.test.ts:533`.
//
//    No `post_end_commits` / `post_end_git` / shell-hook fields exist
//    here intentionally. Committing a blocker would advance HEAD and
//    trip D64 HEAD-mismatch BEFORE restore runs — a second wrong
//    mechanism. `create_dirs` is the locked harness extension.

/**
 * Receipt-fixture setup schema. Parallel to FixtureSetup but driven by the
 * session lifecycle (start → modify → end → rollback) rather than the
 * report lifecycle (checkpoint → diff → check → report).
 *
 * `expected_rollback_exit_code` is REQUIRED — 0 (successful dry-run or
 * apply-clean) or 1 (refusal, missing artifacts, apply-with-failures).
 * Exit 2 is NEVER a valid rollback fixture outcome per D66.
 *
 * `expected_receipt` is REQUIRED and decouples receipt-existence from
 * exit code per Lock #16. `false` means refusal-before-receipt (and
 * exit code must be 1); `true` means a receipt is persisted regardless
 * of exit code (apply attempts that fail mid-restore still write
 * receipts per Lock #16).
 *
 * `pre_session_untracked_files` (optional) writes files BEFORE
 * `viberevert start` so they're captured in the checkpoint's untracked
 * archive. Use this for fixtures that need the captured tarball to
 * contain specific files (e.g., extraction-conflict scenarios). For
 * during-session content changes, use `session.untracked_files` /
 * `session.modifications` instead — those write AFTER start so they
 * become session-created/modified files rather than captured state.
 */
export interface ReceiptFixtureSetup {
  readonly files: readonly FixtureFile[];
  readonly git_init: true;
  readonly pre_session_untracked_files?: readonly FixtureFile[];
  readonly session: {
    readonly task?: string;
    readonly modifications?: readonly FixtureFile[];
    readonly untracked_files?: readonly FixtureFile[];
  };
  readonly unrelated_dirt_after_end?: readonly FixtureFile[];
  readonly post_end_transformations?: {
    readonly delete_paths?: readonly string[];
    readonly create_dirs?: readonly string[];
    readonly create_files?: readonly FixtureFile[];
  };
  readonly rollback_invocation: {
    readonly mode: "dry_run" | "apply";
    readonly force: boolean;
    /**
     * M 0.8.0 selectors. Supplying ANY of them puts the invocation in
     * SELECTIVE mode, which changes both the engine under test and the
     * artifact it writes: a selective dry run persists the session-scoped
     * preview receipt, and a selective apply persists an invocation's
     * `receipt.json` under `rollbacks/`. The harness derives the receipt path
     * from this field rather than taking a second declaration, so a fixture
     * cannot claim one mode and be verified against the other's artifact.
     */
    readonly only?: readonly string[];
    readonly except?: readonly string[];
    readonly finding?: readonly string[];
    readonly risk?: "low" | "medium" | "high" | "critical";
  };
  readonly expected_rollback_exit_code: 0 | 1;
  readonly expected_receipt: boolean;
}

/** True iff any selector was supplied, which is exactly the selective-mode rule. */
export function isSelectiveInvocation(
  invocation: ReceiptFixtureSetup["rollback_invocation"],
): boolean {
  return (
    (invocation.only?.length ?? 0) > 0 ||
    (invocation.except?.length ?? 0) > 0 ||
    (invocation.finding?.length ?? 0) > 0 ||
    invocation.risk !== undefined
  );
}

export interface RunReceiptFixtureOptions {
  readonly fixtureDir: string;
  readonly cliBinAbsPath: string;
  readonly mode: FixtureMode;
}

type ReceiptFormat = "terminal" | "markdown" | "json";

const RECEIPT_FORMATS: readonly ReceiptFormat[] = ["terminal", "markdown", "json"];

/**
 * Run one receipt fixture end-to-end. Branches on `setup.expected_receipt`:
 *   - false → refusal-scenario runner (single setup, assert exit code +
 *     no receipt files written + empty stdout).
 *   - true → receipt-producing runner (3 fresh setups, one per format,
 *     capture stdout + assert persisted receipt exists + assert wrong
 *     D68 path absent + byte-compare stdout to persisted for json
 *     format + empty stderr; verify/write golden artifacts).
 *
 * Always cleans up each per-format temp dir, even on throw.
 */
export async function runReceiptFixture(opts: RunReceiptFixtureOptions): Promise<void> {
  const setup = await loadReceiptFixtureSetup(opts.fixtureDir);

  if (!setup.expected_receipt) {
    await runRefusalReceiptScenario({ opts, setup });
    return;
  }

  const captured: Record<ReceiptFormat, string> = {
    terminal: "",
    markdown: "",
    json: "",
  };
  for (const format of RECEIPT_FORMATS) {
    captured[format] = await runOneReceiptProducingScenario({ opts, setup, format });
  }

  const expectedDir = join(opts.fixtureDir, "expected");
  await mkdir(expectedDir, { recursive: true });
  await verifyOrWrite(join(expectedDir, "receipt.json"), captured.json, opts.mode);
  await verifyOrWrite(join(expectedDir, "receipt.terminal.txt"), captured.terminal, opts.mode);
  await verifyOrWrite(join(expectedDir, "receipt.markdown.md"), captured.markdown, opts.mode);
}

/**
 * Read and validate `tests/fixtures-rollback/<scenario>/setup.json`.
 * Throws on missing file, invalid JSON, OR violation of the
 * ReceiptFixtureSetup shape (including the
 * expected_receipt × exit-code × mode cross-checks).
 *
 * Private to this module — no external consumer needs it; the public
 * `runReceiptFixture` entrypoint calls it internally.
 */
async function loadReceiptFixtureSetup(fixtureDir: string): Promise<ReceiptFixtureSetup> {
  const setupPath = join(fixtureDir, "setup.json");
  const raw = await readFile(setupPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Receipt fixture setup.json is not valid JSON at ${setupPath}: ${(err as Error).message}`,
    );
  }
  return validateReceiptFixtureSetup(parsed, setupPath);
}

// =============================================================================
// Refusal scenario runner
// =============================================================================

async function runRefusalReceiptScenario(args: {
  readonly opts: RunReceiptFixtureOptions;
  readonly setup: ReceiptFixtureSetup;
}): Promise<void> {
  const tmpParent = await mkdtemp(join(tmpdir(), "viberevert-receipt-fixture-"));
  const repoRoot = join(tmpParent, "repo");
  try {
    await mkdir(repoRoot, { recursive: true });

    // Pre-check: assert the fixture's own expected/ directory does
    // not exist on disk before the scenario runs. Catches a stale
    // dir committed by a prior contributor (e.g., regen ran against
    // a misclassified setup.json before the misclassification was
    // corrected). Paired with an after-check below for defense in
    // depth.
    await assertRefusalFixtureHasNoExpectedDir(args.opts.fixtureDir);

    const sessionId = await setupSessionAndEnd({
      opts: args.opts,
      setup: args.setup,
      repoRoot,
    });

    if (args.setup.unrelated_dirt_after_end !== undefined) {
      await writeFixtureFiles(repoRoot, args.setup.unrelated_dirt_after_end);
    }
    if (args.setup.post_end_transformations !== undefined) {
      await applyPostEndTransformations(repoRoot, args.setup.post_end_transformations);
    }

    const rollbackArgs = buildRollbackArgs({
      sessionId,
      invocation: args.setup.rollback_invocation,
      format: "terminal",
    });
    const result = await runCliInRepo(args.opts.cliBinAbsPath, repoRoot, rollbackArgs);
    if (result.exitCode !== args.setup.expected_rollback_exit_code) {
      throw new Error(
        `Receipt fixture refusal-scenario expected exit ${args.setup.expected_rollback_exit_code} but got ${result.exitCode}.\n` +
          `args: ${rollbackArgs.join(" ")}\n` +
          `stdout:\n${result.stdout}\n` +
          `stderr:\n${result.stderr}`,
      );
    }

    // Lock #5 stream discipline: refusal writes stderr only; stdout
    // MUST be empty (no leaked render, no partial success).
    if (result.stdout.length > 0) {
      throw new Error(
        `Refusal scenario wrote unexpected stdout.\n` +
          `args: ${rollbackArgs.join(" ")}\n` +
          `stdout:\n${result.stdout}`,
      );
    }

    // A refusal writes NOTHING, on any of the four surfaces, and reserves no
    // invocation directory. The last one matters most: an invocation holding a
    // marker with no receipt is what the history scan treats as a blocker, so
    // a refusal that left one behind would taint every later apply on the
    // session.
    const sessionDir = join(repoRoot, ".viberevert", "sessions", sessionId);
    for (const [label, path] of [
      ["legacy dry-run", join(sessionDir, "rollback-dry-run-receipt.json")],
      ["legacy apply", join(sessionDir, "rollback-receipt.json")],
      ["selective preview", join(sessionDir, "selective-rollback-dry-run-receipt.json")],
      ["selective invocation", join(sessionDir, "rollbacks")],
    ] as const) {
      if (await pathExists(path)) {
        throw new Error(
          `Refusal scenario should produce NO ${label} artifact, but found one at ${path}`,
        );
      }
    }

    // Post-check: re-assert the fixture's own expected/ directory
    // does not exist. Defensive against a future harness regression
    // that might accidentally write into the fixture directory
    // during the scenario.
    await assertRefusalFixtureHasNoExpectedDir(args.opts.fixtureDir);
  } finally {
    await rm(tmpParent, { recursive: true, force: true });
  }
}

// =============================================================================
// Receipt-producing scenario runner (one format per call; called 3 times
// per fixture). Accepts exit code 0 OR 1 per setup.expected_rollback_exit_code
// — Lock #16's apply-attempt semantics mean exit 1 can still produce a
// receipt.
// =============================================================================

async function runOneReceiptProducingScenario(args: {
  readonly opts: RunReceiptFixtureOptions;
  readonly setup: ReceiptFixtureSetup;
  readonly format: ReceiptFormat;
}): Promise<string> {
  const tmpParent = await mkdtemp(join(tmpdir(), "viberevert-receipt-fixture-"));
  const repoRoot = join(tmpParent, "repo");
  try {
    await mkdir(repoRoot, { recursive: true });
    const sessionId = await setupSessionAndEnd({
      opts: args.opts,
      setup: args.setup,
      repoRoot,
    });

    if (args.setup.unrelated_dirt_after_end !== undefined) {
      await writeFixtureFiles(repoRoot, args.setup.unrelated_dirt_after_end);
    }
    if (args.setup.post_end_transformations !== undefined) {
      await applyPostEndTransformations(repoRoot, args.setup.post_end_transformations);
    }

    const rollbackArgs = buildRollbackArgs({
      sessionId,
      invocation: args.setup.rollback_invocation,
      format: args.format,
    });
    const result = await runCliInRepo(args.opts.cliBinAbsPath, repoRoot, rollbackArgs);
    if (result.exitCode !== args.setup.expected_rollback_exit_code) {
      throw new Error(
        `Receipt fixture receipt-producing-scenario expected exit ${args.setup.expected_rollback_exit_code} but got ${result.exitCode}.\n` +
          `format: ${args.format}\n` +
          `args: ${rollbackArgs.join(" ")}\n` +
          `stdout:\n${result.stdout}\n` +
          `stderr:\n${result.stderr}`,
      );
    }

    // Lock #5 stream discipline: receipt-producing scenarios route the
    // receipt rendering to stdout. stderr MUST be empty — any output
    // there indicates an unexpected diagnostic, warning, or partial
    // failure that should fail the fixture loudly.
    if (result.stderr.length > 0) {
      throw new Error(
        `Receipt-producing scenario wrote unexpected stderr.\n` +
          `format: ${args.format}\n` +
          `args: ${rollbackArgs.join(" ")}\n` +
          `stderr:\n${result.stderr}`,
      );
    }

    const { receiptPath, absent } = await resolveReceiptLocation({
      repoRoot,
      sessionId,
      invocation: args.setup.rollback_invocation,
    });
    const persistedBytes = await readFile(receiptPath, "utf8").catch((err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `Receipt-producing scenario should have written a receipt, but it is missing at ${receiptPath}`,
        );
      }
      throw err;
    });

    // D68 path-split discipline, now across FOUR cells rather than two. Every
    // path this invocation must not have written stays absent: a selective run
    // never touches a legacy receipt, a legacy run never writes a selective
    // one, and a preview never reserves an invocation directory. A fresh setup
    // starts with none of them, so absence is the honest assertion.
    for (const wrongPath of absent) {
      if (await pathExists(wrongPath)) {
        throw new Error(`Receipt-producing scenario wrote the wrong receipt path: ${wrongPath}`);
      }
    }

    if (args.format === "json" && result.stdout !== persistedBytes) {
      throw new Error(
        `Receipt fixture json-format stdout does not byte-match the persisted receipt at ${receiptPath}\n` +
          `--- stdout (${result.stdout.length} bytes)\n${result.stdout}\n` +
          `--- persisted (${persistedBytes.length} bytes)\n${persistedBytes}`,
      );
    }

    // Compared RAW above, redacted only for the golden. The stdout-matches-
    // persisted assertion is about this run's own bytes and must not be
    // weakened by a substitution made for cross-platform stability.
    return redactContributionDigest(result.stdout, persistedBytes, args.setup);
  } finally {
    await rm(tmpParent, { recursive: true, force: true });
  }
}

// =============================================================================
// Shared session setup (init → pre-session untracked → start → modify → end)
// =============================================================================

/**
 * Initialize the repo, run `viberevert init`, write initial files,
 * commit them, OPTIONALLY write pre-session untracked files (captured
 * by the checkpoint's untracked archive), then drive the M B session
 * lifecycle: `viberevert start` → write session modifications + session
 * untracked files → `viberevert end`. Returns the session id parsed
 * from start's stdout.
 *
 * Step ordering is significant:
 *   1. initGitRepo + writeFixtureFiles(files) — tracked baseline
 *   2. viberevert init — creates .viberevert.yml
 *   3. git add + commit — bakes the initial baseline
 *   4. writeFixtureFiles(pre_session_untracked_files) — untracked at
 *      start time, will be CAPTURED by the checkpoint's tarball
 *   5. viberevert start — creates session + inner checkpoint
 *   6. writeFixtureFiles(session.modifications) — modifies committed
 *      tracked files DURING the session
 *   7. writeFixtureFiles(session.untracked_files) — creates new
 *      untracked files DURING the session (NOT captured by the
 *      pre-session checkpoint; they're in the after-status snapshot)
 *   8. viberevert end — captures after-status.z snapshot
 */
async function setupSessionAndEnd(args: {
  readonly opts: RunReceiptFixtureOptions;
  readonly setup: ReceiptFixtureSetup;
  readonly repoRoot: string;
}): Promise<string> {
  await initGitRepo(args.repoRoot);
  await writeFixtureFiles(args.repoRoot, args.setup.files);

  const initResult = await runCliInRepo(args.opts.cliBinAbsPath, args.repoRoot, ["init"]);
  if (initResult.exitCode !== 0) {
    throw new Error(
      `Receipt fixture setup: \`viberevert init\` failed (exit ${initResult.exitCode}).\n` +
        `stdout:\n${initResult.stdout}\nstderr:\n${initResult.stderr}`,
    );
  }

  await runGitInRepo(args.repoRoot, ["add", "."], FIXED_GIT_COMMIT_ENV);
  await runGitInRepo(args.repoRoot, ["commit", "-q", "-m", "initial"], FIXED_GIT_COMMIT_ENV);

  if (args.setup.pre_session_untracked_files !== undefined) {
    await writeFixtureFiles(args.repoRoot, args.setup.pre_session_untracked_files);
  }

  const startArgs =
    args.setup.session.task !== undefined
      ? ["start", "--task", args.setup.session.task]
      : ["start"];
  const startResult = await runCliInRepo(args.opts.cliBinAbsPath, args.repoRoot, startArgs);
  if (startResult.exitCode !== 0) {
    throw new Error(
      `Receipt fixture setup: \`viberevert start\` failed (exit ${startResult.exitCode}).\n` +
        `stdout:\n${startResult.stdout}\nstderr:\n${startResult.stderr}`,
    );
  }
  const sessionId = extractSessionIdFromStdout(startResult.stdout);

  if (args.setup.session.modifications !== undefined) {
    await writeFixtureFiles(args.repoRoot, args.setup.session.modifications);
  }
  if (args.setup.session.untracked_files !== undefined) {
    await writeFixtureFiles(args.repoRoot, args.setup.session.untracked_files);
  }

  const endResult = await runCliInRepo(args.opts.cliBinAbsPath, args.repoRoot, ["end"]);
  if (endResult.exitCode !== 0) {
    throw new Error(
      `Receipt fixture setup: \`viberevert end\` failed (exit ${endResult.exitCode}).\n` +
        `stdout:\n${endResult.stdout}\nstderr:\n${endResult.stderr}`,
    );
  }

  return sessionId;
}

function extractSessionIdFromStdout(stdout: string): string {
  const match = stdout.match(/sess_[0-9A-HJKMNP-TV-Z]{26}/);
  if (match === null) {
    throw new Error(
      `Receipt fixture setup: could not parse session id from start stdout:\n${stdout}`,
    );
  }
  const sessionId = match[0];
  if (sessionId === undefined) {
    throw new Error("extractSessionIdFromStdout: match[0] undefined despite regex match");
  }
  return sessionId;
}

function buildRollbackArgs(args: {
  readonly sessionId: string;
  readonly invocation: ReceiptFixtureSetup["rollback_invocation"];
  readonly format: ReceiptFormat;
}): string[] {
  const result = ["rollback", args.sessionId];
  // Selectors first, matching the order the command declares them, so the
  // recorded argv reads the same way a user would have typed it.
  for (const value of args.invocation.only ?? []) result.push("--only", value);
  for (const value of args.invocation.except ?? []) result.push("--except", value);
  for (const value of args.invocation.finding ?? []) result.push("--finding", value);
  if (args.invocation.risk !== undefined) result.push("--risk", args.invocation.risk);
  if (args.invocation.mode === "apply") result.push("--apply");
  if (args.invocation.force) result.push("--force");
  if (args.format === "json") result.push("--json");
  else if (args.format === "markdown") result.push("--markdown");
  return result;
}

/**
 * What replaces the contribution digest in a golden.
 *
 * Deliberately not hex, so a stale golden regenerated by an older harness is
 * obvious on sight rather than looking like just another hash.
 */
const CONTRIBUTION_DIGEST_PLACEHOLDER = "<contribution-sha256>";

/**
 * Redact `contribution_sha256` from a rendered receipt before it becomes a
 * golden.
 *
 * WHY THIS VALUE CANNOT BE A GOLDEN BYTE. The digest is taken over
 * `contribution.json`, and that file honestly records what each platform can
 * observe about a path. On POSIX a regular file's executable bit is a real
 * boolean; on Windows the filesystem cannot report one, so the captured value
 * is `null`, meaning unknown. Measured on this fixture: flipping
 * `"executable": null` to `"executable": false` in the Windows bytes yields
 * the exact digest Linux and macOS produce, and nothing else in the file
 * differs, commit SHAs included.
 *
 * So the divergence is the artifact being truthful, not a defect, and pinning
 * the digest would demand that a Windows capture lie about what it could see.
 * The same position the project already takes on real git SHAs, which never
 * appear in a golden either (`VIBEREVERT_TEST_FIXED_SHA` puts forty zeros in
 * the report goldens instead).
 *
 * WHAT IS STILL PINNED. Everything else, byte for byte, in all three formats.
 * The digest's own correctness is not this fixture's job and is checked where
 * it matters: `loadVerifiedSessionContribution` rehashes the bytes on every
 * read, so a selective rollback that reached the point of writing a receipt
 * has already proven the digest matches.
 *
 * REDACTED BY VALUE, not by pattern. The digest is read from THIS run's
 * persisted receipt and replaced wherever it appears, so the redaction is
 * exact and needs no per-format knowledge of how each renderer labels the
 * field. A label change cannot silently stop it working.
 */
/**
 * Redact `source_contribution_sha256` from a REPORT before it becomes a golden.
 *
 * Same hazard and same placeholder as the receipt redaction below, reached by a
 * different field on a different artifact, which is why this is a sibling
 * rather than a second caller: a report carries
 * `source_contribution_sha256` in its own bytes, while a receipt carries
 * `contribution_sha256` and is compared against a separately persisted file.
 *
 * Only a SESSION-bound report has one at all, because only a session produces a
 * contribution. That is why no report golden needed this before step 12 added
 * session mode, and why the first session fixture was unverifiable on POSIX the
 * moment it existed: the digest covers every entry's `PathState`, including the
 * executable bit, which is a real boolean on POSIX and `null` on Windows.
 *
 * FAIL CLOSED, like its sibling. A report that declares the field and does not
 * contain its value is a redaction that silently did nothing, which would leave
 * a golden that merely happens to be stable today.
 */
function redactReportContributionDigest(reportJson: string): string {
  let digest: unknown;
  try {
    digest = (JSON.parse(reportJson) as { source_contribution_sha256?: unknown })
      .source_contribution_sha256;
  } catch {
    // An unparseable report is a failure the caller reports on its own terms.
    return reportJson;
  }

  // Checkpoint-based fixtures have no contribution, so there is nothing to
  // redact and nothing to complain about.
  if (typeof digest !== "string") return reportJson;

  const redacted = reportJson.split(digest).join(CONTRIBUTION_DIGEST_PLACEHOLDER);
  if (redacted === reportJson) {
    throw new Error(
      `Report declares source_contribution_sha256 ${digest} but does not contain its value, ` +
        `so the golden cannot be made platform-stable.`,
    );
  }
  return redacted;
}

function redactContributionDigest(
  rendered: string,
  persistedBytes: string,
  setup: ReceiptFixtureSetup,
): string {
  let digest: unknown;
  try {
    digest = (JSON.parse(persistedBytes) as { contribution_sha256?: unknown }).contribution_sha256;
  } catch {
    // A receipt that will not parse is a failure the caller reports on its own
    // terms; redaction has nothing to contribute to that diagnosis.
    return rendered;
  }

  if (typeof digest !== "string") {
    // Legacy receipts carry no contribution digest at all, which is the
    // overwhelmingly common case and needs no redaction.
    if (isSelectiveInvocation(setup.rollback_invocation)) {
      throw new Error(
        "A selective receipt must carry contribution_sha256; without it the golden cannot be made platform-stable.",
      );
    }
    return rendered;
  }

  const redacted = rendered.split(digest).join(CONTRIBUTION_DIGEST_PLACEHOLDER);
  if (redacted === rendered) {
    // The renderer stopped emitting the digest. Silently accepting that would
    // leave a golden that merely happens to be stable today.
    throw new Error(
      `Rendered receipt does not contain the persisted contribution digest ${digest}, so the golden cannot be redacted. ` +
        `If the renderer intentionally dropped the field, update this redaction with it.`,
    );
  }
  return redacted;
}

/**
 * Where this invocation's receipt must land, and which paths must stay empty.
 *
 * Four cells, four answers. Derived from the invocation rather than declared,
 * so a fixture cannot assert one engine and be verified against the other's
 * artifact. The `absent` list is what makes the D68 split enforceable: a
 * selective run that wrote a legacy receipt, or a legacy run that wrote a
 * selective one, fails here rather than passing on the file it did produce.
 *
 * The selective APPLY receipt lives inside a per-invocation directory whose
 * `rb_<ULID>` name is not known before the run, so it is DISCOVERED. Exactly
 * one invocation directory must exist: more than one would mean the fixture
 * ran the engine twice, and the goldens would silently describe whichever the
 * sort happened to put first.
 */
async function resolveReceiptLocation(args: {
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly invocation: ReceiptFixtureSetup["rollback_invocation"];
}): Promise<{ readonly receiptPath: string; readonly absent: readonly string[] }> {
  const sessionDir = join(args.repoRoot, ".viberevert", "sessions", args.sessionId);
  const legacyDryRun = join(sessionDir, "rollback-dry-run-receipt.json");
  const legacyApply = join(sessionDir, "rollback-receipt.json");
  const selectiveDryRun = join(sessionDir, "selective-rollback-dry-run-receipt.json");

  if (!isSelectiveInvocation(args.invocation)) {
    return args.invocation.mode === "apply"
      ? { receiptPath: legacyApply, absent: [legacyDryRun, selectiveDryRun] }
      : { receiptPath: legacyDryRun, absent: [legacyApply, selectiveDryRun] };
  }

  if (args.invocation.mode === "dry_run") {
    return { receiptPath: selectiveDryRun, absent: [legacyDryRun, legacyApply] };
  }

  const rollbacksDir = join(sessionDir, "rollbacks");
  const entries = await readdir(rollbacksDir).catch((err: NodeJS.ErrnoException) => {
    throw new Error(
      err.code === "ENOENT"
        ? `Selective apply should have reserved an invocation directory under ${rollbacksDir}, but it does not exist`
        : `Could not read ${rollbacksDir}: ${err.message}`,
    );
  });
  const invocations = [...entries].sort();
  if (invocations.length !== 1) {
    throw new Error(
      `Selective apply should reserve exactly one invocation directory, found ${invocations.length}: ${JSON.stringify(invocations)}`,
    );
  }
  const invocationDir = join(rollbacksDir, invocations[0] as string);
  return {
    receiptPath: join(invocationDir, "receipt.json"),
    absent: [legacyDryRun, legacyApply, selectiveDryRun],
  };
}

async function applyPostEndTransformations(
  repoRoot: string,
  transforms: NonNullable<ReceiptFixtureSetup["post_end_transformations"]>,
): Promise<void> {
  // Order is LOCKED per design lock #9: delete_paths → create_dirs →
  // create_files. The extraction-conflict fixture depends on this
  // order: deletion clears the original captured tree, then
  // create_dirs places an empty subdirectory that survives the
  // restore-time `git ls-files --others` delete pass and triggers
  // ENOTEMPTY at extraction-path cleanup. Reordering would break
  // the locked mechanism.
  if (transforms.delete_paths !== undefined) {
    for (const relPath of transforms.delete_paths) {
      await rm(join(repoRoot, relPath), { recursive: true, force: true });
    }
  }
  if (transforms.create_dirs !== undefined) {
    for (const relPath of transforms.create_dirs) {
      // Recursive mkdir: a single `subdir/file.txt/blocker` entry
      // creates BOTH the directory at the captured path AND the
      // empty subdirectory inside that makes it non-empty.
      await mkdir(join(repoRoot, relPath), { recursive: true });
    }
  }
  if (transforms.create_files !== undefined) {
    await writeFixtureFiles(repoRoot, transforms.create_files);
  }
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await readFile(absPath, "utf8");
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Assert that a refusal-class receipt fixture does NOT have an
 * `expected/` directory on disk. Refusal scenarios (per design lock
 * #8 in this file's header and the rollback-fixtures README) produce
 * NO golden artifacts; an `expected/` directory under a refusal
 * fixture indicates either (a) the fixture was misclassified and
 * `pnpm regen-goldens` ran against it before the misclassification
 * was corrected, or (b) the fixture was repurposed from
 * receipt-producing to refusal without removing the now-stale
 * expected/ tree. Either way, the stale dir would sit in git as
 * never-verified noise.
 *
 * Called BOTH before and after the refusal scenario runs — the
 * before-call catches a stale dir committed by a prior contributor;
 * the after-call catches a stale dir somehow created during the
 * scenario (defensive belt-and-suspenders against a future harness
 * regression that might accidentally write into the fixture
 * directory).
 *
 * Uses `lstat` (not `pathExists`) because the target is a directory
 * and `pathExists` is file-oriented (implemented via `readFile`).
 * Throws on any non-ENOENT error so I/O failures don't silently
 * pass the check.
 */
async function assertRefusalFixtureHasNoExpectedDir(fixtureDir: string): Promise<void> {
  const fixtureExpectedDir = join(fixtureDir, "expected");
  try {
    await lstat(fixtureExpectedDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  throw new Error(
    `Refusal-scenario fixture should not have an expected/ directory, but ${fixtureExpectedDir} exists. ` +
      `Remove it if the fixture was misclassified or repurposed.`,
  );
}

// =============================================================================
// ReceiptFixtureSetup runtime validator
// =============================================================================

interface RawReceiptFixtureSetup {
  files?: unknown;
  git_init?: unknown;
  pre_session_untracked_files?: unknown;
  session?: unknown;
  unrelated_dirt_after_end?: unknown;
  post_end_transformations?: unknown;
  rollback_invocation?: unknown;
  expected_rollback_exit_code?: unknown;
  expected_receipt?: unknown;
}

interface RawReceiptSession {
  task?: unknown;
  modifications?: unknown;
  untracked_files?: unknown;
}

interface RawPostEndTransformations {
  delete_paths?: unknown;
  create_dirs?: unknown;
  create_files?: unknown;
}

interface RawRollbackInvocation {
  mode?: unknown;
  force?: unknown;
  only?: unknown;
  except?: unknown;
  finding?: unknown;
  risk?: unknown;
}

const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;

/** A selector family: absent, or a non-empty array of non-blank strings. */
function validateSelectorFamily(value: unknown, source: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${source} must be an array of strings when present`);
  }
  if (value.length === 0) {
    // Mirrors the marker schema, where absence is the only spelling of "not
    // used". An empty array here would make a fixture look selective in the
    // setup file and run as a legacy full rollback.
    throw new Error(`${source} must not be empty; omit the field instead`);
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error(`${source} entries must be non-blank strings`);
    }
  }
  return value as readonly string[];
}

function validateReceiptFixtureSetup(parsed: unknown, sourcePath: string): ReceiptFixtureSetup {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Receipt fixture setup.json must be an object at ${sourcePath}`);
  }
  const obj = parsed as RawReceiptFixtureSetup;

  const filesValue = obj.files;
  if (!Array.isArray(filesValue)) {
    throw new Error(`Receipt fixture setup.json: \`files\` must be an array at ${sourcePath}`);
  }
  const files = filesValue.map((f, i) => validateFixtureFile(f, `${sourcePath}: files[${i}]`));

  if (obj.git_init !== true) {
    throw new Error(
      `Receipt fixture setup.json: \`git_init\` must be literal \`true\` at ${sourcePath}`,
    );
  }

  let pre_session_untracked_files: readonly FixtureFile[] | undefined;
  const preSessionValue = obj.pre_session_untracked_files;
  if (preSessionValue !== undefined) {
    if (!Array.isArray(preSessionValue)) {
      throw new Error(
        `Receipt fixture setup.json: \`pre_session_untracked_files\` must be an array when set at ${sourcePath}`,
      );
    }
    pre_session_untracked_files = preSessionValue.map((f, i) =>
      validateFixtureFile(f, `${sourcePath}: pre_session_untracked_files[${i}]`),
    );
  }

  const sessionValue = obj.session;
  if (typeof sessionValue !== "object" || sessionValue === null || Array.isArray(sessionValue)) {
    throw new Error(`Receipt fixture setup.json: \`session\` must be an object at ${sourcePath}`);
  }
  const session = validateReceiptSession(sessionValue, `${sourcePath}: session`);

  let unrelated_dirt_after_end: readonly FixtureFile[] | undefined;
  const dirtValue = obj.unrelated_dirt_after_end;
  if (dirtValue !== undefined) {
    if (!Array.isArray(dirtValue)) {
      throw new Error(
        `Receipt fixture setup.json: \`unrelated_dirt_after_end\` must be an array when set at ${sourcePath}`,
      );
    }
    unrelated_dirt_after_end = dirtValue.map((f, i) =>
      validateFixtureFile(f, `${sourcePath}: unrelated_dirt_after_end[${i}]`),
    );
  }

  let post_end_transformations: ReceiptFixtureSetup["post_end_transformations"];
  const transformsValue = obj.post_end_transformations;
  if (transformsValue !== undefined) {
    if (
      typeof transformsValue !== "object" ||
      transformsValue === null ||
      Array.isArray(transformsValue)
    ) {
      throw new Error(
        `Receipt fixture setup.json: \`post_end_transformations\` must be an object when set at ${sourcePath}`,
      );
    }
    post_end_transformations = validatePostEndTransformations(
      transformsValue,
      `${sourcePath}: post_end_transformations`,
    );
  }

  const invocationValue = obj.rollback_invocation;
  if (
    typeof invocationValue !== "object" ||
    invocationValue === null ||
    Array.isArray(invocationValue)
  ) {
    throw new Error(
      `Receipt fixture setup.json: \`rollback_invocation\` must be an object at ${sourcePath}`,
    );
  }
  const rollback_invocation = validateRollbackInvocation(
    invocationValue,
    `${sourcePath}: rollback_invocation`,
  );

  const exitCodeValue = obj.expected_rollback_exit_code;
  if (exitCodeValue !== 0 && exitCodeValue !== 1) {
    throw new Error(
      `Receipt fixture setup.json: \`expected_rollback_exit_code\` must be literal 0 or 1 at ${sourcePath} (exit 2 is never a valid rollback fixture outcome per D66)`,
    );
  }

  const receiptValue = obj.expected_receipt;
  if (typeof receiptValue !== "boolean") {
    throw new Error(
      `Receipt fixture setup.json: \`expected_receipt\` must be boolean at ${sourcePath}`,
    );
  }

  // Cross-check #1: expected_receipt === false ⇒ exit code must be 1.
  // Refusal scenarios (no receipt) never exit 0.
  if (receiptValue === false && exitCodeValue !== 1) {
    throw new Error(
      `Receipt fixture setup.json: \`expected_receipt: false\` requires \`expected_rollback_exit_code: 1\` (refusal scenarios never exit 0) at ${sourcePath}`,
    );
  }

  // Cross-check #2: dry_run + force is impossible for receipt-producing
  // scenarios because --force without --apply triggers the CLI's
  // flag-validation refusal BEFORE any receipt is built.
  if (
    receiptValue === true &&
    rollback_invocation.mode === "dry_run" &&
    rollback_invocation.force
  ) {
    throw new Error(
      `Receipt fixture setup.json: \`expected_receipt: true\` is impossible for \`mode: dry_run\` + \`force: true\` because --force without --apply is a CLI flag-validation refusal at ${sourcePath}`,
    );
  }

  // Cross-check #3: dry_run receipt-producing scenarios must exit 0.
  // Per D66, a successful dry-run that produces a receipt always exits
  // 0; exit 1 indicates a refusal or error that never reaches the
  // receipt-build stage.
  if (receiptValue === true && rollback_invocation.mode === "dry_run" && exitCodeValue !== 0) {
    throw new Error(
      `Receipt fixture setup.json: dry_run receipt-producing scenarios must exit 0 at ${sourcePath} (D66: successful dry-run always exits 0; exit 1 means no receipt was produced)`,
    );
  }

  return {
    files,
    git_init: true,
    ...(pre_session_untracked_files !== undefined ? { pre_session_untracked_files } : {}),
    session,
    ...(unrelated_dirt_after_end !== undefined ? { unrelated_dirt_after_end } : {}),
    ...(post_end_transformations !== undefined ? { post_end_transformations } : {}),
    rollback_invocation,
    expected_rollback_exit_code: exitCodeValue as 0 | 1,
    expected_receipt: receiptValue,
  };
}

function validateReceiptSession(parsed: unknown, source: string): ReceiptFixtureSetup["session"] {
  const obj = parsed as RawReceiptSession;

  const taskValue = obj.task;
  if (taskValue !== undefined && typeof taskValue !== "string") {
    throw new Error(`${source}.task must be a string when set`);
  }

  let modifications: readonly FixtureFile[] | undefined;
  const modsValue = obj.modifications;
  if (modsValue !== undefined) {
    if (!Array.isArray(modsValue)) {
      throw new Error(`${source}.modifications must be an array when set`);
    }
    modifications = modsValue.map((f, i) =>
      validateFixtureFile(f, `${source}.modifications[${i}]`),
    );
  }

  let untracked_files: readonly FixtureFile[] | undefined;
  const untrackedValue = obj.untracked_files;
  if (untrackedValue !== undefined) {
    if (!Array.isArray(untrackedValue)) {
      throw new Error(`${source}.untracked_files must be an array when set`);
    }
    untracked_files = untrackedValue.map((f, i) =>
      validateFixtureFile(f, `${source}.untracked_files[${i}]`),
    );
  }

  return {
    ...(typeof taskValue === "string" ? { task: taskValue } : {}),
    ...(modifications !== undefined ? { modifications } : {}),
    ...(untracked_files !== undefined ? { untracked_files } : {}),
  };
}

function validatePostEndTransformations(
  parsed: unknown,
  source: string,
): NonNullable<ReceiptFixtureSetup["post_end_transformations"]> {
  const obj = parsed as RawPostEndTransformations;

  let delete_paths: readonly string[] | undefined;
  const deleteValue = obj.delete_paths;
  if (deleteValue !== undefined) {
    if (
      !Array.isArray(deleteValue) ||
      !deleteValue.every((s) => typeof s === "string" && s.length > 0)
    ) {
      throw new Error(`${source}.delete_paths must be an array of non-empty strings when set`);
    }
    for (let i = 0; i < deleteValue.length; i += 1) {
      validateFixtureFile({ path: deleteValue[i], content: "" }, `${source}.delete_paths[${i}]`);
    }
    delete_paths = deleteValue as readonly string[];
  }

  // create_dirs uses the SAME path-safety rules as delete_paths
  // (validateFixtureFile with empty content). Rejects absolute paths,
  // `..`, empty/dot segments, Windows path style (backslash / colon),
  // and `.git/` writes — same defense as every other path field in
  // this validator. Locked per correction #2 (no separate weaker
  // validation).
  let create_dirs: readonly string[] | undefined;
  const createDirsValue = obj.create_dirs;
  if (createDirsValue !== undefined) {
    if (
      !Array.isArray(createDirsValue) ||
      !createDirsValue.every((s) => typeof s === "string" && s.length > 0)
    ) {
      throw new Error(`${source}.create_dirs must be an array of non-empty strings when set`);
    }
    for (let i = 0; i < createDirsValue.length; i += 1) {
      validateFixtureFile({ path: createDirsValue[i], content: "" }, `${source}.create_dirs[${i}]`);
    }
    create_dirs = createDirsValue as readonly string[];
  }

  let create_files: readonly FixtureFile[] | undefined;
  const createValue = obj.create_files;
  if (createValue !== undefined) {
    if (!Array.isArray(createValue)) {
      throw new Error(`${source}.create_files must be an array when set`);
    }
    create_files = createValue.map((f, i) =>
      validateFixtureFile(f, `${source}.create_files[${i}]`),
    );
  }

  return {
    ...(delete_paths !== undefined ? { delete_paths } : {}),
    ...(create_dirs !== undefined ? { create_dirs } : {}),
    ...(create_files !== undefined ? { create_files } : {}),
  };
}

function validateRollbackInvocation(
  parsed: unknown,
  source: string,
): ReceiptFixtureSetup["rollback_invocation"] {
  const obj = parsed as RawRollbackInvocation;

  const modeValue = obj.mode;
  if (modeValue !== "dry_run" && modeValue !== "apply") {
    throw new Error(`${source}.mode must be literal "dry_run" or "apply"`);
  }

  const forceValue = obj.force;
  if (typeof forceValue !== "boolean") {
    throw new Error(`${source}.force must be boolean`);
  }

  const only = validateSelectorFamily(obj.only, `${source}.only`);
  const except = validateSelectorFamily(obj.except, `${source}.except`);
  const finding = validateSelectorFamily(obj.finding, `${source}.finding`);

  let risk: ReceiptFixtureSetup["rollback_invocation"]["risk"];
  if (obj.risk !== undefined) {
    if (
      typeof obj.risk !== "string" ||
      !RISK_LEVELS.includes(obj.risk as (typeof RISK_LEVELS)[number])
    ) {
      throw new Error(`${source}.risk must be one of: ${RISK_LEVELS.join(", ")}`);
    }
    risk = obj.risk as (typeof RISK_LEVELS)[number];
  }

  // The finding selector takes FULL ids, which is what the command accepts
  // and what the attempt marker persists. Catching a prefix here names the
  // fixture's own error rather than letting it surface as a CLI refusal the
  // scenario then reports as an unexpected exit code.
  for (const id of finding ?? []) {
    if (!/^fnd_[0-9a-f]{64}$/.test(id)) {
      throw new Error(`${source}.finding entries must be full fnd_<64 lowercase hex> ids`);
    }
  }

  return {
    mode: modeValue,
    force: forceValue,
    ...(only !== undefined ? { only } : {}),
    ...(except !== undefined ? { except } : {}),
    ...(finding !== undefined ? { finding } : {}),
    ...(risk !== undefined ? { risk } : {}),
  };
}

// =============================================================================
// Test-only exports
// =============================================================================
//
// M 0.9.0 step 15 slice 3. The harness is consumed by fixture runners, which
// call `runFixture` and `runReceiptFixture` and nothing else, so none of the
// symbols below are part of that surface and all carry the `_*ForTests` suffix
// the rest of the repo uses.
//
// The validators exist here because proving validation through a golden is
// impossible: a fixture that fails to load produces no golden to compare. The
// rejection paths are the point, so they are reachable directly.

export const _validateFixtureSessionForTests = validateFixtureSession;
export const _requestDigestFromJsonForTests = requestDigestFromJson;
export const _parsePersistedReportForTests = parsePersistedReport;
export const _changeGroupIdForPathForTests = changeGroupIdForPath;
export const _requiresAllowOnceVerificationForTests = requiresAllowOnceVerification;

// The lifecycle helpers, exported so their LIFECYCLE tests drive the shipped
// code rather than a reconstruction of it. A test that rebuilds the command
// sequence proves the reconstruction, which is the one thing nobody runs.
export const _patchProjectPolicyInConfigForTests = patchProjectPolicyInConfig;
export const _patchSessionScopeInConfigForTests = patchSessionScopeInConfig;
export const _applySessionExpansionForTests = applySessionExpansion;
export const _applySessionWaiverForTests = applySessionWaiver;

// Primitives a lifecycle test needs to stand a real repo up, reused rather than
// re-implemented so the test's environment matches a fixture's exactly:
// identical determinism env vars, identical git identity, identical discovery.
// `runCliInRepo` is already public and needs no alias.
export const _runGitInRepoForTests = runGitInRepo;
export const _initGitRepoForTests = initGitRepo;
export const _writeFixtureFilesForTests = writeFixtureFiles;
export const _findStartedSessionIdForTests = findStartedSessionId;
export const _findPersistedReportForTests = findPersistedReport;
export const _fixedGitCommitEnvForTests = FIXED_GIT_COMMIT_ENV;
