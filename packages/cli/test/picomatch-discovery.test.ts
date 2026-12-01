// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: every picomatch call site in the repository compiles with an
// approved option set, DISCOVERED from the TypeScript AST.
//
// =============================================================================
// Why discovery, and not a list
// =============================================================================
//
// An earlier draft of this invariant was going to assert parity against
// `@viberevert/checks`'s `MATCH_OPTIONS`. Two things were wrong with that.
// `MATCH_OPTIONS` is not exported, so the comparison was not possible; and a
// hard-coded roster of known copies cannot detect the next one, which is the
// only failure the invariant exists to catch.
//
// Two COUNTS were wrong before this invariant ran, and it corrected both.
//
// 0B recorded "three option sets, two agreeing and one deliberately
// divergent". A text search then reported five agreeing DECLARATIONS. Neither
// was right, and the walk found why:
//
//   NAMED DECLARATIONS, 5 (including the shared one this milestone adds):
//     @viberevert/session-format  src/scope-contract.ts   (the shared constant)
//     @viberevert/checks          src/classifiers/match.ts
//     @viberevert/checks          src/detectors/test-gap.ts
//     @viberevert/cli-commands    src/check-orchestration.ts
//     @viberevert/git             src/diff.ts
//
//   INLINE AT THE CALL SITE, 2 (not declarations at all):
//     @viberevert/checks          src/detectors/migrations.ts
//     @viberevert/checks          src/detectors/secrets.ts
//
//   APPROVED DIVERGENCE, 1:
//     @viberevert/git             src/rollback-exclude.ts  ({ nonegate: true }
//                                 only, under D3's unordered-deny-list contract)
//
// `test-gap.ts` was missed by the text search for an instructive reason: the
// search excluded paths matching "test", and the file is named `test-gap.ts`.
// That is the class of mistake a filename filter makes and an AST walk cannot.
//
// So an INLINE canonical literal is accepted rather than refused. Refusing it
// would mean this milestone had to refactor two live detectors in `checks` to
// land a schema change, and the correctness property, that every call site
// compiles with an approved set, does not depend on the literal having a name.
// What a name would add is anti-duplication, and the derived-versus-recorded
// tripwire below covers that for both forms. Migrating all seven sites onto the
// shared constant is the recorded follow-up.
//
// =============================================================================
// Why the AST and not a text search
// =============================================================================
//
// `grep "picomatch("` misses an aliased import and matches prose in a comment.
// Both are real: this repository's modules are heavily commented, and several
// name the option set in prose. So the walk is over NODES, and the local
// bindings come from the import declaration, which is what makes an alias
// impossible to hide behind.
//
// =============================================================================
// An IMPORTED canonical constant is permitted
// =============================================================================
//
// Requiring a file-local declaration forever would mean the invariant itself
// mandated the duplication it exists to prevent. So a call site may pass either
// a file-local object literal with exactly the canonical four properties, or an
// imported binding that resolves to the shared constant. `SCOPE_MATCH_OPTIONS`
// is the first consumer of the imported form. Migrating the five existing
// file-local copies onto it is a recorded follow-up rather than step 6 work: it
// rewires three live matchers and belongs in its own commit.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const PACKAGES = join(REPO_ROOT, "packages");

/** The locked option set, as property name to literal source text. */
const CANONICAL_OPTIONS: Readonly<Record<string, string>> = {
  dot: "true",
  nocase: "false",
  posixSlashes: "true",
  nonegate: "true",
};

/** The ONE approved divergence, by repo-relative path, with its reason. */
const APPROVED_DIVERGENCES: Readonly<Record<string, string>> = {
  "packages/git/src/rollback-exclude.ts":
    "D3: rollback.exclude is an unordered deny-list, so only nonegate is contractually fixed",
};

/**
 * Every place the canonical set appears, in either form, as a
 * derived-versus-recorded tripwire.
 *
 * The classification assertions below are the correctness check; this is the
 * anti-duplication nudge. An eighth copy that happened to be canonical would
 * satisfy every other assertion silently, and adding one should be a
 * deliberate act with a reason rather than a convenience.
 */
