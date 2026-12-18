// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The harness's lifecycle helpers, driven against the REAL commands.
//
// M 0.9.0 step 15 slice 3.
//
// =============================================================================
// Why these exist, and why they are not fixtures
// =============================================================================
//
// `fixture-harness-capabilities.test.ts` proves the validators and the two pure
// discovery helpers. It never spawns a CLI, so it says nothing about whether
// `applySessionExpansion` and `applySessionWaiver` issue command sequences the
// product accepts. Those two helpers were written from the documented flags and
// carried THREE unproven assumptions:
//
//   1. that a post-session `scope request` is valid at all;
//   2. that a waiver's request may ask for the paths it waives;
//   3. that a waiver citing the FIRST report survives the second check, which
//      overwrites `sessions/<id>/report.json`.
//
// A golden fixture would have surfaced those as a product error message while a
// reviewer was simultaneously trying to inspect three new golden files. These
// tests settle them in isolation, with no goldens to regenerate.
//
// They call the EXPORTED helpers rather than re-issuing the commands. A test
// that rebuilt the sequence would prove the reconstruction, which is the one
// copy nobody ships.
//
// =============================================================================
// Cleanup
// =============================================================================
//
// Every repo is created under `mkdtemp` and removed in `finally`, matching
// `runFixture`. This matters beyond tidiness: leftover `%TEMP%/viberevert-*`
// directories are the measured trigger for an EPERM rename flake on Windows, so
// a lifecycle test that leaked would make the whole suite less reliable.

import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BEFORE_ALL_TIMEOUT_MS,
  CLI_BIN_ABS_PATH,
  ensureCliBuilt,
} from "../../../tests/fixtures/cli-build.js";
import {
  _applySessionExpansionForTests,
  _applySessionWaiverForTests,
  _changeGroupIdForPathForTests,
  _findPersistedReportForTests,
  _findStartedSessionIdForTests,
  _fixedGitCommitEnvForTests,
  _initGitRepoForTests,
  _parsePersistedReportForTests,
  _patchProjectPolicyInConfigForTests,
  _patchSessionScopeInConfigForTests,
  _runGitInRepoForTests,
  _writeFixtureFilesForTests,
  runCliInRepo,
} from "../../../tests/fixtures/harness.js";

const LIFECYCLE_TIMEOUT_MS = 120_000;

interface Repo {
  readonly root: string;
  readonly cleanup: () => Promise<void>;
}

