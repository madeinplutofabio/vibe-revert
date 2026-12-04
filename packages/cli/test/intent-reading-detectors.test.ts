// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 8: a detector that reads the INTENT TEXT may emit only
// `context_only` rules, and the set of such detectors is DISCOVERED from the
// TypeScript AST rather than recorded.
//
// =============================================================================
// Why this invariant exists
// =============================================================================
//
// Obligation 3 of six that `docs/project-policy-contract.md` records as owed
// before 0.9.0 ships. Roadmap principle 11 says intent is never an
// authoritative policy input, and that holds structurally for the authority
// snapshot. It did not hold TRANSITIVELY: `taskTextDriftCheck` reads
// `ctx.task` and emits findings, and two policy predicates consume findings, so
// a rule could reach a decision influenced by intent.
//
// `policy-eligibility.ts` closes that by excluding the detector. This file
// closes the hole a classification table cannot: the NEXT detector that reads
// intent. A table lists what someone remembered; this walk finds what the code
// actually does, so a new intent-reading detector fails the build instead of
// becoming authoritative by omission.
//
// =============================================================================
// Why the AST, and why files map to detectors by an explicit table
// =============================================================================
//
// `grep "ctx.task"` matches prose, and these modules are heavily commented:
// `registry.ts` alone names `ctx.task` five times in comments while reading it
// nowhere. The walk is over NODES, so a comment cannot register as a read and
// a destructured or aliased binding cannot hide from one.
//
// The walk sees FILES; the eligibility table is keyed by DETECTOR ID, and the
// two names differ on purpose (`task-text-drift.ts` emits under
// `scope-expansion`, whose persisted config key and rule ids are frozen). So
// the mapping between them is written down here, asserted to name real
// detectors, and asserted to cover every discovered file. A new intent-reading
// file therefore fails with "add a row", which is the deliberate act this
// invariant exists to force.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUILTIN_CHECKS,
  DETECTOR_POLICY_ELIGIBILITY,
  INTENT_READING_DETECTOR_IDS,
} from "@viberevert/checks";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const PACKAGES = join(REPO_ROOT, "packages");

/**
 * The fields of `CheckContext` that carry the intent text.
 *
 * `task` is the only one today. Listed as data so that a future intent-bearing
 * context field is added here rather than silently escaping the walk, and the
 * test below asserts this list against the actual `CheckContext` member names.
 */
const INTENT_CONTEXT_FIELDS: readonly string[] = ["task"];

/** Discovered source file (repo-relative) to the detector id it implements. */
const FILE_TO_DETECTOR: Readonly<Record<string, string>> = {
  "packages/checks/src/detectors/task-text-drift.ts": "scope-expansion",
};

function sourceFilesUnderPackagesSrc(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith(".ts") && !full.endsWith(".d.ts")) out.push(full);
    }
  };
  for (const pkg of readdirSync(PACKAGES)) {
    const src = join(PACKAGES, pkg, "src");
    try {
      if (statSync(src).isDirectory()) walk(src);
    } catch {
      // A package without a src/ directory is not a finding.
    }
  }
  return out;
}

function repoRelative(absolute: string): string {
  return absolute
    .slice(REPO_ROOT.length + 1)
    .split("\\")
    .join("/");
}

/**
 * Whether a file READS an intent field of a check context, judged from nodes.
 *
 * Three access shapes are recognized, which is every shape this repository's
 * code could use:
 *
 *   - `ctx.task` and `context.task`: a property access whose name is an intent
 *     field. The object name is not restricted to `ctx`, because a detector is
 *     free to name its parameter anything, and narrowing by name is exactly the
 *     kind of filter that let the earlier picomatch text search miss a file.
 *   - `ctx["task"]`: an element access with a string literal.
 *   - `const { task } = ctx`: a binding pattern naming an intent field.
 *
 * The cost of being this broad is false positives: any `x.task` anywhere counts.
 * That is the right direction for a safety invariant, and the assertions below
 * are written so a false positive fails loudly rather than widening authority.
 */
