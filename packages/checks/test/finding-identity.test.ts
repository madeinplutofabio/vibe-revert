// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0: at most ONE finding per persisted identity, as a registry-wide
// invariant plus the merge rules of the stage that enforces it.
//
// =============================================================================
// The defect, and why a per-detector test could not have caught it
// =============================================================================
//
// A persisted finding's identity is `(rule id, affected_paths)`, and
// `SessionReportSchema` refines those ids UNIQUE within a report. Three shipped
// detectors emitted several findings sharing one identity, so the report could
// not be written and `viberevert check` threw:
//
//   two secrets in one file              2 x `secrets.regex`
//   `postinstall` + `prepare`            2 x `dependencies.install-script`
//   two `drop_table` lines               2 x `migration.danger-term.*`
//
// Every one of the three had a test asserting that shape as INTENDED, each
// citing the D40 dedup key, which includes `evidence[0]` and is not the
// persisted identity. Three suites were green while the reports they described
// were unwritable, so the missing test was never a better per-detector
// assertion. It was this one: a claim about the whole registry, stated once, in
// terms of the identity the persisted schema actually enforces.
//
// So the fixtures below are ADVERSARIAL on purpose: each is built to make some
// detector emit twice on one path. A fixture that merely exercises a detector
// would pass against the defect.

import { DetectorResultSchema } from "@viberevert/session-format";
import { describe, expect, it } from "vitest";
import { COALESCED_EVIDENCE_CAP, coalesceFindingIdentities } from "../src/finding-coalescing.js";
import type { ChangedFileInput, CheckContext, DetectorResult } from "../src/index.js";
import { BUILTIN_CHECKS, runChecks } from "../src/index.js";

// Secret-shaped literals are CONSTRUCTED by interpolation, never written whole:
// a literal secret in a committed fixture trips GitHub Push Protection while
// being functionally identical to the detector.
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

function file(
  path: string,
  addedLines: readonly { line: number; text: string }[] = [],
  status: ChangedFileInput["status"] = "modified",
): ChangedFileInput {
  return { path, status, addedLines, removedLines: [], isBinary: false };
}

function ctx(
  changedFiles: readonly ChangedFileInput[],
  frameworks: readonly string[] = [],
): CheckContext {
  return {
    changedFiles,
    detectedFrameworks: frameworks,
    configChecks: ALL_CATEGORIES_ENABLED,
  };
}

function identity(finding: DetectorResult): string {
  return JSON.stringify([finding.id, finding.affected_paths]);
}

function duplicateIdentities(findings: readonly DetectorResult[]): string[] {
  const counts = new Map<string, number>();
  for (const f of findings) {
    const key = identity(f);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, n]) => n > 1).map(([key]) => key);
}

// =============================================================================
// The adversarial fixture table
// =============================================================================

interface Fixture {
  readonly name: string;
  readonly context: CheckContext;
  /** The detector this fixture is built to make emit more than once. */
  readonly provokes: string;
}

