// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 13 correction: the clustering CONTRACT, as invariants rather
// than per-case expectations.
//
// =============================================================================
// Why this file exists, when severity.test.ts already covers clustering
// =============================================================================
//
// That suite asserts outcomes: this many individuals, this summary, that
// level. It cannot state the properties the pipeline has to hold for ALL
// inputs, and two of those properties were false in the shipped four-pass
// implementation:
//
//   1. Clustering must form a PARTITION. With 35 distinct low findings in one
//      category, the per-category summary over 6 members was itself absorbed
//      into `cluster.low-tail`, which then carried 16 paths: 10 individuals
//      plus the absorbed summary's 6. Six findings were members of two
//      summaries, so counting members twice was not a possible defect, it was
//      the behavior. A test asserting "the low cap holds" passed throughout.
//
//   2. A summary must never be an INPUT to a later cap. The absorption above
//      is what happens when it is, and it was load-bearing: `ReportFileSchema`
//      refines the low count over all results INCLUDING summaries, so a
//      summary that could not be dropped would have pushed the count past the
//      cap. The fix therefore had to reserve capacity, not merely exempt
//      summaries.
//
// So the assertions here are stated over MANY scenarios through one table,
// because a partition that holds for the cases someone thought to write is not
// a partition. Each scenario below is also a boundary the caps turn on.
//
// =============================================================================
// What clustering does NOT preserve
// =============================================================================
//
// Detailed individual presentation is intentionally compressed: an absorbed
// finding's title, message and evidence do not survive into the report. Paths,
// counts and rule provenance do. The earlier claim that "no evidence is lost"
// was wrong, and these tests assert the narrower, true property.

import { DetectorResultSchema } from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import type {
  DetectorResult,
  RawFindingSet,
  ReportFindingSet,
  RiskLevel,
  SummaryDerivation,
} from "../src/index.js";
import {
  CLUSTER_CAP_LOW,
  CLUSTER_CAP_PER_CATEGORY,
  CLUSTER_CAP_TOTAL,
  clusterFindings,
  DERIVATION_VERSION,
  isClusterRuleId,
  SYNTHETIC_CLUSTER_PREFIX,
  sortFindings,
} from "../src/index.js";

// =============================================================================
// Fixtures
// =============================================================================

/**
 * One finding per call, with a UNIQUE path unless the caller says otherwise.
 *
 * Unique paths are what make the partition observable from outside: a summary
 * carries the union of its members' paths, so with one path per finding the
 * report's paths can be counted rather than merely inspected.
 */
function finding(opts: {
  id?: string;
  category?: string;
  level?: RiskLevel;
  path: string;
  detail?: string;
}): DetectorResult {
  const level: RiskLevel = opts.level ?? "low";
  const base = {
    id: opts.id ?? "test.finding",
    title: "Test finding",
    level,
    confidence: "medium" as const,
    category: opts.category ?? "test",
    message: "test message",
    evidence: [{ detail: opts.detail ?? `detail for ${opts.path}`, file: opts.path }],
    affected_paths: [opts.path],
  };
  return level === "high" || level === "critical" ? { ...base, recommendation: "fix it" } : base;
}

/** `count` findings in one category, each with its own path and detail. */
function series(opts: {
  count: number;
  category: string;
  level?: RiskLevel;
  id?: string;
  prefix?: string;
}): DetectorResult[] {
  const prefix = opts.prefix ?? opts.category;
  return Array.from({ length: opts.count }, (_, i) =>
    finding({
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      category: opts.category,
      ...(opts.level !== undefined ? { level: opts.level } : {}),
      // Zero-padded so lexical order matches numeric order, which keeps the
      // "which ones were absorbed" assertions readable.
      path: `src/${prefix}/f${String(i).padStart(3, "0")}.ts`,
    }),
  );
}

/** Deterministic shuffle: a seeded LCG, so a failure is reproducible. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const j = state % (i + 1);
    const a = out[i];
    const b = out[j];
    if (a !== undefined && b !== undefined) {
      out[i] = b;
      out[j] = a;
    }
  }
  return out;
}

function pathsOf(findings: readonly DetectorResult[]): string[] {
  return findings.flatMap((f) => [...f.affected_paths]);
}

function summariesIn(findings: readonly DetectorResult[]): readonly DetectorResult[] {
  return findings.filter((f) => isClusterRuleId(f.id));
}

// =============================================================================
// The scenario table
// =============================================================================
//
// Every scenario runs through EVERY invariant below. The cases are chosen so
// each cap boundary is crossed in both directions, and so the two
// configurations that broke the old pipeline are present.

interface Scenario {
  readonly name: string;
  readonly findings: readonly DetectorResult[];
  /** Distinct dedup keys. Equal to `findings.length` unless duplicates exist. */
  readonly candidates: number;
}