/** A git repo with `init` run and the fixture determinism env in force. */
async function standUpRepo(files: readonly { path: string; content: string }[]): Promise<Repo> {
  const parent = await mkdtemp(join(tmpdir(), "viberevert-lifecycle-"));
  const root = join(parent, "repo");
  await mkdir(root, { recursive: true });
  await _initGitRepoForTests(root);
  await _writeFixtureFilesForTests(root, files);
  const init = await runCliInRepo(CLI_BIN_ABS_PATH, root, ["init"]);
  if (init.exitCode !== 0) {
    await rm(parent, { recursive: true, force: true });
    throw new Error(`init failed: ${init.stdout}\n${init.stderr}`);
  }
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function commitAll(root: string): Promise<void> {
  await _runGitInRepoForTests(root, ["add", "."], _fixedGitCommitEnvForTests);
  await _runGitInRepoForTests(root, ["commit", "-q", "-m", "initial"], _fixedGitCommitEnvForTests);
}

/**
 * The persisted report, as the shape these assertions actually read.
 *
 * Declared rather than `Record<string, unknown>` plus casts, so a policy
 * assertion can locate the decided outcome by FIELD instead of by substring.
 * String containment would pass on a rule id appearing anywhere, including in a
 * refusal explaining that the rule did not apply.
 */
interface ReportView {
  readonly report_id: string;
  readonly integrity_events?: readonly {
    readonly subject?: {
      readonly kind?: string;
      readonly groups?: readonly {
        readonly change_group_id?: string;
        readonly waived_by_sequence?: number;
      }[];
    };
    readonly outcome?: {
      readonly kind?: string;
      readonly decision?: string;
      readonly rule?: {
        readonly rule_id?: string;
        readonly origin?: string;
        readonly layer?: string;
      };
    };
  }[];
}

async function readReport(root: string): Promise<ReportView> {
  const path = await _findPersistedReportForTests(root);
  return JSON.parse(await readFile(path, "utf8")) as ReportView;
}

/** Every evidence entry for one change group, across all events. */
function groupEvidence(
  report: ReportView,
  changeGroupId: string,
): readonly { readonly change_group_id?: string; readonly waived_by_sequence?: number }[] {
  return (report.integrity_events ?? []).flatMap((event) =>
    (event.subject?.groups ?? []).filter((group) => group.change_group_id === changeGroupId),
  );
}

/**
 * The persisted expansion-chain records, parsed.
 *
 * Read straight off disk from `.viberevert/sessions/<id>/expansions/NNNN.json`,
 * because `scope show` reports APPLIED expansions and a denial applies nothing.
 * Without these a denial test could not tell a recorded refusal from a helper
 * that never ran: both leave `applied_expansions` empty and the digest
 * unchanged.
 */
interface ExpansionRecord {
  readonly sequence: number;
  readonly event: {
    readonly kind?: string;
    readonly request_digest?: string;
    readonly decision?: string;
  };
}

async function expansionRecords(root: string, sessionId: string): Promise<ExpansionRecord[]> {
  const dir = join(root, ".viberevert", "sessions", sessionId, "expansions");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: ExpansionRecord[] = [];
  for (const name of names.filter((n) => /^\d{4}\.json$/.test(n)).sort()) {
    records.push(JSON.parse(await readFile(join(dir, name), "utf8")) as ExpansionRecord);
  }
  return records;
}

/**
 * What `scope show --json` actually emits, as MEASURED rather than assumed.
 *
 * The first draft of these tests asserted the view contained the requested
 * pattern. It does not, and that was the same mistake the authority reporting
 * contract documents for reports: the product reports DIGESTS and events, never
 * the envelope's patterns. Written out as a type so the assertions below read
 * the fields that exist.
 */
interface ScopeShowView {
  readonly session_id: string;
  readonly chain_valid: boolean;
  readonly effective_scope_digest: string;
  readonly moved_at_sequences: readonly number[];
  readonly pending_requests: readonly unknown[];
  readonly awaiting_application: readonly unknown[];
  readonly applied_expansions: readonly {
    readonly sequence: number;
    readonly resulting_effective_scope_digest: string;
  }[];
  readonly waivers: readonly unknown[];
}

/** `scope show --json`, which is how the product reports its own chain. */
async function scopeShow(root: string, sessionId: string): Promise<ScopeShowView> {
  const result = await runCliInRepo(CLI_BIN_ABS_PATH, root, [
    "scope",
    "show",
    "--session",
    sessionId,
    "--json",
  ]);
  if (result.exitCode !== 0) {
    throw new Error(`scope show failed: ${result.stdout}\n${result.stderr}`);
  }
  return JSON.parse(result.stdout) as ScopeShowView;
}

const BASE_FILES = [
  { path: "package.json", content: '{\n  "name": "lifecycle",\n  "private": true\n}\n' },
  { path: "src/app.ts", content: "export const app = 1;\n" },
  { path: "vendor/lib.ts", content: "export const vendor = 1;\n" },
];

beforeAll(async () => {
  await ensureCliBuilt();
}, BEFORE_ALL_TIMEOUT_MS);

describe("policy YAML reaches the real loader", () => {
  it(
    "a quoted decision and quoted predicate keys are accepted, and the rule DECIDES",
    async () => {
      const repo = await standUpRepo(BASE_FILES);
      try {
        await _patchSessionScopeInConfigForTests(repo.root, { allowed: ["src/**"] });
        await _patchProjectPolicyInConfigForTests(repo.root, {
          rules: [{ id: "deny-vendor", decision: "DENY", when: { paths: ["vendor/**"] } }],
        });
        await commitAll(repo.root);

        const start = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, ["start"]);
        expect(start.exitCode, start.stderr).toBe(0);
        const sessionId = await _findStartedSessionIdForTests(repo.root);

        await _writeFixtureFilesForTests(repo.root, [
          { path: "vendor/lib.ts", content: "export const vendor = 2;\n" },
        ]);
        const end = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, ["end"]);
        expect(end.exitCode, end.stderr).toBe(0);

        const check = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, [
          "check",
          "--since",
          sessionId,
        ]);
        // MEASURED as 0, and the existing `session-scope-crossed` golden says
        // the same with `expected_check_exit_code: 0`. An authority DENY does
        // not raise the exit code: the blocker exit is driven by FINDINGS, and
        // an out-of-scope edit to a plain file produces none. That is coherent
        // with `enforcement_effect: detected_after_write`, and it is the reason
        // this assertion is exact rather than a range.
        expect(check.exitCode, check.stdout).toBe(0);

        // Exit code alone proves nothing about the POLICY, and neither does
        // string containment: a rule id appears in a refusal that explains the
        // rule did NOT apply just as readily as in a decision. So locate the
        // decided outcome structurally and read its two fields.
        const report = await readReport(repo.root);
        const decided = (report.integrity_events ?? []).filter(
          (event) => event.outcome?.kind === "decided",
        );
        expect(decided.length).toBeGreaterThan(0);
        // MEASURED: the resolver NAMESPACES the id it was given, so a rule
        // declared as `deny-vendor` is cited as `project.deny-vendor`. The
        // earlier containment assertion passed only because the declared id is
        // a substring of the resolved one, which is precisely why containment
        // was too weak to trust.
        const byRule = decided.filter(
          (event) => event.outcome?.rule?.rule_id === "project.deny-vendor",
        );
        expect(
          byRule.length,
          `no decided outcome cited project.deny-vendor; outcomes: ${JSON.stringify(
            decided.map((e) => e.outcome),
          )}`,
        ).toBeGreaterThan(0);
        for (const event of byRule) {
          expect(event.outcome?.decision).toBe("DENY");
          // Origin and layer are RESOLVER-assigned and cannot be set by the
          // fixture, which is the data-model half of "rule origin cannot be
          // spoofed". The fixture declared neither.
          expect(event.outcome?.rule?.origin).toBe("local_project");
          expect(event.outcome?.rule?.layer).toBe("project");
        }
      } finally {
        await repo.cleanup();
      }
    },
    LIFECYCLE_TIMEOUT_MS,
  );

  it(
    "refuses to append a second project_policy block",
    async () => {
      const repo = await standUpRepo(BASE_FILES);
      try {
        const policy = { rules: [{ id: "r", decision: "DENY", when: { paths: ["vendor/**"] } }] };
        await _patchProjectPolicyInConfigForTests(repo.root, policy);
        await expect(_patchProjectPolicyInConfigForTests(repo.root, policy)).rejects.toThrow(
          /already declares `project_policy`/,
        );
      } finally {
        await repo.cleanup();
      }
    },
    LIFECYCLE_TIMEOUT_MS,
  );
});

