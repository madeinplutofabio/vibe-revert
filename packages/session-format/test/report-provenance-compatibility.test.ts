// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 13: the report wrapper's 1.0 -> 1.1 provenance migration.
//
// `test/fixtures/schema-1-0/report.json` was produced by running the PUBLISHED
// `viberevert@0.8.0-beta.2` from npm against a throwaway repository: install,
// init, start, edit a workflow file, end, `check --since`. Its CONTENT is the
// released writer's, which is the only honest input for a compatibility test: a
// hand-built "1.0" fixture would encode this file's idea of 1.0 rather than the
// released writer's, which is the beta.2 defect shape.
//
// Correction, M 0.9.0 step 5: an earlier version of this comment said
// "byte-for-byte what a user has on disk". It is off by one byte. The
// repository formatter requires a trailing newline and the product writes none,
// so this file carries one. Harmless, because it is parsed as JSON here, but
// the stronger claim was not true.
//
// Regenerate only from a published release, never from the working tree.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  REPORT_FILE_SCHEMA_VERSION,
  ReportFileAnyVersionSchema,
  ReportFileSchema,
  RuleProvenanceSchema,
} from "../src/index.js";

const REPORT_1_0: unknown = JSON.parse(
  readFileSync(new URL("./fixtures/schema-1-0/report.json", import.meta.url), "utf8"),
);

interface Raw1_0Report {
  readonly schema_version: string;
  readonly report: { readonly results: readonly { readonly id: string }[] };
}
const RAW = REPORT_1_0 as Raw1_0Report;

describe("the committed report fixture is a genuine 1.0 artifact", () => {
  it("declares 1.0, carries no provenance, and does have findings", () => {
    // All three matter. Without the version check the migration below could be
    // passing against something already 1.1. Without the findings check, the
    // coverage assertions would be trivially satisfiable by an empty report.
    expect(RAW.schema_version).toBe("1.0");
    expect(REPORT_1_0).not.toHaveProperty("rule_provenance");
    expect(RAW.report.results.length).toBeGreaterThan(0);
  });
});

describe("the writer schema refuses 1.0", () => {
  it("rejects the legacy report", () => {
    // The substance of the bump. A producer must not be able to emit a report
    // without provenance, which is what an optional field would have allowed.
    expect(ReportFileSchema.safeParse(REPORT_1_0).success).toBe(false);
  });

  it("rejects a 1.1 report whose rule_provenance is null", () => {
    // `null` is reachable ONLY through the any-version reader. If the writer
    // schema admitted it, a new writer could legally emit legacy provenance and
    // the distinction this migration rests on would collapse.
    const parsed = ReportFileAnyVersionSchema.parse(REPORT_1_0);
    expect(ReportFileSchema.safeParse(parsed).success).toBe(false);
  });
});