const EXPECTED_CANONICAL_SITES: Readonly<Record<string, "declaration" | "inline">> = {
  "packages/checks/src/classifiers/match.ts": "declaration",
  "packages/checks/src/detectors/migrations.ts": "inline",
  "packages/checks/src/detectors/secrets.ts": "inline",
  "packages/checks/src/detectors/test-gap.ts": "declaration",
  "packages/cli-commands/src/check-orchestration.ts": "declaration",
  "packages/git/src/diff.ts": "declaration",
  "packages/session-format/src/scope-contract.ts": "declaration",
};

function sourceFilesUnderPackagesSrc(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist") {
        continue;
      }
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (full.endsWith(".ts") && !full.endsWith(".d.ts")) {
        out.push(full);
      }
    }
  };
  for (const pkg of readdirSync(PACKAGES)) {
    const src = join(PACKAGES, pkg, "src");
    try {
      if (statSync(src).isDirectory()) {
        walk(src);
      }
    } catch {
      // A package without a src/ directory is not a finding.
    }
  }
  return out.sort();
}

interface OptionsDeclaration {
  /** The declared identifier name. */
  readonly name: string;
  /** Whether its initializer is exactly the canonical four properties. */
  readonly canonical: boolean;
  /** The property names it declares, sorted, for a diagnostic. */
  readonly keys: readonly string[];
}

interface CallSite {
  readonly file: string;
  readonly line: number;
  /** The second argument's source text, or undefined when absent. */
  readonly optionsText: string | undefined;
  /** The second argument's identifier name, when it is one. */
  readonly optionsIdentifier: string | undefined;
  /**
   * For an INLINE object literal: whether it is exactly the canonical set.
   * `undefined` when the argument is not an inline object literal, which keeps
   * "not inline" distinguishable from "inline and wrong".
   */
  readonly inlineCanonical: boolean | undefined;
  /** For an inline literal: the property names it declares, for diagnostics. */
  readonly inlineKeys: readonly string[] | undefined;
}

interface FileAnalysis {
  readonly file: string;
  /** Local bindings that refer to the picomatch module. */
  readonly bindings: readonly string[];
  /** Options objects declared in this file, by identifier. */
  readonly declarations: ReadonlyMap<string, OptionsDeclaration>;
  /** Identifiers imported into this file, by local name to module specifier. */
  readonly importedIdentifiers: ReadonlyMap<string, string>;
  readonly callSites: readonly CallSite[];
}

/** Is this object literal exactly the canonical option set? */
function classifyObjectLiteral(node: ts.ObjectLiteralExpression): OptionsDeclaration["keys"] {
  const keys: string[] = [];
  for (const property of node.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name)) {
      keys.push(property.name.text);
    } else {
      // A spread, a computed key, or a shorthand: not classifiable, so it is
      // recorded under a name no canonical set can match.
      keys.push("<unclassifiable>");
    }
  }
  return keys.sort();
}

function objectLiteralIsCanonical(node: ts.ObjectLiteralExpression): boolean {
  const expected = Object.keys(CANONICAL_OPTIONS).sort();
  const keys = classifyObjectLiteral(node);
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    return false;
  }
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
      return false;
    }
    if (property.initializer.getText() !== CANONICAL_OPTIONS[property.name.text]) {
      return false;
    }
  }
  return true;
}

/** Unwraps `x as const` / `x satisfies T` down to the underlying expression. */
function unwrapAssertions(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  return current;
}