const DUPLICATE_HEAVY_CATEGORY = ((): readonly DetectorResult[] => {
  // 31 distinct findings, with the two LAST in sort order duplicated twice
  // each. The duplicates collapse first, so the tail summary's member_count
  // must count candidates (2) rather than raw findings (6).
  const distinct = series({ count: 31, category: "dup" });
  const tail = distinct.slice(-2);
  return [...distinct, ...tail, ...tail];
})();

const SCENARIOS: readonly Scenario[] = [
  { name: "empty", findings: [], candidates: 0 },
  { name: "one finding", findings: series({ count: 1, category: "a" }), candidates: 1 },
  {
    name: "per-category cap EXACTLY, no summary owed",
    findings: series({ count: CLUSTER_CAP_PER_CATEGORY, category: "a", level: "medium" }),
    candidates: CLUSTER_CAP_PER_CATEGORY,
  },
  {
    name: "per-category cap plus one, the first summary",
    findings: series({ count: CLUSTER_CAP_PER_CATEGORY + 1, category: "a", level: "medium" }),
    candidates: CLUSTER_CAP_PER_CATEGORY + 1,
  },
  {
    name: "low cap EXACTLY, no low tail owed",
    findings: series({ count: CLUSTER_CAP_LOW, category: "a" }),
    candidates: CLUSTER_CAP_LOW,
  },
  {
    name: "low cap plus one",
    findings: series({ count: CLUSTER_CAP_LOW + 1, category: "a" }),
    candidates: CLUSTER_CAP_LOW + 1,
  },
  {
    name: "THE OLD DEFECT: 35 low findings in one category",
    findings: series({ count: 35, category: "a" }),
    candidates: 35,
  },
  {
    name: "two low-heavy categories",
    findings: [...series({ count: 35, category: "a" }), ...series({ count: 35, category: "b" })],
    candidates: 70,
  },
  {
    name: "duplicates that land INSIDE a summary",
    findings: DUPLICATE_HEAVY_CATEGORY,
    candidates: 31,
  },
  {
    name: "total cap EXACTLY across many categories",
    findings: Array.from({ length: 5 }, (_, c) =>
      series({ count: 18, category: `c${c}`, level: "medium" }),
    ).flat(),
    candidates: 90,
  },
  {
    name: "total cap plus one across many categories",
    findings: [
      ...Array.from({ length: 5 }, (_, c) =>
        series({ count: 18, category: `c${c}`, level: "medium" }),
      ).flat(),
      ...series({ count: 1, category: "extra", level: "medium" }),
    ],
    candidates: 91,
  },
  {
    name: "MORE low category summaries than the low cap, forcing flattening",
    // 21 categories each over the per-category cap, every finding low. That
    // owes 21 low summaries against a cap of 20, so reserved summaries would
    // themselves exceed a cap unless they are flattened.
    findings: Array.from({ length: 21 }, (_, c) =>
      series({ count: CLUSTER_CAP_PER_CATEGORY + 1, category: `c${String(c).padStart(2, "0")}` }),
    ).flat(),
    candidates: 21 * (CLUSTER_CAP_PER_CATEGORY + 1),
  },
  {
    name: "mixed levels with a high-risk minority",
    findings: [
      ...series({ count: 40, category: "a" }),
      ...series({ count: 3, category: "sec", level: "critical" }),
      ...series({ count: 12, category: "mid", level: "medium" }),
    ],
    candidates: 55,
  },
];

const cases = SCENARIOS.map((s) => [s.name, s] as const);

// =============================================================================
// Partition 1: raw findings to candidates
// =============================================================================

