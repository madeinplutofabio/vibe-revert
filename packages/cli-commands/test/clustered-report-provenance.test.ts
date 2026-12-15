// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 13 correction: a CLUSTERED report can be written at all.
//
// =============================================================================
// The defect this file exists for
// =============================================================================
//
// Step 13 added `rule_provenance` to the report wrapper, derived from the
// findings the report carries, with each detector resolved through
// `detectorIdForRule`. Every test for it used findings below the noise budget,
// so every cited rule belonged to a detector.
//
// Above the budget it does not. Clustering emits SYNTHETIC rule ids
// (`cluster.low-tail`, `cluster.<category>-tail`, `cluster.tail`) that map to
// no registered detector, and `detectorIdForRule` throws on an unmappable id
// by design. `ReportFileSchema` caps low findings at 20 as a REFINE, so above
// 20 low findings clustering is MANDATORY, a summary is emitted, and the
// provenance builder then threw. The report could not be written.
//
// This is the end-to-end control on that chain: real detectors, the real
// engine, the real report builder, the real schema parse. Every test above
// this layer used hand-built findings, which is how the defect survived.
//
// =============================================================================
// The fixture is MEASURED, not invented
// =============================================================================
//
// 30 manifest files, each adding one dependency, plus 21 `*.example` files,
// each carrying one secret-shaped literal. That produces, through the shipped
// detectors:
//
//   30 low    dependencies.new-dependencies         (one per manifest FILE)
//   30 medium path-classifier.generic.manifests     (same files, same category)
//   21 low    secrets.regex                         (DOWNGRADED, not dropped,
//                                                    because `*.example` is a
//                                                    suppression path)
//
// which is 81 raw findings and two summaries. The shape matters:
//
//   - category `dependencies` holds 60 candidates, so its tail straddles two
//     RULES from two different DETECTORS. That is the case the flat provenance
//     shape could not describe even in principle.
//   - 51 low findings force `cluster.low-tail`, the summary whose id is
//     reserved and whose emission is mandatory above the low cap.
//
// Both summaries therefore appear in one report, which is also the
// configuration that broke the old four-pass pipeline.

import {
  BUILTIN_CHECKS,
  type ChangedFileInput,
  type CheckContext,
  isClusterRuleId,
  runChecks,
} from "@viberevert/checks";
import type { RawDiff } from "@viberevert/git";
import { compareLevel, type RiskLevel } from "@viberevert/session-format";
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

// Secret-shaped literals are CONSTRUCTED by interpolation, never written
// whole: a literal secret in a committed fixture trips GitHub Push Protection
// while being functionally identical to the detector.
//
// The surrounding line shape is deliberate too. `STRIPE_KEY=<value>` matches
// TWO patterns, which emits two findings on one path under one rule id, and
// those share a `finding_id` because identity is (report, rule, paths). The
// bare assignment matches one pattern. See the note in the step 13 ledger: the
// double-match collision is a separate, pre-existing defect and not this
// file's subject.
const STRIPE_FIXTURE = `sk${"_live_"}TESTFIXTUREONLY`;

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

function manifest(index: number): ChangedFileInput {
  return {
    // Zero-padded so lexical order matches numeric order, which is what makes
    // the member arithmetic below predictable.
    path: `apps/a${String(index).padStart(2, "0")}/package.json`,
    status: "modified",
    addedLines: [{ line: 5, text: `    "left-pad": "^1.3.0",` }],
    removedLines: [],
    isBinary: false,
  };
}

function exampleConfig(index: number): ChangedFileInput {
  return {
    path: `apps/e${String(index).padStart(2, "0")}/config.example`,
    status: "modified",
    addedLines: [{ line: 1, text: `const k = "${STRIPE_FIXTURE}";` }],
    removedLines: [],
    isBinary: false,
  };
}

