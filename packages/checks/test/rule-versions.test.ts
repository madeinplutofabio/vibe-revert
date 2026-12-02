// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 13: the rule-version table, and the coverage that makes it
// trustworthy.
//
// `ALL_RULE_IDS` is DERIVED from the detectors' own data, so it cannot drift
// from them by omission. What a derivation cannot guarantee by itself is the
// other direction: that what the detectors actually EMIT is within the
// enumeration. A detector could construct an id the enumeration does not
// predict, and the report's provenance would then be missing an entry for a rule
// its own findings cite.
//
// So the enumeration is checked against real emissions, using the same trigger
// fixtures the predictability invariant uses.

import type { ChangedFileInput, CheckContext } from "@viberevert/checks";
import { BUILTIN_CHECKS, runChecks } from "@viberevert/checks";
import { describe, expect, it } from "vitest";

import {
  ALL_RULE_IDS,
  detectorIdForRule,
  RULE_VERSION_OVERRIDE_IDS,
  ruleVersion,
} from "../src/rule-versions.js";

const STRIPE_FIXTURE = `sk${"_live_"}TESTFIXTUREONLY`;

function changed(
  path: string,
  addedLines: readonly { line: number; text: string }[] = [],
): ChangedFileInput {
  return { path, status: "modified", addedLines, removedLines: [], isBinary: false };
}

const ALL_ENABLED = {
  secrets: true,
  dependencies: true,
  migrations: true,
  auth: true,
  payments: true,
  infra: true,
  tests: true,
  scope_expansion: true,
} as const;

function ctx(
  changedFiles: readonly ChangedFileInput[],
  extra: { readonly task?: string; readonly detectedFrameworks?: readonly string[] } = {},
): CheckContext {
  return {
    changedFiles,
    detectedFrameworks: extra.detectedFrameworks ?? [],
    configChecks: ALL_ENABLED,
    ...(extra.task !== undefined ? { task: extra.task } : {}),
  };
}

/** Contexts chosen to make as many distinct rule ids fire as possible. */
const EMITTING_CONTEXTS: readonly CheckContext[] = [
  ctx([changed(".github/workflows/deploy.yml")], {
    task: "rename a tooltip label in the settings sidebar",
  }),
  ctx([changed("package.json", [{ line: 5, text: `    "lodash": "^4.0.0",` }])]),
  ctx(
    [
      changed("db/migrate/20260101000000_drop.rb", [
        { line: 1, text: "class DropUsers < ActiveRecord::Migration[7.1]" },
        { line: 2, text: "  def up" },
        { line: 3, text: "    drop_table :users" },
        { line: 4, text: "  end" },
        { line: 5, text: "end" },
      ]),
    ],
    { detectedFrameworks: ["rails"] },
  ),
  ctx([changed("src/config.ts", [{ line: 1, text: `const k = "${STRIPE_FIXTURE}";` }])]),
  ctx([changed("app/Http/Middleware/AuthMiddleware.php")], {
    detectedFrameworks: ["laravel"],
  }),
];

function allEmittedIds(): readonly string[] {
  const ids = new Set<string>();
  for (const context of EMITTING_CONTEXTS) {
    for (const finding of runChecks([...BUILTIN_CHECKS], context).report_results.findings) {
      ids.add(finding.id);
    }
  }
  return [...ids].sort();
}

describe("ALL_RULE_IDS", () => {
  it("is sorted and free of duplicates", () => {
    expect([...ALL_RULE_IDS]).toEqual([...new Set(ALL_RULE_IDS)].sort());
  });

  it("covers every id the detectors actually emit", () => {
    // The direction a derivation cannot guarantee. An emitted id outside the
    // enumeration would mean a report citing a rule its own provenance omits.
    const known = new Set(ALL_RULE_IDS);
    const unenumerated = allEmittedIds().filter((id) => !known.has(id));
    expect(unenumerated).toEqual([]);
  });

  it("emits a non-trivial number of ids, so the check above is not vacuous", () => {
    // Without this, a bug making every detector silent would leave the coverage
    // assertion passing against an empty emission set.
    expect(allEmittedIds().length).toBeGreaterThan(1);
  });

  it("every enumerated id maps to a registered detector", () => {
    const detectorIds = BUILTIN_CHECKS.map((c) => c.id);
    for (const ruleId of ALL_RULE_IDS) {
      expect(() => detectorIdForRule(ruleId, detectorIds)).not.toThrow();
    }
  });
});

describe("detectorIdForRule", () => {
  const detectorIds = BUILTIN_CHECKS.map((c) => c.id);

  it("resolves a namespaced id to its detector", () => {
    expect(detectorIdForRule("path-classifier.generic.gh-actions", detectorIds)).toBe(
      "path-classifier",
    );
    expect(detectorIdForRule("migration.missing-down", detectorIds)).toBe("migration");
  });

  it("resolves an id that IS its detector id", () => {
    // `secrets.regex` is the case that breaks a naive split-on-first-dot: it is
    // a single-rule check whose own id contains a dot, so the answer is itself,
    // and `secrets` is not a registered detector at all.
    expect(detectorIdForRule("secrets.regex", detectorIds)).toBe("secrets.regex");
    expect(detectorIds).not.toContain("secrets");
  });

  it("prefers the LONGEST matching detector prefix", () => {
    // Guards the resolution rule rather than the current registry: if `a` and
    // `a.b` were ever both registered, `a.b.c` must resolve to `a.b`. The
    // predictability invariant forbids that pair, so this documents what the
    // resolver would do rather than a reachable state.
    expect(detectorIdForRule("a.b.c", ["a", "a.b"])).toBe("a.b");
  });

  it("throws rather than guessing for an unattributable id", () => {
    expect(() => detectorIdForRule("nosuch.rule", detectorIds)).toThrow(
      /maps to no registered detector/,
    );
  });
});

describe("ruleVersion", () => {
  it("defaults to 1 for every shipped rule", () => {
    // Every rule is on its first version today, and that is the correct state
    // rather than an unfinished one.
    for (const ruleId of ALL_RULE_IDS) {
      expect(ruleVersion(ruleId)).toBe(1);
    }
  });

  it("every override names a real rule", () => {
    // An override for an id that no longer exists is dead weight that would
    // quietly outlive the rule it described.
    const known = new Set(ALL_RULE_IDS);
    expect(RULE_VERSION_OVERRIDE_IDS.filter((id) => !known.has(id))).toEqual([]);
  });

  it("returns 1 for an unknown id rather than throwing", () => {
    // Total on purpose. Attribution failure is `detectorIdForRule`'s job and it
    // throws; versioning an id nobody knows is not an error worth a second
    // failure mode.
    expect(ruleVersion("nosuch.rule")).toBe(1);
  });
});