const FIXTURES: readonly Fixture[] = [
  {
    name: "two secrets in one file",
    provokes: "secrets.regex",
    context: ctx([
      file("src/code.ts", [{ line: 1, text: `const a = "${PAT_A}", b = "${PAT_B}";` }]),
    ]),
  },
  {
    name: "two secrets on different lines of one file",
    provokes: "secrets.regex",
    context: ctx([
      file("src/config.ts", [
        { line: 1, text: `const a = "${PAT_A}";` },
        { line: 9, text: `const b = "${PAT_B}";` },
      ]),
    ]),
  },
  {
    name: "two install-script hooks in one manifest",
    provokes: "dependencies.install-script",
    context: ctx([
      file("package.json", [
        { line: 5, text: `    "postinstall": "echo a",` },
        { line: 9, text: `    "prepare": "echo b",` },
      ]),
    ]),
  },
  {
    name: "the SAME install-script hook twice in one manifest",
    provokes: "dependencies.install-script",
    context: ctx([
      file("package.json", [
        { line: 5, text: `    "postinstall": "echo a",` },
        { line: 25, text: `    "postinstall": "echo b",` },
      ]),
    ]),
  },
  {
    name: "the same danger term on two lines of one migration",
    provokes: "migration.danger-term.rails.drop-table",
    context: ctx(
      [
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
      ["rails"],
    ),
  },
  {
    name: "every provoking shape at once, across detectors",
    provokes: "several",
    context: ctx(
      [
        file("src/code.ts", [{ line: 1, text: `const a = "${PAT_A}", b = "${PAT_B}";` }]),
        file("package.json", [
          { line: 5, text: `    "postinstall": "echo a",` },
          { line: 9, text: `    "prepare": "echo b",` },
          { line: 12, text: `    "left-pad": "^1.3.0",` },
        ]),
        file(
          "database/migrations/2026_01_01_drop.php",
          [
            { line: 5, text: "DROP TABLE users;" },
            { line: 8, text: "DROP TABLE accounts;" },
          ],
          "added",
        ),
        file("app/Http/Middleware/AuthMiddleware.php"),
      ],
      ["laravel"],
    ),
  },
];

const cases = FIXTURES.map((f) => [f.name, f] as const);

// =============================================================================
// The registry-wide invariant
// =============================================================================

describe("no two findings share a persisted identity", () => {
  it.each(cases)("%s: the raw stream has unique identities", (_label, fixture) => {
    const out = runChecks(BUILTIN_CHECKS, fixture.context);
    expect(duplicateIdentities(out.raw_results.findings)).toEqual([]);
  });

  it.each(cases)("%s: the report stream has unique identities", (_label, fixture) => {
    const out = runChecks(BUILTIN_CHECKS, fixture.context);
    expect(duplicateIdentities(out.report_results.findings)).toEqual([]);
  });

  it.each(cases)("%s: the fixture really does provoke a duplicate first", (_label, fixture) => {
    // The control, and the reason the two assertions above are not vacuous.
    // Each fixture is checked against the UNNORMALIZED detector output: if a
    // detector stopped emitting twice, these fixtures would stop testing the
    // invariant and would still pass it.
    const emitted = BUILTIN_CHECKS.flatMap((check) => check.run(fixture.context));
    expect(duplicateIdentities(emitted).length).toBeGreaterThan(0);
  });
});

// =============================================================================
// The detector contract the merge depends on
// =============================================================================

describe("findings sharing an identity carry identity-stable text", () => {
  it.each(cases)("%s: category, title, message and recommendation agree", (_label, fixture) => {
    // This is the DETECTOR obligation, asserted against raw detector output
    // rather than against the engine's repair. The merge refuses to choose
    // between two texts for one identity, so a detector that puts
    // occurrence-specific detail in its message would make the engine throw
    // on real input. Asserting it here names the detector instead.
    const byIdentity = new Map<string, DetectorResult[]>();
    for (const finding of BUILTIN_CHECKS.flatMap((check) => check.run(fixture.context))) {
      const key = identity(finding);
      const group = byIdentity.get(key);
      if (group === undefined) byIdentity.set(key, [finding]);
      else group.push(finding);
    }
    const divergent: string[] = [];
    for (const [key, group] of byIdentity) {
      const first = group[0];
      if (first === undefined) continue;
      for (const other of group) {
        for (const field of ["category", "title", "message", "recommendation"] as const) {
          if (first[field] !== other[field]) {
            divergent.push(`${key} ${field}: ${String(first[field])} / ${String(other[field])}`);
          }
        }
      }
    }
    expect(divergent).toEqual([]);
  });
});

// =============================================================================
// The merge rules
// =============================================================================

function detector(overrides: Partial<DetectorResult> = {}): DetectorResult {
  return {
    id: "test.rule",
    title: "Test finding",
    level: "low",
    confidence: "low",
    category: "test",
    message: "identity-stable message",
    evidence: [{ detail: "occurrence 1", file: "src/a.ts", line: 1 }],
    affected_paths: ["src/a.ts"],
    ...overrides,
  };
}

describe("coalesceFindingIdentities", () => {
  it("is the IDENTITY on a set of one, by reference", () => {
    // Not merely equal: the SAME OBJECT. This is what makes the stage provably
    // inert on every report a user has today, since a report carrying a
    // duplicate identity could never have been written in the first place.
    const only = detector();
    const out = coalesceFindingIdentities([only]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(only);
  });

  it("merges level and confidence UPWARD", () => {
    // A file holding a high-confidence critical secret and a low-confidence
    // medium one is a file holding a high-confidence critical secret. Taking
    // the minimum would understate evidence the detector actually found.
    const out = coalesceFindingIdentities([
      detector({ level: "medium", confidence: "low", evidence: [{ detail: "a" }] }),
      detector({
        level: "critical",
        confidence: "high",
        recommendation: undefined,
        evidence: [{ detail: "b" }],
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.level).toBe("critical");
    expect(out[0]?.confidence).toBe("high");
  });

  it("keeps a DIFFERENT path set as a different finding", () => {
    // `affected_paths` is part of the key, so nothing here merges paths. Two
    // findings over different files are two findings, and that has to stay
    // true or the stage would be a clustering pass in disguise.
    const out = coalesceFindingIdentities([
      detector({ affected_paths: ["src/a.ts"] }),
      detector({ affected_paths: ["src/b.ts"] }),
    ]);
    expect(out).toHaveLength(2);
  });

  it("keeps a different RULE as a different finding", () => {
    const out = coalesceFindingIdentities([
      detector({ id: "test.rule" }),
      detector({ id: "test.other" }),
    ]);
    expect(out).toHaveLength(2);
  });

  it("merges evidence sorted, deduplicated, and capped with one overflow entry", () => {
    const many = Array.from({ length: COALESCED_EVIDENCE_CAP + 4 }, (_, i) =>
      detector({
        evidence: [
          { detail: `occurrence ${String(i).padStart(2, "0")}`, file: "src/a.ts", line: i + 1 },
        ],
      }),
    );
    // One duplicate entry, to prove dedup happens before the cap rather than
    // letting a repeated occurrence consume a slot.
    const out = coalesceFindingIdentities([...many, many[0] as DetectorResult]);
    expect(out).toHaveLength(1);
    const evidence = out[0]?.evidence ?? [];
    expect(evidence).toHaveLength(COALESCED_EVIDENCE_CAP + 1);
    expect(evidence.slice(0, COALESCED_EVIDENCE_CAP).map((e) => e.line)).toEqual(
      Array.from({ length: COALESCED_EVIDENCE_CAP }, (_, i) => i + 1),
    );
    const overflow = evidence[COALESCED_EVIDENCE_CAP];
    expect(overflow?.detail).toBe("+4 more occurrences summarized");
    // The overflow entry carries no file, so it cannot be mistaken for one.
    expect(overflow?.file).toBeUndefined();
  });

  it("says 'occurrence' when exactly one entry overflows", () => {
    // The singular branch of the overflow text, which the cap test above does
    // not reach. An untested branch in persisted user-facing text is how a
    // "+1 more occurrences" lands in a report.
    const many = Array.from({ length: COALESCED_EVIDENCE_CAP + 1 }, (_, i) =>
      detector({ evidence: [{ detail: `occurrence ${i}`, file: "src/a.ts", line: i + 1 }] }),
    );
    const evidence = coalesceFindingIdentities(many)[0]?.evidence ?? [];
    expect(evidence[COALESCED_EVIDENCE_CAP]?.detail).toBe("+1 more occurrence summarized");
  });

  it("produces schema-valid findings", () => {
    const out = coalesceFindingIdentities([
      detector({ level: "high", recommendation: "fix it", evidence: [{ detail: "a" }] }),
      detector({ level: "high", recommendation: "fix it", evidence: [{ detail: "b" }] }),
    ]);
    for (const finding of out) {
      expect(() => DetectorResultSchema.parse(finding)).not.toThrow();
    }
  });

  it("is order-independent in everything except position", () => {
    const a = detector({ level: "low", confidence: "high", evidence: [{ detail: "a" }] });
    const b = detector({ level: "high", confidence: "low", evidence: [{ detail: "b" }] });
    const forward = coalesceFindingIdentities([a, b])[0];
    const backward = coalesceFindingIdentities([b, a])[0];
    expect(forward?.level).toBe("high");
    expect(backward?.level).toBe("high");
    expect(forward?.confidence).toBe("high");
    expect(backward?.confidence).toBe("high");
    expect(forward?.evidence).toEqual(backward?.evidence);
  });

  it("REFUSES to choose between two categories", () => {
    // Not a tie-break. Filing the finding under one category would put the
    // other half of its evidence in a category it does not belong to, and the
    // category drives the toggle that decides whether it is reported at all.
    expect(() =>
      coalesceFindingIdentities([detector({ category: "test" }), detector({ category: "other" })]),
    ).toThrow(/disagree on category/);
  });

  it.each([
    "title",
    "message",
    "recommendation",
  ] as const)("REFUSES to choose between two %s values", (field) => {
    // The alternative is selecting by input order, which puts one
    // occurrence's text on a finding that covers several. That is a false
    // statement about the finding, so it throws and the detector is fixed.
    expect(() =>
      coalesceFindingIdentities([detector(), detector({ [field]: "a different value" })]),
    ).toThrow(/disagree on /);
  });
});

// =============================================================================
// What the engine guarantees around the stage
// =============================================================================

describe("the engine's identity normalization", () => {
  it("raises a path's risk level to the MAXIMUM across merged findings", () => {
    // The merge keeps the maximum level, and the risk aggregation runs on the
    // normalized stream, so a file whose two secrets differ in severity still
    // reports the higher one. If the merge had taken the first finding's level
    // instead, this is the assertion that would have caught it.
    const out = runChecks(
      BUILTIN_CHECKS,
      ctx([
        file("src/code.ts", [
          { line: 1, text: `const a = "${PAT_A}";` },
          { line: 2, text: `const b = "${PAT_B}"; // viberevert-allow` },
        ]),
      ]),
    );
    expect(out.riskLevelByPath.get("src/code.ts")).toBe("critical");
  });

  it("normalizes BEFORE clustering, so the raw stream is already well-formed", () => {
    // "Raw" means pre-clustering and post-identity-normalization. The
    // evaluator reads the raw stream, so this ordering is what lets it treat a
    // duplicate identity as a programmatic-input failure rather than as
    // something the engine routinely hands it.
    const out = runChecks(BUILTIN_CHECKS, FIXTURES[5]?.context ?? ctx([]));
    expect(duplicateIdentities(out.raw_results.findings)).toEqual([]);
    expect(out.raw_results.findings.length).toBeGreaterThan(0);
  });
});