function readsIntentField(file: string): boolean {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.ES2022,
    true,
  );
  const fields = new Set(INTENT_CONTEXT_FIELDS);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isPropertyAccessExpression(node) && fields.has(node.name.text)) {
      found = true;
      return;
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      fields.has(node.argumentExpression.text)
    ) {
      found = true;
      return;
    }
    if (ts.isObjectBindingPattern(node)) {
      for (const element of node.elements) {
        const name = element.propertyName ?? element.name;
        if (ts.isIdentifier(name) && fields.has(name.text)) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const DETECTOR_DIRECTORIES = ["packages/checks/src/detectors/", "packages/checks/src/classifiers/"];

const discovered = sourceFilesUnderPackagesSrc()
  .map(repoRelative)
  .filter((rel) => DETECTOR_DIRECTORIES.some((dir) => rel.startsWith(dir)))
  .filter((rel) => readsIntentField(join(REPO_ROOT, rel)))
  .sort();

describe("the intent-reading walk is sound", () => {
  it("names the real CheckContext intent field", () => {
    // Pinned against the type rather than remembered, so a renamed or added
    // intent field on the context fails here instead of making the walk blind.
    const typesFile = join(PACKAGES, "checks", "src", "types.ts");
    const source = ts.createSourceFile(
      typesFile,
      readFileSync(typesFile, "utf8"),
      ts.ScriptTarget.ES2022,
      true,
    );
    const members: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === "CheckContext") {
        for (const member of node.members) {
          if (ts.isPropertySignature(member) && member.name !== undefined) {
            members.push(member.name.getText(source));
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(members.length).toBeGreaterThan(0);
    for (const field of INTENT_CONTEXT_FIELDS) {
      expect(members, field).toContain(field);
    }
  });

  it("finds the detector that is known to read intent", () => {
    // The positive control. An empty or near-empty discovery would satisfy the
    // exclusion assertions below for the wrong reason, which is how an earlier
    // absence assertion in this milestone passed against a path that existed
    // under no outcome.
    expect(discovered).toContain("packages/checks/src/detectors/task-text-drift.ts");
  });

  it("does NOT flag a file that only names the field in comments", () => {
    // `registry.ts` mentions `ctx.task` five times in prose and reads it
    // nowhere. A text search would have flagged it, which is the difference
    // this walk is for.
    expect(readsIntentField(join(PACKAGES, "checks", "src", "registry.ts"))).toBe(false);
  });
});

describe("every intent-reading detector is context_only", () => {
  it("every discovered file is mapped to a detector", () => {
    const mapped = new Set(Object.keys(FILE_TO_DETECTOR));
    const unmapped = discovered.filter((rel) => !mapped.has(rel));
    // The failure message a new intent-reading detector gets: add a row, then
    // rule on its eligibility. It cannot be eligible by omission.
    expect(unmapped).toEqual([]);
  });

  it("every mapped file was actually discovered", () => {
    // The other direction, so a stale row cannot sit here claiming coverage of
    // a file that no longer reads intent, or that no longer exists.
    expect(Object.keys(FILE_TO_DETECTOR).sort()).toEqual(discovered);
  });

  it("every mapped detector id is registered and context_only", () => {
    const registered = new Set(BUILTIN_CHECKS.map((c) => c.id));
    const table: Readonly<Record<string, string | undefined>> = DETECTOR_POLICY_ELIGIBILITY;
    for (const [file, detectorId] of Object.entries(FILE_TO_DETECTOR)) {
      expect(registered.has(detectorId), `${file} -> ${detectorId}`).toBe(true);
      expect(table[detectorId], `${file} -> ${detectorId}`).toBe("context_only");
    }
  });

  it("agrees with the allowlist recorded in @viberevert/checks", () => {
    // Two statements of one fact, asserted equal. The package's list is what
    // the evaluator and its tests read; this walk is what proves the list is
    // complete.
    expect([...new Set(Object.values(FILE_TO_DETECTOR))].sort()).toEqual(
      [...INTENT_READING_DETECTOR_IDS].sort(),
    );
  });
});