function fixture(manifests: number, examples: number): readonly ChangedFileInput[] {
  return [
    ...Array.from({ length: manifests }, (_, i) => manifest(i)),
    ...Array.from({ length: examples }, (_, i) => exampleConfig(i)),
  ];
}

function rawFor(changedFiles: readonly ChangedFileInput[]): RawDiff {
  return {
    entries: changedFiles.map((f) => ({
      path: f.path,
      status: "modified" as const,
      isBinary: false,
      hunks: [],
    })),
  };
}

const SINCE_META: BuildReportSinceMeta = {
  kind: "session_bound",
  sinceKind: "session_id",
  sinceRef: REPORT_ID,
  sinceResolvedSha: "0".repeat(40),
  reportId: REPORT_ID,
  startedAt: "2026-01-01T00:00:00Z",
  rollbackAvailable: false,
};

function runFixture(manifests: number, examples: number) {
  const changedFiles = fixture(manifests, examples);
  const ctx: CheckContext = {
    changedFiles,
    detectedFrameworks: [],
    configChecks: ALL_CATEGORIES_ENABLED,
  };
  // Identity-bearing mode, exactly as `check` runs it. The pre-identity
  // overload would not exercise the finding_id derivation over post-cluster
  // path sets.
  const runResult = runChecks(BUILTIN_CHECKS, ctx, { reportId: REPORT_ID });
  const file = buildReportFile({
    ctx,
    raw: rawFor(changedFiles),
    runResult,
    sinceMeta: SINCE_META,
    evaluationSource: LIVE_DIFF,
    taskProvenance: { source: "none" },
    env: FIXED_NOW_ENV,
    writtenAt: FIXED_NOW,
  });
  return { runResult, file };
}

const CLUSTERED = runFixture(30, 21);

// =============================================================================
// The fixture really does cross the thresholds
// =============================================================================

describe("the fixture clusters through real detectors", () => {
  const raw = CLUSTERED.runResult.raw_results.findings;

  it("emits the measured finding population", () => {
    // Pinned exactly. Without this, every assertion below could pass against a
    // report that never clustered, which is precisely how the defect survived
    // a suite that already covered provenance.
    const byRule = new Map<string, number>();
    for (const f of raw) byRule.set(f.id, (byRule.get(f.id) ?? 0) + 1);
    expect([...byRule.entries()].sort()).toEqual([
      ["dependencies.new-dependencies", 30],
      ["path-classifier.generic.manifests", 30],
      ["secrets.regex", 21],
    ]);
    expect(raw.filter((f) => f.level === "low")).toHaveLength(51);
  });

  it("keeps every raw finding available independently of the report", () => {
    // The raw stream is what step 8's evaluator will read. A finding absorbed
    // into a summary must still be there in full, or the noise budget would be
    // deciding what policy is allowed to see.
    expect(raw.length).toBeGreaterThan(CLUSTERED.runResult.report_results.findings.length);
    expect(raw.filter((f) => isClusterRuleId(f.id))).toEqual([]);
  });

  it("gives the exit-code gate the SAME verdict on either stream", () => {
    // `check` now reads the RAW stream for its exit code, because an exit code
    // is an enforcement outcome rather than presentation. This proves the
    // switch changed no behavior on a report that actually clusters, at every
    // threshold, and it is the assertion that would fail if a future summary
    // level rule let an absorbed finding hide from the gate.
    const atOrAbove = (findings: readonly { readonly level: RiskLevel }[], blockOn: RiskLevel) =>
      findings.some((f) => compareLevel(f.level, blockOn) >= 0);
    for (const blockOn of ["low", "medium", "high", "critical"] as const) {
      expect(atOrAbove(CLUSTERED.runResult.raw_results.findings, blockOn)).toBe(
        atOrAbove(CLUSTERED.runResult.report_results.findings, blockOn),
      );
    }
  });

  it("produces both a category tail and the mandatory low tail", () => {
    const synthetic = CLUSTERED.file.report.results
      .map((r) => r.id)
      .filter(isClusterRuleId)
      .sort();
    expect(synthetic).toEqual(["cluster.dependencies-tail", "cluster.low-tail"]);
  });
});