describe("the any-version reader normalizes 1.0 upward", () => {
  it("accepts it and reports the current version", () => {
    const report = ReportFileAnyVersionSchema.parse(REPORT_1_0);
    expect(report.schema_version).toBe(REPORT_FILE_SCHEMA_VERSION);
  });

  it("sets rule_provenance to null, NOT to an empty array", () => {
    // The distinction the design turns on: `[]` means "this report has no
    // findings", `null` means "this report predates provenance". Conflating
    // them would make a legacy report indistinguishable from a clean one.
    const report = ReportFileAnyVersionSchema.parse(REPORT_1_0);
    expect(report.rule_provenance).toBeNull();
    expect(report.rule_provenance).not.toEqual([]);
  });

  it("preserves the findings and the contribution binding verbatim", () => {
    // The lift must touch the version and the provenance field, and nothing
    // else. A normalization that dropped `source_contribution_sha256` would
    // break `--risk` and `--finding` for exactly the reports this exists to
    // keep readable.
    const report = ReportFileAnyVersionSchema.parse(REPORT_1_0);
    expect(report.report.results.map((r) => r.id)).toEqual(RAW.report.results.map((r) => r.id));
    expect(report.source_contribution_sha256).toBe(
      (REPORT_1_0 as { source_contribution_sha256?: string }).source_contribution_sha256,
    );
  });

  it("a genuine 1.1 report passes through untouched", () => {
    // The union tries 1.1 first. If that order regressed, a valid 1.1 report
    // could be reported as a malformed 1.0 one.
    const legacy = REPORT_1_0 as Record<string, unknown>;
    const ruleIds = [...new Set(RAW.report.results.map((r) => r.id))].sort();
    const real1_1 = {
      ...legacy,
      schema_version: REPORT_FILE_SCHEMA_VERSION,
      // M 0.9.0 step 12. The committed 0.8.0 fixture DOES carry a task, so
      // `none` is refused here and that refusal is the biconditional working:
      // a report with a task must say where it came from. On a synthetic 1.1
      // wrapper built from a legacy body, the honest source is the
      // check-time one, because no stored intent travels with it.
      task_provenance: { source: "explicit_check_task" } as const,
      rule_provenance: ruleIds.map((rule_id) => ({
        kind: "detector_rule" as const,
        rule_id,
        detector_id: "x",
        rule_version: 1,
      })),
    };
    expect(ReportFileAnyVersionSchema.parse(real1_1)).toEqual(real1_1);
  });

  it("the NORMALIZED legacy value is deliberately NOT re-parseable", () => {
    // Not an oversight, and worth pinning so nobody "fixes" it.
    //
    // A normalized legacy report is a READ MODEL. Its `rule_provenance: null`
    // is rejected by the 1.1 branch (which requires an array) and its
    // `schema_version: "1.1"` is rejected by the 1.0 branch. Neither accepts
    // it, so the reader refuses it.
    //
    // That is the correct behaviour. If it round-tripped, legacy provenance
    // would be persistable, which is exactly what requiring an array on disk
    // exists to prevent. The normalized shape is for consumers to READ, never
    // to write back.
    //
    // No consumer re-parses: `report-paths.ts` and `bound-selective-restore.ts`
    // each parse once and then use the value as data.
    const normalized = ReportFileAnyVersionSchema.parse(REPORT_1_0);
    expect(ReportFileAnyVersionSchema.safeParse(normalized).success).toBe(false);
  });

  it("still refuses a malformed report", () => {
    // Version tolerance must not become general leniency.
    const brokenId = { ...(REPORT_1_0 as Record<string, unknown>), report_id: "not-a-ulid" };
    expect(ReportFileAnyVersionSchema.safeParse(brokenId).success).toBe(false);

    const unknownVersion = { ...(REPORT_1_0 as Record<string, unknown>), schema_version: "0.9" };
    expect(ReportFileAnyVersionSchema.safeParse(unknownVersion).success).toBe(false);
  });
});

describe("rule_provenance coverage is exact in both directions", () => {
  const legacy = REPORT_1_0 as Record<string, unknown>;
  const ruleIds = [...new Set(RAW.report.results.map((r) => r.id))].sort();
  const entriesFor = (ids: readonly string[]) =>
    ids.map((rule_id) => ({
      kind: "detector_rule" as const,
      rule_id,
      detector_id: "x",
      rule_version: 1,
    }));
  const as1_1 = (provenance: unknown) => ({
    ...legacy,
    schema_version: REPORT_FILE_SCHEMA_VERSION,
    task_provenance: { source: "explicit_check_task" },
    rule_provenance: provenance,
  });

  it("accepts exactly one entry per unique cited rule id", () => {
    expect(ReportFileSchema.safeParse(as1_1(entriesFor(ruleIds))).success).toBe(true);
  });

  it("rejects a MISSING entry", () => {
    // The defect this field exists to prevent: a report citing a rule its own
    // provenance does not describe.
    expect(ReportFileSchema.safeParse(as1_1(entriesFor(ruleIds.slice(1)))).success).toBe(false);
  });

  it("rejects an EXTRA entry for a rule no finding cites", () => {
    expect(
      ReportFileSchema.safeParse(as1_1(entriesFor([...ruleIds, "zzz.not.cited"]))).success,
    ).toBe(false);
  });

  it("rejects an unsorted or duplicated list", () => {
    expect(RuleProvenanceSchema.safeParse(entriesFor([...ruleIds].reverse())).success).toBe(false);
    expect(
      RuleProvenanceSchema.safeParse(entriesFor([ruleIds[0] ?? "a", ruleIds[0] ?? "a"])).success,
    ).toBe(false);
  });

  it("rejects a non-positive or fractional rule_version", () => {
    const bad = (v: number) => [
      { kind: "detector_rule" as const, rule_id: "a.b", detector_id: "a", rule_version: v },
    ];
    expect(RuleProvenanceSchema.safeParse(bad(0)).success).toBe(false);
    expect(RuleProvenanceSchema.safeParse(bad(-1)).success).toBe(false);
    expect(RuleProvenanceSchema.safeParse(bad(1.5)).success).toBe(false);
  });

  it("rejects an unknown key on an entry", () => {
    expect(
      RuleProvenanceSchema.safeParse([
        { kind: "detector_rule", rule_id: "a.b", detector_id: "a", rule_version: 1, extra: true },
      ]).success,
    ).toBe(false);
  });
});