describe("applySessionExpansion against the real commands", () => {
  it(
    "an ALLOWED expansion applies, changes the governing scope, and carries the widening",
    async () => {
      const repo = await standUpRepo(BASE_FILES);
      try {
        await _patchSessionScopeInConfigForTests(repo.root, { allowed: ["src/**"] });
        await commitAll(repo.root);
        const start = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, ["start"]);
        expect(start.exitCode, start.stderr).toBe(0);
        const sessionId = await _findStartedSessionIdForTests(repo.root);

        const before = await scopeShow(repo.root, sessionId);

        await _applySessionExpansionForTests({
          cliBinAbsPath: CLI_BIN_ABS_PATH,
          repoRoot: repo.root,
          sessionId,
          expansion: { allow: ["vendor/**"] },
        });

        const after = await scopeShow(repo.root, sessionId);

        // Four independent facts, because "exit 0" is consistent with having
        // done nothing at all, and because the view reports digests rather than
        // patterns there is no pattern to look for.
        expect(after.applied_expansions).toHaveLength(1);
        expect(after.moved_at_sequences.length).toBeGreaterThan(0);
        expect(after.effective_scope_digest).not.toBe(before.effective_scope_digest);
        // The applied event's own resulting digest must BE the current one, or
        // the chain and the view would be telling two different stories.
        expect(after.applied_expansions[0]?.resulting_effective_scope_digest).toBe(
          after.effective_scope_digest,
        );
        expect(after.chain_valid).toBe(true);
        // Nothing left pending: the decision consumed the request.
        expect(after.pending_requests).toHaveLength(0);
        expect(after.awaiting_application).toHaveLength(0);
      } finally {
        await repo.cleanup();
      }
    },
    LIFECYCLE_TIMEOUT_MS,
  );

  it(
    "a DENIED expansion leaves the governing scope unchanged",
    async () => {
      // The control for the test above. Without it, "the scope contains
      // vendor/**" could not distinguish an applied expansion from a request
      // that was recorded and ignored.
      const repo = await standUpRepo(BASE_FILES);
      try {
        await _patchSessionScopeInConfigForTests(repo.root, { allowed: ["src/**"] });
        await commitAll(repo.root);
        const start = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, ["start"]);
        expect(start.exitCode, start.stderr).toBe(0);
        const sessionId = await _findStartedSessionIdForTests(repo.root);

        const before = await scopeShow(repo.root, sessionId);

        const { requestDigest } = await _applySessionExpansionForTests({
          cliBinAbsPath: CLI_BIN_ABS_PATH,
          repoRoot: repo.root,
          sessionId,
          expansion: { allow: ["vendor/**"], decision: "deny" },
        });
        const after = await scopeShow(repo.root, sessionId);

        // FIRST, prove something actually happened. Empty `applied_expansions`
        // and an unchanged digest are exactly what a helper that silently did
        // nothing would also produce, so the control needs positive facts.
        //
        // 1. A canonical request digest came back, so a request was created.
        expect(requestDigest).toMatch(/^[0-9a-f]{64}$/);
        // 2. A RESOLVED DENIAL record exists, naming that exact request. The
        //    helper already threw if `scope decide` had failed, so this is
        //    about what was persisted rather than about the exit code.
        const records = await expansionRecords(repo.root, sessionId);
        const denials = records.filter(
          (r) => r.event.kind === "decision" && r.event.request_digest === requestDigest,
        );
        expect(denials, `records: ${JSON.stringify(records.map((r) => r.event))}`).toHaveLength(1);
        expect(denials[0]?.event.decision).toBe("DENY");
        // 3. And the request it answers is in the chain too.
        expect(records.some((r) => r.event.kind === "request")).toBe(true);
        // 4. Nothing was applied, which is the record a denial must NOT create.
        expect(records.some((r) => r.event.kind === "application")).toBe(false);

        // THEN, prove the denial applied nothing.
        expect(after.applied_expansions).toHaveLength(0);
        expect(after.moved_at_sequences).toHaveLength(0);
        expect(after.effective_scope_digest).toBe(before.effective_scope_digest);
        // And that it RESOLVED the request rather than leaving it hanging.
        expect(after.pending_requests).toHaveLength(0);
        expect(after.awaiting_application).toHaveLength(0);
        expect(after.chain_valid).toBe(true);
      } finally {
        await repo.cleanup();
      }
    },
    LIFECYCLE_TIMEOUT_MS,
  );
});