// =============================================================================
// The wrapper is written, and its provenance describes the summaries
// =============================================================================

describe("a clustered report wrapper", () => {
  const { file } = CLUSTERED;
  const provenance = file.rule_provenance;
  const entry = (ruleId: string) => provenance.filter((e) => e.rule_id === ruleId);

  it("is written at all, which it was not before", () => {
    // `buildReportFile` parses through `ReportFileSchema` before returning, so
    // reaching this line means both the producer and the schema accepted a
    // report citing synthetic rule ids. Before the correction this threw.
    expect(file.schema_version).toBe("1.1");
    expect(file.report.results.length).toBeGreaterThan(0);
  });

  it("gives each summary exactly ONE entry, on the derived_summary arm", () => {
    // One row per rule id is the schema's coverage rule, so the alternative
    // design of one row per source was never available.
    for (const id of ["cluster.dependencies-tail", "cluster.low-tail"]) {
      expect(entry(id)).toHaveLength(1);
      expect(entry(id)[0]?.kind).toBe("derived_summary");
    }
  });

  it("names EVERY contributing rule and detector of the straddling summary", () => {
    const row = entry("cluster.dependencies-tail")[0];
    expect(row?.kind).toBe("derived_summary");
    if (row?.kind !== "derived_summary") return;
    // Two rules from two different detectors in one summary. This is the claim
    // a flat entry could not make at all: it had room for one detector id.
    expect(row.sources).toEqual([
      {
        rule_id: "dependencies.new-dependencies",
        detector_id: "dependencies",
        rule_version: 1,
        finding_count: 30,
      },
      {
        rule_id: "path-classifier.generic.manifests",
        detector_id: "path-classifier",
        rule_version: 1,
        finding_count: 1,
      },
    ]);
    expect(row.member_count).toBe(31);
  });

  it("attributes the low tail to the detector that fed it", () => {
    const row = entry("cluster.low-tail")[0];
    expect(row?.kind).toBe("derived_summary");
    if (row?.kind !== "derived_summary") return;
    expect(row.sources.map((s) => s.detector_id)).toEqual(["secrets.regex"]);
    expect(row.sources.reduce((sum, s) => sum + s.finding_count, 0)).toBe(row.member_count);
  });

  it("never records a source that is itself synthetic", () => {
    // Summaries are never nested. The provenance builder throws rather than
    // recording one that is, and this is the assertion that would catch a
    // regression in the clustering plan rather than in the builder.
    for (const row of provenance) {
      if (row.kind !== "derived_summary") continue;
      expect(row.sources.filter((s) => isClusterRuleId(s.rule_id))).toEqual([]);
      expect(row.derivation_version).toBeGreaterThan(0);
    }
  });

  it("puts every other cited rule on the detector_rule arm", () => {
    for (const row of provenance) {
      expect(row.kind).toBe(isClusterRuleId(row.rule_id) ? "derived_summary" : "detector_rule");
    }
  });

  it("covers the cited rules exactly, in both directions", () => {
    const cited = [...new Set(file.report.results.map((r) => r.id))].sort();
    expect(provenance.map((e) => e.rule_id)).toEqual(cited);
  });
});

// =============================================================================
// The control: the same fixture BELOW both thresholds
// =============================================================================

describe("the same fixture below the caps", () => {
  const { file } = runFixture(10, 1);

  it("clusters nothing, so no provenance entry is a summary", () => {
    // The discriminating case. A builder that emitted a summary row
    // unconditionally, or one that never emitted one, would pass exactly one
    // of these two describe blocks.
    expect(file.report.results.filter((r) => isClusterRuleId(r.id))).toEqual([]);
    expect(file.rule_provenance.every((e) => e.kind === "detector_rule")).toBe(true);
    expect(file.rule_provenance.length).toBeGreaterThan(0);
  });
});