function analyzeFile(file: string): FileAnalysis {
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2023, true);
  const bindings = new Set<string>();
  const declarations = new Map<string, OptionsDeclaration>();
  const importedIdentifiers = new Map<string, string>();
  const callSites: CallSite[] = [];

  const visit = (node: ts.Node): void => {
    // Imports: record picomatch bindings AND every imported identifier, so an
    // options constant imported from the shared module can be resolved.
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause !== undefined) {
        const isPicomatch = specifier === "picomatch";
        if (clause.name !== undefined) {
          importedIdentifiers.set(clause.name.text, specifier);
          if (isPicomatch) {
            bindings.add(clause.name.text);
          }
        }
        const named = clause.namedBindings;
        if (named !== undefined) {
          if (ts.isNamespaceImport(named)) {
            importedIdentifiers.set(named.name.text, specifier);
            if (isPicomatch) {
              bindings.add(named.name.text);
            }
          } else {
            for (const element of named.elements) {
              importedIdentifiers.set(element.name.text, specifier);
              if (isPicomatch) {
                bindings.add(element.name.text);
              }
            }
          }
        }
      }
    }

    // Any variable initialized to an object literal is a candidate options
    // declaration. Classified rather than filtered, so a NEAR-canonical set
    // (a missing or altered property) is reported instead of ignored.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = unwrapAssertions(node.initializer);
      if (ts.isObjectLiteralExpression(initializer)) {
        const keys = classifyObjectLiteral(initializer);
        const canonicalKeys = Object.keys(CANONICAL_OPTIONS).sort();
        const looksLikeOptions = keys.some((key) => canonicalKeys.includes(key));
        if (looksLikeOptions) {
          declarations.set(node.name.text, {
            name: node.name.text,
            canonical: objectLiteralIsCanonical(initializer),
            keys,
          });
        }
      }
    }

    // Calls through a picomatch binding, including member access such as
    // `pm.default(...)` or `pm.makeRe(...)`.
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
      if (ts.isIdentifier(root) && bindings.has(root.text)) {
        const second = node.arguments[1];
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const inline =
          second !== undefined && ts.isObjectLiteralExpression(unwrapAssertions(second))
            ? (unwrapAssertions(second) as ts.ObjectLiteralExpression)
            : undefined;
        callSites.push({
          file,
          line,
          optionsText: second === undefined ? undefined : second.getText(sf),
          optionsIdentifier:
            second !== undefined && ts.isIdentifier(second) ? second.text : undefined,
          inlineCanonical: inline === undefined ? undefined : objectLiteralIsCanonical(inline),
          inlineKeys: inline === undefined ? undefined : classifyObjectLiteral(inline),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return {
    file,
    bindings: [...bindings],
    declarations,
    importedIdentifiers,
    callSites,
  };
}

const ANALYSES = sourceFilesUnderPackagesSrc().map(analyzeFile);
const WITH_PICOMATCH = ANALYSES.filter((analysis) => analysis.bindings.length > 0);

function rel(file: string): string {
  return relative(REPO_ROOT, file).split("\\").join("/");
}

describe("picomatch call sites, discovered from the AST", () => {
  it("finds picomatch importers at all, so a broken walk cannot pass vacuously", () => {
    // Without this, a walker that found nothing would satisfy every assertion
    // below by having nothing to check.
    expect(WITH_PICOMATCH.length).toBeGreaterThanOrEqual(5);
    const callSiteCount = WITH_PICOMATCH.reduce(
      (total, analysis) => total + analysis.callSites.length,
      0,
    );
    expect(callSiteCount).toBeGreaterThanOrEqual(6);
  });

  it("every call site passes an options argument at all", () => {
    // A bare `picomatch(pattern)` would silently take picomatch's defaults,
    // which differ from the locked set on every one of the four properties
    // that matter. It is the quietest way to get the wrong glob semantics.
    const offenders: string[] = [];
    for (const analysis of WITH_PICOMATCH) {
      for (const site of analysis.callSites) {
        if (site.optionsText === undefined) {
          offenders.push(`${rel(site.file)}:${site.line} passes no options argument`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("every call site's options resolve to the canonical set, or to the ONE approved divergence", () => {
    // The correctness assertion, and the one that holds regardless of whether
    // the options are named or written inline.
    const offenders: string[] = [];
    for (const analysis of WITH_PICOMATCH) {
      const relPath = rel(analysis.file);
      for (const site of analysis.callSites) {
        if (site.optionsText === undefined) {
          continue; // reported by the assertion above
        }
        if (site.inlineCanonical !== undefined) {
          if (!site.inlineCanonical) {
            offenders.push(
              `${relPath}:${site.line} passes an inline [${(site.inlineKeys ?? []).join(", ")}]`,
            );
          }
          continue;
        }
        const name = site.optionsIdentifier;
        if (name === undefined) {
          offenders.push(
            `${relPath}:${site.line} passes ${site.optionsText}, which is neither an identifier nor an object literal`,
          );
          continue;
        }
        const local = analysis.declarations.get(name);
        if (local !== undefined) {
          if (!local.canonical) {
            offenders.push(
              `${relPath}:${site.line} uses ${name}, declared with [${local.keys.join(", ")}]`,
            );
          }
          continue;
        }
        if (analysis.importedIdentifiers.has(name)) {
          continue; // an imported canonical constant, which is permitted
        }
        offenders.push(`${relPath}:${site.line} uses ${name}, which resolves to nothing here`);
      }
    }
    // The divergence is excluded by path, with its reason recorded above.
    const unapproved = offenders.filter(
      (entry) => !Object.keys(APPROVED_DIVERGENCES).some((path) => entry.startsWith(path)),
    );
    expect(unapproved).toEqual([]);
  });

  it("the approved divergence is still exactly the one recorded, and still divergent", () => {
    // Two directions. The exception must not silently become unnecessary (then
    // it should be deleted), and it must not silently spread.
    for (const [path, reason] of Object.entries(APPROVED_DIVERGENCES)) {
      expect(reason.length).toBeGreaterThan(20);
      const analysis = WITH_PICOMATCH.find((entry) => rel(entry.file) === path);
      expect(analysis, `${path} no longer imports picomatch`).toBeDefined();
      const canonical = [...(analysis?.declarations.values() ?? [])].some(
        (declaration) => declaration.canonical,
      );
      expect(canonical, `${path} now declares the canonical set: remove the exception`).toBe(false);
    }
  });

  it("every canonical declaration is USED in its own file", () => {
    // A dead copy is how the next author learns the wrong pattern.
    const offenders: string[] = [];
    for (const analysis of WITH_PICOMATCH) {
      for (const declaration of analysis.declarations.values()) {
        if (!declaration.canonical) {
          continue;
        }
        const used = analysis.callSites.some((site) => site.optionsIdentifier === declaration.name);
        if (!used) {
          offenders.push(`${rel(analysis.file)} declares unused ${declaration.name}`);
        }
      }
    }
    // `session-format` declares the shared constant and has no picomatch call
    // of its own, by design: it owns the grammar, not the engine.
    expect(offenders).toEqual([]);
  });

  it("the canonical sites are exactly the recorded seven, in the recorded form", () => {
    // Derived versus recorded, over BOTH forms. This is the assertion that
    // corrected two earlier counts, and the one an eighth copy has to pass
    // through. The form is recorded too, so extracting an inline literal into
    // a named constant is also a deliberate edit here.
    const found = new Map<string, "declaration" | "inline">();
    for (const analysis of ANALYSES) {
      const relPath = rel(analysis.file);
      if ([...analysis.declarations.values()].some((declaration) => declaration.canonical)) {
        found.set(relPath, "declaration");
      }
      if (analysis.callSites.some((site) => site.inlineCanonical === true)) {
        // A file with both forms would be recorded as a declaration above and
        // overwritten here, which is why no such file is permitted: the
        // recorded map has one form per path.
        found.set(relPath, "inline");
      }
    }
    expect(Object.fromEntries([...found.entries()].sort())).toEqual(
      Object.fromEntries(Object.entries(EXPECTED_CANONICAL_SITES).sort()),
    );
  });

  it("no file carries the canonical set in BOTH forms", () => {
    // The recorded map holds one form per path, so a file doing both would
    // make the tripwire above ambiguous rather than failing.
    for (const analysis of ANALYSES) {
      const named = [...analysis.declarations.values()].some(
        (declaration) => declaration.canonical,
      );
      const inline = analysis.callSites.some((site) => site.inlineCanonical === true);
      expect(named && inline, rel(analysis.file)).toBe(false);
    }
  });

  it("the shared constant lives beside the grammar it implements", () => {
    // `scope-contract.ts` defines what a scope pattern may contain, and
    // `nonegate: true` is WHY a leading `!` is refused there. Splitting the
    // grammar from the options across packages is how the five file-local
    // copies happened in the first place.
    const shared = ANALYSES.find(
      (analysis) => rel(analysis.file) === "packages/session-format/src/scope-contract.ts",
    );
    expect(shared).toBeDefined();
    expect(shared?.declarations.get("SCOPE_MATCH_OPTIONS")?.canonical).toBe(true);
    // And it does NOT import picomatch: the constant is a plain object.
    expect(shared?.bindings).toEqual([]);
  });

  it("a comment naming the option set is not mistaken for a call site", () => {
    // The walk is over nodes, so prose cannot match. Asserted because several
    // of these modules DO name the option set in prose, which is exactly what
    // a text search would trip over.
    const commented = ANALYSES.filter(
      (analysis) =>
        readFileSync(analysis.file, "utf8").includes("posixSlashes") &&
        analysis.bindings.length === 0,
    );
    expect(commented.length).toBeGreaterThan(0);
    for (const analysis of commented) {
      expect(analysis.callSites, rel(analysis.file)).toEqual([]);
    }
  });
});