describe("applySessionWaiver against the real commands", () => {
  it(
    "clears the named group, and the waiver survives the second check",
    async () => {
      const repo = await standUpRepo(BASE_FILES);
      try {
        await _patchSessionScopeInConfigForTests(repo.root, { allowed: ["src/**"] });
        await commitAll(repo.root);
        const start = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, ["start"]);
        expect(start.exitCode, start.stderr).toBe(0);
        const sessionId = await _findStartedSessionIdForTests(repo.root);

        // One out-of-scope change, so the first check has a violation to find.
        await _writeFixtureFilesForTests(repo.root, [
          { path: "vendor/lib.ts", content: "export const vendor = 2;\n" },
        ]);
        const end = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, ["end"]);
        expect(end.exitCode, end.stderr).toBe(0);

        const checkArgs = ["check", "--since", sessionId];
        const firstCheck = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, checkArgs);
        // 0 for the same reason as the policy test above: the violation is
        // recorded as authority evidence, not as a finding-driven blocker.
        expect(firstCheck.exitCode, firstCheck.stdout).toBe(0);
        const firstReport = await readReport(repo.root);
        const firstReportJson = JSON.stringify(firstReport);

        // The group id the waiver will name, resolved the way the harness does,
        // through the same single-parse path the helper uses.
        const targetGroup = _changeGroupIdForPathForTests(
          _parsePersistedReportForTests(firstReportJson, "lifecycle"),
          "vendor/lib.ts",
          "lifecycle",
        );

        // The control, read STRUCTURALLY: the target group exists before the
        // waiver and is NOT cleared. Without this the post-waiver assertion
        // would prove nothing about the waiver.
        expect(groupEvidence(firstReport, targetGroup).length).toBeGreaterThan(0);
        for (const group of groupEvidence(firstReport, targetGroup)) {
          expect(group.waived_by_sequence).toBeUndefined();
        }

        const beforeWaiver = await scopeShow(repo.root, sessionId);

        await _applySessionWaiverForTests({
          cliBinAbsPath: CLI_BIN_ABS_PATH,
          repoRoot: repo.root,
          sessionId,
          reportJson: firstReportJson,
          waiver: { groups_by_path: ["vendor/lib.ts"], expected_first_check_exit_code: 0 },
        });

        const secondCheck = await runCliInRepo(CLI_BIN_ABS_PATH, repo.root, checkArgs);
        const second = await readReport(repo.root);

        // The SAME group is still the subject, so the waiver cleared the thing
        // it named rather than the report changing shape underneath it.
        const cleared = groupEvidence(second, targetGroup);
        expect(cleared.length).toBeGreaterThan(0);
        // And it IS cleared, by the field `ALLOW_ONCE` sets, read as a field
        // rather than matched as a substring.
        expect(cleared.some((g) => typeof g.waived_by_sequence === "number")).toBe(true);

        // The waiver must not WIDEN anything. A waiver clears a recovery
        // candidate; it is not an expansion, so the governing scope is
        // untouched and no application was recorded.
        const afterWaiver = await scopeShow(repo.root, sessionId);
        expect(afterWaiver.effective_scope_digest).toBe(beforeWaiver.effective_scope_digest);
        expect(afterWaiver.applied_expansions).toHaveLength(beforeWaiver.applied_expansions.length);
        expect(afterWaiver.applied_expansions).toHaveLength(0);
        expect(afterWaiver.waivers).toHaveLength(1);
        expect(beforeWaiver.waivers).toHaveLength(0);
        expect(afterWaiver.chain_valid).toBe(true);
        expect(afterWaiver.pending_requests).toHaveLength(0);

        // Unchanged by the waiver, which is the point: a waiver clears a
        // recovery candidate, and the exit code was never driven by that.
        expect(secondCheck.exitCode, secondCheck.stdout).toBe(0);
      } finally {
        await repo.cleanup();
      }
    },
    LIFECYCLE_TIMEOUT_MS,
  );
});