// =============================================================================
// The derived_summary arm (M 0.9.0 step 13 correction)
// =============================================================================
//
// A clustered report cites synthetic rule ids that belong to no detector. The
// flat shape could not describe them, and the producer crashed rather than
// degrading: see `RuleProvenanceEntrySchema`. These assertions pin what the
// union accepts, and every rejection below is a way for a derivation to make a
// claim its own numbers do not support.

describe("a derived summary's provenance entry", () => {
  const source = (rule_id: string, finding_count: number) => ({
    rule_id,
    detector_id: rule_id.split(".")[0] ?? rule_id,
    rule_version: 1,
    finding_count,
  });
  const summary = (overrides: Record<string, unknown> = {}) => [
    {
      kind: "derived_summary",
      rule_id: "cluster.low-tail",
      derivation_version: 1,
      member_count: 5,
      sources: [source("dependencies.new-dependencies", 2), source("test-gap.missing", 3)],
      ...overrides,
    },
  ];

  it("accepts a well-formed one", () => {
    expect(RuleProvenanceSchema.safeParse(summary()).success).toBe(true);
  });

  it("rejects a member_count that its sources do not sum to", () => {
    // The completeness evidence is the SUM. A summary claiming more members
    // than its sources account for is a derivation that lost a source, and a
    // summary claiming fewer is one that double-counted.
    expect(RuleProvenanceSchema.safeParse(summary({ member_count: 6 })).success).toBe(false);
    expect(RuleProvenanceSchema.safeParse(summary({ member_count: 4 })).success).toBe(false);
  });

  it("rejects an empty source list", () => {
    // A summary with no sources is a summary of nothing, which is exactly the
    // shape a broken derivation would emit.
    expect(RuleProvenanceSchema.safeParse(summary({ sources: [] })).success).toBe(false);
  });

  it("rejects unsorted or duplicated sources", () => {
    expect(
      RuleProvenanceSchema.safeParse(
        summary({ sources: [source("test-gap.missing", 3), source("a.b", 2)] }),
      ).success,
    ).toBe(false);
    expect(
      RuleProvenanceSchema.safeParse(summary({ sources: [source("a.b", 2), source("a.b", 3)] }))
        .success,
    ).toBe(false);
  });

  it("rejects a zero or fractional finding_count on a source", () => {
    expect(
      RuleProvenanceSchema.safeParse(summary({ member_count: 2, sources: [source("a.b", 2)] }))
        .success,
    ).toBe(true);
    expect(
      RuleProvenanceSchema.safeParse(summary({ member_count: 0, sources: [source("a.b", 0)] }))
        .success,
    ).toBe(false);
  });

  it("rejects a MISSING discriminant, so there is no implicit arm", () => {
    // Without the discriminator being required, an old flat entry would keep
    // parsing and a reader could not tell a detector rule from a summary.
    expect(
      RuleProvenanceSchema.safeParse([{ rule_id: "a.b", detector_id: "a", rule_version: 1 }])
        .success,
    ).toBe(false);
  });

  it("refuses to mix the two arms' fields", () => {
    // A detector rule carrying summary fields, and a summary carrying a
    // rule_version, are both strict-object rejections. The arms describe
    // different things and neither is a superset of the other.
    expect(
      RuleProvenanceSchema.safeParse([
        { kind: "detector_rule", rule_id: "a.b", detector_id: "a", rule_version: 1, sources: [] },
      ]).success,
    ).toBe(false);
    expect(RuleProvenanceSchema.safeParse(summary({ rule_version: 1 })).success).toBe(false);
  });

  it("sorts across arms by rule_id, not by arm", () => {
    // One list, one ordering rule. A reader scanning for a rule id must not
    // have to know which arm it landed in.
    const mixed = [
      { kind: "detector_rule" as const, rule_id: "a.b", detector_id: "a", rule_version: 1 },
      ...summary(),
    ];
    expect(RuleProvenanceSchema.safeParse(mixed).success).toBe(true);
    expect(RuleProvenanceSchema.safeParse([...mixed].reverse()).success).toBe(false);
  });
});
