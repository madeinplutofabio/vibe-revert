// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: the one compiled scope-pattern matcher.
//
// Two things are proven here that are easy to conflate. The matcher ENFORCES
// the public grammar, so it is not an escape hatch around the schema; and the
// Next.js route-group behavior that decided that grammar is pinned with real
// MATCHING assertions, not just acceptance ones. The grammar half lives in
// `@viberevert/session-format`'s scope-contract test; this is the package that
// owns picomatch, so the behavior half belongs here.

import { SCOPE_MATCH_OPTIONS } from "@viberevert/session-format";
import picomatch from "picomatch";
import { describe, expect, it } from "vitest";

import { compileScopePatterns, scopePatternCompileFailure } from "../src/scope-pattern-matcher.js";

/** Compiles and asserts success, returning the matcher. */
function matcherFor(patterns: readonly string[]): (path: string) => boolean {
  const compiled = compileScopePatterns(patterns);
  if (!compiled.ok) {
    throw new Error(`expected patterns to compile: ${JSON.stringify(compiled.invalid)}`);
  }
  return compiled.match;
}

describe("compileScopePatterns", () => {
  it("matches a simple envelope", () => {
    const match = matcherFor(["src/**", "db/migrations/**"]);
    expect(match("src/a.ts")).toBe(true);
    expect(match("src/deep/nested/a.ts")).toBe(true);
    expect(match("db/migrations/001.sql")).toBe(true);
    expect(match("docs/readme.md")).toBe(false);
  });

  it("matches dotfiles, because dot: true is part of the locked options", () => {
    expect(matcherFor(["**"])(".env")).toBe(true);
    expect(matcherFor([".env*"])(".env.local")).toBe(true);
  });

  it("is case sensitive, because nocase: false is part of the locked options", () => {
    const match = matcherFor(["src/**"]);
    expect(match("src/a.ts")).toBe(true);
    expect(match("SRC/a.ts")).toBe(false);
  });

  it("returns a matcher that matches nothing for an EMPTY list", () => {
    // Not a failure. An empty list is meaningful in `ScopePathRules.allowed`,
    // where it declares that no positive envelope was given, and this matches
    // the `() => false` convention @viberevert/checks already uses for an
    // empty exclude list.
    const compiled = compileScopePatterns([]);
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.match("anything")).toBe(false);
      expect(compiled.match("")).toBe(false);
    }
  });

  it("never throws, and reports EVERY invalid pattern with its index", () => {
    const compiled = compileScopePatterns(["src/**", "!bad", "app/(x)/**", "ok/**"]);
    expect(compiled.ok).toBe(false);
    if (!compiled.ok) {
      expect(compiled.invalid.map((entry) => entry.index)).toEqual([1, 2]);
      expect(compiled.invalid.map((entry) => entry.pattern)).toEqual(["!bad", "app/(x)/**"]);
      // Both reasons must be actionable, not a generic "invalid pattern".
      expect(compiled.invalid[0]?.reason).toContain("!");
      expect(compiled.invalid[1]?.reason).toContain("[(]");
    }
  });

  it("enforces the PUBLIC GRAMMAR, so it is not an escape hatch round the schema", () => {
    // The point of this test. picomatch would compile `!src/**` happily, as a
    // literal, because nonegate is set. If the matcher accepted it, a producer
    // could reach a compiled matcher with a pattern the schema refuses and the
    // grammar would hold only where validation happened to run first.
    expect(compileScopePatterns(["!src/**"]).ok).toBe(false);
    expect(compileScopePatterns(["src/"]).ok).toBe(false);
    expect(compileScopePatterns(["src\\a"]).ok).toBe(false);
    expect(compileScopePatterns(["/src/**"]).ok).toBe(false);
    expect(compileScopePatterns(["C:/src/**"]).ok).toBe(false);
    expect(compileScopePatterns(["src/../etc"]).ok).toBe(false);
    expect(compileScopePatterns(["src/{a,b}/**"]).ok).toBe(false);
    expect(compileScopePatterns(["src/@(a|b)/**"]).ok).toBe(false);
    expect(compileScopePatterns(["src/[abc"]).ok).toBe(false);
  });

  it("reports a compile failure separately from a grammar failure", () => {
    // Different questions: whether the product supports the pattern, and
    // whether the engine can build it. Nothing in the supported grammar is
    // known to fail compilation, which is the honest state of this assertion.
    expect(scopePatternCompileFailure("src/**")).toBeUndefined();
    expect(scopePatternCompileFailure("app/[(]x[)]/**")).toBeUndefined();
  });
});

