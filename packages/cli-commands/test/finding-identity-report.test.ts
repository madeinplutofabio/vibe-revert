// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0: the three inputs that made `viberevert check` throw now produce a
// report that can be written.
//
// =============================================================================
// Why this file is here and not in @viberevert/checks
// =============================================================================
//
// The defect was only visible where the engine meets the persisted schema.
// `SessionReportSchema` refines `finding_id` UNIQUE within a report, and
// identity is `(report_id, rule_id, affected_paths)`, so two findings sharing a
// rule and a path set made the report fail its own validation and the command
// throw a stack trace. The checks suite could not see that: it does not build
// reports. The session-format suite could not see it either: it does not run
// detectors. This file is the seam, and the seam is where the crash lived.
//
// Each case below was MEASURED as a crash through this exact composition
// before the fix, so none of them is a hypothetical.

import {
  BUILTIN_CHECKS,
  type ChangedFileInput,
  type CheckContext,
  runChecks,
} from "@viberevert/checks";
import type { RawDiff } from "@viberevert/git";
import { describe, expect, it } from "vitest";

import {
  type BuildReportSinceMeta,
  buildReportFile,
  type ReportEvaluationSource,
} from "../src/check-orchestration.js";
import { VIBEREVERT_TEST_FIXED_NOW } from "../src/runtime-env.js";

const REPORT_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
/** The run's single resolved timestamp, as the fixed clock would answer. */
const FIXED_NOW = "2026-01-01T00:00:00Z";
const FIXED_NOW_ENV = { [VIBEREVERT_TEST_FIXED_NOW]: FIXED_NOW };
const LIVE_DIFF: ReportEvaluationSource = { kind: "live_diff" };

// Secret-shaped literals are CONSTRUCTED by interpolation, never written whole.
const PAT_A = `ghp${"_"}AbCdEfGhIjKlMnOpQrStUvWxYz0123456789aB`;
const PAT_B = `ghp${"_"}ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210AbCd`;

const ALL_CATEGORIES_ENABLED = {
  secrets: true,
  dependencies: true,
  migrations: true,
  auth: true,
  payments: true,
  infra: true,
  tests: true,
  scope_expansion: true,
} as const;

const SINCE_META: BuildReportSinceMeta = {
  kind: "session_bound",
  sinceKind: "session_id",
  sinceRef: REPORT_ID,
  sinceResolvedSha: "0".repeat(40),
  reportId: REPORT_ID,
  startedAt: "2026-01-01T00:00:00Z",
  rollbackAvailable: false,
};

function file(
  path: string,
  addedLines: readonly { line: number; text: string }[],
  status: ChangedFileInput["status"] = "modified",
): ChangedFileInput {
  return { path, status, addedLines, removedLines: [], isBinary: false };
}

function rawFor(changedFiles: readonly ChangedFileInput[]): RawDiff {
  return {
    entries: changedFiles.map((f) => ({
      path: f.path,
      status: f.status === "added" ? ("added" as const) : ("modified" as const),
      isBinary: false,
      hunks: [],
    })),
  };
}

/** The real composition `viberevert check` runs: engine, then report builder. */
function report(changedFiles: readonly ChangedFileInput[], frameworks: readonly string[] = []) {
  const ctx: CheckContext = {
    changedFiles,
    detectedFrameworks: frameworks,
    configChecks: ALL_CATEGORIES_ENABLED,
  };
  // Identity-bearing mode, as the command runs it. The pre-identity overload
  // would not mint the finding ids whose collision was the crash.
  const runResult = runChecks(BUILTIN_CHECKS, ctx, { reportId: REPORT_ID });
  // `buildReportFile` parses through `ReportFileSchema` before returning, so a
  // duplicate identity throws from inside this call.
  return buildReportFile({
    ctx,
    raw: rawFor(changedFiles),
    runResult,
    sinceMeta: SINCE_META,
    evaluationSource: LIVE_DIFF,
    taskProvenance: { source: "none" },
    env: FIXED_NOW_ENV,
    writtenAt: FIXED_NOW,
  });
}

