// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The one compiled scope-pattern matcher.
//
// M 0.9.0 step 6.
//
// =============================================================================
// Why this exists at all
// =============================================================================
//
// The repository carried five separate file-local declarations of the same
// picomatch option set before this module, plus one deliberate divergence in
// `@viberevert/git`'s `rollback-exclude.ts`. Adding a sixth by hand is the
// defect shape this project keeps paying for, so the options now live in ONE
// place, `SCOPE_MATCH_OPTIONS` in `@viberevert/session-format`, beside the
// pattern grammar they implement. The AST invariant in
// `packages/cli/test/picomatch-discovery.test.ts` permits an IMPORTED
// canonical constant precisely so no future call site needs its own copy.
//
// =============================================================================
// Nothing here throws, and nothing here bypasses the grammar
// =============================================================================
//
// Two properties, and they are separate decisions:
//
//   1. A CHECKED RESULT, never an exception. A caller handed user
//      configuration cannot be expected to guard every call, and an
//      exception escaping into a restore or a check would be a worse outcome
//      than a refusal.
//   2. The PUBLIC GRAMMAR IS ENFORCED HERE TOO. Every pattern goes through
//      `scopePatternRejectionReason` before it reaches picomatch, so
//      `compileScopePatterns(["!src/**"])` fails even though picomatch would
//      happily compile it as a literal. Without that, this module would be an
//      escape hatch: a producer could reach the matcher with a pattern the
//      schema refuses, and the grammar would hold only on the paths that
//      happen to validate first.
//
// The two together are what make fail-closed structural rather than a
// convention. `project-policy-input.ts` additionally TRIAL-COMPILES during
// config validation, so a policy that satisfies Zod but that picomatch would
// reject becomes a `ConfigValidationError` from `loadConfig` rather than a
// surprise at evaluation time. The double compile is immaterial at the
// declared pattern ceiling.

import { SCOPE_MATCH_OPTIONS, scopePatternRejectionReason } from "@viberevert/session-format";
import picomatch from "picomatch";

/** One pattern that cannot be used, with the position and the reason. */
export interface InvalidScopePattern {
  /** The offending pattern, verbatim. */
  readonly pattern: string;
  /** Its index in the input list, so a caller can point at the right line. */
  readonly index: number;
  /** Why it was refused, specific enough to act on. */
  readonly reason: string;
}

/**
 * A compiled matcher, or the reasons it could not be built.
 *
 * A discriminated result rather than a nullable matcher: "no matcher" and "a
 * matcher that matches nothing" are different answers, and an empty pattern
 * list legitimately produces the second.
 */
export type CompiledScopePatterns =
  | { readonly ok: true; readonly match: (path: string) => boolean }
  | { readonly ok: false; readonly invalid: readonly InvalidScopePattern[] };

/**
 * Why picomatch cannot compile `pattern`, or `undefined` if it can.
 *
 * Separate from the grammar check because they answer different questions: the
 * grammar asks whether the pattern is one this product supports, and this asks
 * whether the engine can build it at all. Exported so config validation can
 * prove compilability without building a matcher it will not keep.
 */
export function scopePatternCompileFailure(pattern: string): string | undefined {
  try {
    picomatch(pattern, SCOPE_MATCH_OPTIONS);
    return undefined;
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return `cannot be compiled by the matcher: ${detail}`;
  }
}

/**
 * Compiles a pattern list into one matcher.
 *
 * An EMPTY list yields a matcher that matches nothing, not a failure. That is
 * the meaningful reading in the one position where emptiness is allowed,
 * `ScopePathRules.allowed`, where it declares that no positive envelope was
 * given, and it matches the `() => false` convention `@viberevert/checks`
 * already uses for an empty exclude list.
 *
 * Every invalid pattern is reported, not just the first, so an author fixes one
 * configuration file once instead of once per round trip.
 */
export function compileScopePatterns(patterns: readonly string[]): CompiledScopePatterns {
  const invalid: InvalidScopePattern[] = [];
  for (const [index, pattern] of patterns.entries()) {
    const reason = scopePatternRejectionReason(pattern) ?? scopePatternCompileFailure(pattern);
    if (reason !== undefined) {
      invalid.push({ pattern, index, reason });
    }
  }
  if (invalid.length > 0) {
    return { ok: false, invalid };
  }
  if (patterns.length === 0) {
    return { ok: true, match: () => false };
  }
  const match = picomatch([...patterns], SCOPE_MATCH_OPTIONS);
  return { ok: true, match: (path: string) => match(path) };
}