describe("partition 1, raw findings to deduplicated candidates", () => {
  it.each(cases)("%s: candidate_count is the number of distinct identities", (_label, scenario) => {
    expect(clusterFindings(scenario.findings).candidate_count).toBe(scenario.candidates);
  });

  it("a merge carries the UNION of both path sets, never the winner's alone", () => {
    // Deduplication is where a path set can silently go missing: the winner is
    // chosen on level, and without the union the loser's paths would vanish
    // while the report still claimed to cover the finding.
    const a = finding({ path: "src/a.ts", detail: "same", level: "low" });
    const b = { ...a, level: "high" as const, recommendation: "fix", affected_paths: ["src/b.ts"] };
    const out = clusterFindings([a, b]);
    expect(out.candidate_count).toBe(1);
    expect(out.report_results.findings[0]?.affected_paths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(out.report_results.findings[0]?.level).toBe("high");
  });

  it("the raw stream is NOT deduplicated: it is the input, verbatim", () => {
    // The evaluator reads raw. If clustering deduplicated it, the authoritative
    // stream would already be a product of the noise budget.
    const a = finding({ path: "src/a.ts", detail: "same" });
    const out = clusterFindings([a, a, a]);
    expect(out.raw_results.findings).toHaveLength(3);
    expect(out.candidate_count).toBe(1);
  });
});

// =============================================================================
// Partition 2: candidates to terminal outputs
// =============================================================================

describe("partition 2, every candidate terminates exactly once", () => {
  it.each(cases)("%s: individuals plus summarized members equal the candidates", (_l, scenario) => {
    const out = clusterFindings(scenario.findings);
    const summaries = summariesIn(out.report_results.findings);
    const individuals = out.report_results.findings.length - summaries.length;
    const summarized = out.derivations.reduce((sum, d) => sum + d.member_count, 0);
    // The assertion the old pipeline could not satisfy. A candidate absorbed
    // twice would make this sum exceed the candidate count.
    expect(individuals + summarized).toBe(out.candidate_count);
  });

  it.each(cases)("%s: every raw path still appears somewhere in the report", (_l, scenario) => {
    const out = clusterFindings(scenario.findings);
    const reported = new Set(pathsOf(out.report_results.findings));
    const missing = [...new Set(pathsOf(scenario.findings))].filter((p) => !reported.has(p));
    // Paths are the machine-complete field, and the only one a summary is
    // required to carry in full. Losing one would make selective recovery
    // unable to reach a change the report counted.
    expect(missing).toEqual([]);
  });

  it.each(cases)("%s: no candidate path is claimed by two summaries", (_l, scenario) => {
    const out = clusterFindings(scenario.findings);
    const summaries = summariesIn(out.report_results.findings);
    const counts = new Map<string, number>();
    for (const path of summaries.flatMap((s) => [...s.affected_paths])) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    // Every fixture gives each finding its own path, so a path in two
    // summaries is a finding absorbed twice: exactly the old defect.
    expect([...counts.entries()].filter(([, n]) => n > 1)).toEqual([]);
  });

  it.each(cases)("%s: a summary never summarizes another summary", (_l, scenario) => {
    const out = clusterFindings(scenario.findings);
    const nested = out.derivations.flatMap((d) =>
      d.sources
        .filter((s) => isClusterRuleId(s.rule_id))
        .map((s) => `${d.summary_rule_id}<-${s.rule_id}`),
    );
    expect(nested).toEqual([]);
  });

  it.each(cases)("%s: both schema caps hold on the report stream", (_l, scenario) => {
    const out = clusterFindings(scenario.findings);
    const report = out.report_results.findings;
    expect(report.filter((f) => f.level === "low").length).toBeLessThanOrEqual(CLUSTER_CAP_LOW);
    expect(report.length).toBeLessThanOrEqual(CLUSTER_CAP_TOTAL);
    for (const f of report) {
      const perCategory = report.filter((r) => r.category === f.category).length;
      expect(perCategory).toBeLessThanOrEqual(CLUSTER_CAP_PER_CATEGORY);
    }
  });

  it.each(cases)("%s: every report finding is schema-valid", (_l, scenario) => {
    // severity.ts does not import the schema, so a synthesized summary's
    // validity is only ever proven here or by the engine's re-parse.
    for (const f of clusterFindings(scenario.findings).report_results.findings) {
      expect(() => DetectorResultSchema.parse(f)).not.toThrow();
    }
  });
});

// =============================================================================
// The raw stream is immutable
// =============================================================================

describe("clustering mutates nothing it was given", () => {
  it.each(cases)("%s: the input array and findings are byte-identical after", (_l, scenario) => {
    const before = JSON.stringify(scenario.findings);
    const out = clusterFindings(scenario.findings);
    expect(JSON.stringify(scenario.findings)).toBe(before);
    // Same reference, not a copy that happens to match: the raw stream IS the
    // input, so a later mutation of either cannot make them disagree.
    expect(out.raw_results.findings).toBe(scenario.findings);
    expect(JSON.stringify(out.raw_results.findings)).toBe(before);
  });

  it("survives a DEEP-FROZEN input, so a mutation would throw rather than pass", () => {
    // The byte-identity check above proves nothing was changed. This proves
    // nothing TRIED: a frozen object under strict mode throws on write, and
    // every module here is ESM and therefore strict.
    const findings = [
      ...series({ count: 35, category: "a" }),
      ...series({ count: 3, category: "b" }),
    ];
    for (const f of findings) {
      Object.freeze(f.affected_paths);
      Object.freeze(f.evidence);
      for (const e of f.evidence) Object.freeze(e);
      Object.freeze(f);
    }
    Object.freeze(findings);
    expect(() => clusterFindings(findings)).not.toThrow();
  });
});

// =============================================================================
// Determinism
// =============================================================================

describe("the derivation is deterministic", () => {
  it.each(cases)("%s: input order changes neither the report nor the sources", (_l, scenario) => {
    // `clusterFindings` returns individuals before summaries and does not sort
    // the whole stream (the engine does), so the comparison sorts first. What
    // must match is WHICH findings survived and HOW they were attributed.
    const canonical = clusterFindings(scenario.findings);
    const expectedReport = JSON.stringify(sortFindings(canonical.report_results.findings));
    const expectedDerivations = JSON.stringify(canonical.derivations);

    for (const seed of [1, 7, 991, 20260101]) {
      const out = clusterFindings(shuffled(scenario.findings, seed));
      expect(JSON.stringify(sortFindings(out.report_results.findings))).toBe(expectedReport);
      expect(JSON.stringify(out.derivations)).toBe(expectedDerivations);
    }
  });

  it.each(cases)("%s: the same input twice produces the same bytes", (_l, scenario) => {
    expect(JSON.stringify(clusterFindings(scenario.findings))).toBe(
      JSON.stringify(clusterFindings(scenario.findings)),
    );
  });
});

// =============================================================================
// Derivation integrity
// =============================================================================

describe("every derivation is bound to its summary structurally", () => {
  it.each(cases)("%s: derivations and synthetic report findings correspond", (_l, scenario) => {
    const out = clusterFindings(scenario.findings);
    const summaryIds = summariesIn(out.report_results.findings)
      .map((f) => f.id)
      .sort();
    const derivedIds = out.derivations.map((d) => d.summary_rule_id).sort();
    // Both directions. A derivation for a summary the report does not carry is
    // as wrong as a summary with no derivation, and the wrapper's provenance
    // builder refuses both.
    expect(derivedIds).toEqual(summaryIds);
    expect(new Set(derivedIds).size).toBe(derivedIds.length);
  });

  it.each(cases)("%s: sources sum to member_count and are sorted unique", (_l, scenario) => {
    for (const d of clusterFindings(scenario.findings).derivations) {
      expect(d.sources.length).toBeGreaterThan(0);
      expect(d.sources.reduce((sum, s) => sum + s.finding_count, 0)).toBe(d.member_count);
      const ids = d.sources.map((s) => s.rule_id);
      expect(ids).toEqual([...new Set(ids)].sort());
      for (const s of d.sources) expect(s.finding_count).toBeGreaterThan(0);
      expect(d.derivation_version).toBe(DERIVATION_VERSION);
    }
  });

  it("member_count counts CANDIDATES, not raw findings", () => {
    // The duplicate-heavy scenario puts 6 raw findings over 2 identities into
    // the tail. Counting raw would overstate what the summary stands for, and
    // would also contradict the candidate partition above.
    const out = clusterFindings(DUPLICATE_HEAVY_CATEGORY);
    const tail = out.derivations.find(
      (d) => d.summary_rule_id === `${SYNTHETIC_CLUSTER_PREFIX}.dup-tail`,
    );
    expect(tail).toBeDefined();
    expect(tail?.member_count).toBe(2);
    expect(tail?.sources.reduce((sum, s) => sum + s.finding_count, 0)).toBe(2);
  });

  it("names every contributing rule when a summary spans several", () => {
    // A summary over two rules must cite both, with the right counts, or
    // provenance would attribute a finding to a rule that did not produce it.
    //
    // The split is 35 and 5 rather than 20 and 20 on purpose. The comparator
    // orders by id before file, so an even split would put the whole tail
    // inside `beta.rule` and the test would prove only that a summary cites
    // ONE rule, which is the case that was never in doubt. 35 alpha then 5
    // beta makes the per-category tail straddle the boundary: 11 members, the
    // last 6 alpha plus all 5 beta.
    const findings = [
      ...series({ count: 35, category: "a", id: "alpha.rule" }),
      ...series({ count: 5, category: "a", id: "beta.rule", prefix: "b" }),
    ];
    const out = clusterFindings(findings);
    const derivation = out.derivations.find(
      (d) => d.summary_rule_id === `${SYNTHETIC_CLUSTER_PREFIX}.a-tail`,
    );
    expect(derivation?.sources).toEqual([
      { rule_id: "alpha.rule", finding_count: 6 },
      { rule_id: "beta.rule", finding_count: 5 },
    ]);
    expect(derivation?.member_count).toBe(11);
  });
});

// =============================================================================
// The reserved synthetic namespace
// =============================================================================

describe("the synthetic namespace is reserved, and the reservation is enforced", () => {
  it("recognizes exactly the cluster namespace", () => {
    expect(SYNTHETIC_CLUSTER_PREFIX).toBe("cluster");
    expect(isClusterRuleId("cluster")).toBe(true);
    expect(isClusterRuleId("cluster.low-tail")).toBe(true);
    expect(isClusterRuleId("cluster.a-tail")).toBe(true);
    // Near misses, which a `startsWith("cluster")` test would wrongly claim.
    expect(isClusterRuleId("clustered.rule")).toBe(false);
    expect(isClusterRuleId("secrets.cluster")).toBe(false);
    expect(isClusterRuleId("")).toBe(false);
  });

  it("REFUSES a detector finding that carries a synthetic rule id", () => {
    // Only clustering mints these ids. A detector emitting one would make the
    // provenance builder look for a derivation that does not exist, and the
    // report would claim a summary where there is a finding.
    expect(() => clusterFindings([finding({ id: "cluster.low-tail", path: "src/a.ts" })])).toThrow(
      /reserved synthetic rule id/,
    );
  });

  it("REFUSES a category whose tail id would collide with a reserved one", () => {
    // A category named `low` yields `cluster.low-tail`, which is the low-tail
    // summary's id. Two different summaries sharing an id would make the
    // derivation binding ambiguous, and the binding is keyed on that id.
    expect(() =>
      clusterFindings(series({ count: CLUSTER_CAP_PER_CATEGORY + 1, category: "low" })),
    ).toThrow(/reserved summary id/);
  });
});

// =============================================================================
// Stream inversion is a TYPE error, not a convention
// =============================================================================

describe("the two streams cannot be swapped", () => {
  it("tags each stream at runtime", () => {
    const out = clusterFindings(series({ count: 2, category: "a" }));
    expect(out.raw_results.kind).toBe("raw");
    expect(out.report_results.kind).toBe("report");
  });

  it("refuses the swap at COMPILE time", () => {
    // These two lines are the actual assertion, and they fail the build rather
    // than the suite if the streams ever become structurally interchangeable.
    // A runtime check cannot deliver this: by the time a value is inspected,
    // the wrong stream has already been handed to the evaluator.
    const out = clusterFindings(series({ count: 2, category: "a" }));
    // @ts-expect-error a raw stream is not a report stream
    const asReport: ReportFindingSet<DetectorResult> = out.raw_results;
    // @ts-expect-error a report stream is not a raw stream
    const asRaw: RawFindingSet<DetectorResult> = out.report_results;
    expect(asReport.kind).toBe("raw");
    expect(asRaw.kind).toBe("report");
  });

  it("types a derivation as its own record", () => {
    const out = clusterFindings(series({ count: 35, category: "a" }));
    const first: SummaryDerivation | undefined = out.derivations[0];
    expect(first?.summary_rule_id).toMatch(/^cluster\./);
  });
});

// =============================================================================
// The old defect, as an exact arithmetic claim
// =============================================================================

describe("the 35-low-finding case, measured", () => {
  const out = clusterFindings(series({ count: 35, category: "a" }));
  const report = out.report_results.findings;

  it("produces a category summary AND a low tail, neither inside the other", () => {
    const ids = summariesIn(report)
      .map((f) => f.id)
      .sort();
    expect(ids).toEqual(["cluster.a-tail", "cluster.low-tail"]);
  });

  it("accounts for all 35 findings exactly once", () => {
    const summaries = summariesIn(report);
    const individuals = report.length - summaries.length;
    const summarized = out.derivations.reduce((sum, d) => sum + d.member_count, 0);
    expect(individuals + summarized).toBe(35);
    // The number the old implementation got wrong: `cluster.low-tail` carried
    // 16 paths for 10 individual members, because it had swallowed the
    // category summary's 6.
    const lowTail = out.derivations.find((d) => d.summary_rule_id === "cluster.low-tail");
    const lowTailFinding = report.find((f) => f.id === "cluster.low-tail");
    expect(lowTailFinding?.affected_paths.length).toBe(lowTail?.member_count);
  });

  it("keeps the low report count at the cap, not below it", () => {
    // Reserved capacity must not be over-reserved either: a pipeline that
    // dropped findings defensively would also pass a cap assertion.
    expect(report.filter((f) => f.level === "low").length).toBe(CLUSTER_CAP_LOW);
  });
});