interface Case {
  readonly name: string;
  readonly files: readonly ChangedFileInput[];
  readonly frameworks?: readonly string[];
  readonly rule: string;
  /** Evidence details the one surviving finding must carry, one per occurrence. */
  readonly evidence: readonly string[];
}

const CASES: readonly Case[] = [
  {
    name: "two different secrets in one file",
    files: [
      file("src/config.ts", [
        { line: 1, text: `const a = "${PAT_A}";` },
        { line: 9, text: `const b = "${PAT_B}";` },
      ]),
    ],
    rule: "secrets.regex",
    evidence: ["[occurrence 1, col ", "[occurrence 2, col "],
  },
  {
    name: "two lifecycle hooks in one manifest",
    files: [
      file("package.json", [
        { line: 5, text: `    "postinstall": "echo a",` },
        { line: 9, text: `    "prepare": "echo b",` },
      ]),
    ],
    rule: "dependencies.install-script",
    evidence: ["install-script: postinstall", "install-script: prepare"],
  },
  {
    name: "two drop_table lines in one migration",
    files: [
      file(
        "db/migrate/20260101000000_drop.rb",
        [
          { line: 1, text: "class DropThings < ActiveRecord::Migration[7.1]" },
          { line: 3, text: "    drop_table :users" },
          { line: 4, text: "    drop_table :posts" },
          { line: 6, text: "  def down" },
        ],
        "added",
      ),
    ],
    frameworks: ["rails"],
    rule: "migration.danger-term.rails.drop-table",
    evidence: ["danger-term: rails.drop-table"],
  },
];

const cases = CASES.map((c) => [c.name, c] as const);

describe("a report whose detectors emit twice on one path", () => {
  it.each(cases)("%s: the report is written at all", (_label, testCase) => {
    // Before the fix this threw a ZodError: "finding_id values must be unique
    // within a report". Reaching this line is the whole regression.
    const file_ = report(testCase.files, testCase.frameworks ?? []);
    expect(file_.report.results.length).toBeGreaterThan(0);
  });

  it.each(cases)("%s: the rule contributes exactly ONE finding", (_label, testCase) => {
    const findings = report(testCase.files, testCase.frameworks ?? []).report.results.filter(
      (r) => r.id === testCase.rule,
    );
    expect(findings).toHaveLength(1);
  });

  it.each(cases)("%s: every occurrence survives in evidence", (_label, testCase) => {
    // The merge compresses presentation, not evidence of what was found. If it
    // kept only the first result's evidence, this is what would catch it.
    const finding = report(testCase.files, testCase.frameworks ?? []).report.results.find(
      (r) => r.id === testCase.rule,
    );
    expect(finding).toBeDefined();
    const details = (finding?.evidence ?? []).map((e) => e.detail);
    for (const expected of testCase.evidence) {
      expect(details.some((d) => d.includes(expected))).toBe(true);
    }
  });

  it.each(cases)("%s: finding ids are unique and provenance covers them", (_label, testCase) => {
    const built = report(testCase.files, testCase.frameworks ?? []);
    const ids = built.report.results.map((r) => r.finding_id);
    expect(new Set(ids).size).toBe(ids.length);
    // One provenance row per cited rule, which is the same correspondence the
    // wrapper schema refines. A duplicate identity would have broken both.
    const cited = [...new Set(built.report.results.map((r) => r.id))].sort();
    expect(built.rule_provenance.map((e) => e.rule_id)).toEqual(cited);
  });
});

describe("the ordinary single-occurrence case is untouched", () => {
  it("one secret in one file still reports one finding naming its file", () => {
    // The control. A fix that collapsed everything, or that dropped findings,
    // would pass every assertion above and fail here.
    const built = report([file("src/config.ts", [{ line: 1, text: `const a = "${PAT_A}";` }])]);
    const findings = built.report.results.filter((r) => r.id === "secrets.regex");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toBe("Possible secret in src/config.ts");
    expect(findings[0]?.evidence).toHaveLength(1);
    expect(findings[0]?.evidence[0]?.line).toBe(1);
  });
});