describe("Next.js route groups, measured against picomatch", () => {
  // The measurement that reversed an earlier design decision. These are
  // permanent because the behavior is counterintuitive: the bare form looks
  // like it should work, and it fails in two different ways.

  const BARE = "app/(marketing)/page.tsx";
  const ESCAPED_GLOB = "app/[(]marketing[)]/**";
  const LITERAL_PATH = "app/(marketing)/page.tsx";
  const UNPARENTHESIZED = "app/marketing/page.tsx";

  it("the bare globbed form matches NOTHING, which is why it is refused", () => {
    // `(marketing)` compiles to a regex capture group, so the literal
    // parentheses in the path are never matched. Driven through picomatch
    // directly, since the public matcher refuses the pattern outright.
    const raw = picomatch("app/(marketing)/**", SCOPE_MATCH_OPTIONS);
    expect(raw(LITERAL_PATH)).toBe(false);
  });

  it("the bare exact form OVER-matches, which is the worse failure", () => {
    // It matches itself through picomatch's exact-string fast path AND matches
    // the unparenthesized path through the regex. In a scope contract the
    // second one is authorization widening: a path nobody declared reads as
    // within scope. Over-matching is why accepting a bare `(` was rejected
    // even though this one spelling appears to work.
    const raw = picomatch(BARE, SCOPE_MATCH_OPTIONS);
    expect(raw(LITERAL_PATH)).toBe(true);
    expect(raw(UNPARENTHESIZED)).toBe(true);
  });

  it("the escaped form is correct in BOTH directions", () => {
    const match = matcherFor([ESCAPED_GLOB]);
    expect(match(LITERAL_PATH)).toBe(true);
    expect(match(UNPARENTHESIZED)).toBe(false);
  });

  it("the escaped exact form is correct in both directions too", () => {
    const match = matcherFor(["app/[(]marketing[)]/page.tsx"]);
    expect(match(LITERAL_PATH)).toBe(true);
    expect(match(UNPARENTHESIZED)).toBe(false);
  });

  it("a wildcard route group works", () => {
    const match = matcherFor(["app/[(]*[)]/**"]);
    expect(match("app/(shop)/page.tsx")).toBe(true);
    expect(match("app/(marketing)/page.tsx")).toBe(true);
    expect(match("app/shop/page.tsx")).toBe(false);
  });

  it("the unparenthesized parent needs no escape and still covers the group", () => {
    expect(matcherFor(["app/**"])(LITERAL_PATH)).toBe(true);
  });

  it("refuses the bare forms through the public matcher", () => {
    expect(compileScopePatterns([BARE]).ok).toBe(false);
    expect(compileScopePatterns(["app/(marketing)/**"]).ok).toBe(false);
  });
});

describe("literal characters that need no escape, measured", () => {
  it("a bare pipe is literal", () => {
    // `a|b` compiles to `a\|b`, so it matches `a|b` and not `a`. Accepted by
    // the grammar for exactly that reason, and asserted so a later picomatch
    // upgrade that made it alternation would fail here rather than silently
    // widen a scope.
    const match = matcherFor(["src/a|b.ts"]);
    expect(match("src/a|b.ts")).toBe(true);
    expect(match("src/a.ts")).toBe(false);
    expect(match("src/b.ts")).toBe(false);
  });

  it("a lone closing bracket is literal", () => {
    expect(matcherFor(["src/x]y.ts"])("src/x]y.ts")).toBe(true);
  });

  it("character-class escapes match the literal character", () => {
    expect(matcherFor(["src/[(]x"])("src/(x")).toBe(true);
    expect(matcherFor(["src/[)]x"])("src/)x")).toBe(true);
    expect(matcherFor(["src/[{]x"])("src/{x")).toBe(true);
    expect(matcherFor(["src/[}]x"])("src/}x")).toBe(true);
  });
});
