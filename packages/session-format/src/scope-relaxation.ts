// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Whether a proposed contract is a PERMITTED RELAXATION of the one in force.
//
// M 0.9.0 step 10b. This is obligation 3 of the five `expansion-chain.ts`
// recorded for step 10, and it is the reason a request cannot smuggle an
// unrelated rewrite through the expansion flow.
//
// =============================================================================
// Syntactic only, and the limit is stated rather than hidden
// =============================================================================
//
// Glob containment is decidable in principle for the restricted pattern grammar
// and is deliberately not implemented (step 7). So this module proves exactly
// two things, both by exact comparison:
//
//   - every pattern the base allowed is still allowed, so the positive envelope
//     only ever grows;
//   - every numeric budget is unchanged, raised, or lifted entirely.
//
// It NEVER claims a newly added pattern is semantically non-redundant. Adding
// `src/a/**` beside an existing `src/**` is accepted as a relaxation, which is
// the only sound position without containment and is harmless: an added pattern
// cannot narrow anything.
//
// =============================================================================
// The three negative declarations are NOT relaxable, and that is the point
// =============================================================================
//
// `paths.denied`, `paths.protected` and `limits.deletion_denied` must be
// IDENTICAL. Not supersets, not subsets.
//
// A negative declaration is the operator's statement about what must not
// happen. Removing one would be a change to the contract's prohibitions, which
// is re-declaring the contract, and that is configuration rather than a
// session-scoped expansion. Adding one is a TIGHTENING, which an "expansion"
// record has no business carrying.
//
// The consequence is worth naming because it is a capability boundary rather
// than an oversight: a `scope.path_denied`, `scope.path_protected` or
// `scope.deletion_denied_path` violation can be neither expanded nor waived.
// Protected means protected, and no session-scoped record can unprotect it.
//
// The second consequence: budget violations identify no guilty change group, so
// they are relaxable only by raising the budget, which only an active session
// can do. A post-session budget violation has no route at all.

import { effectiveScopeDigest } from "./authority-digest.js";
import type { ScopeLimits, SessionScopeContract } from "./scope-contract.js";

/**
 * Every way a proposed contract can fail to be a permitted relaxation.
 *
 * A closed enum, like the chain's reasons and the fold's, because a refusal a
 * user has to act on is a machine value first and a sentence second.
 */
export const RELAXATION_REFUSAL_REASONS = [
  /** A pattern the base allowed is missing from the proposal. */
  "ALLOWED_PATTERN_REMOVED",
  /** `paths.denied` or `paths.protected` is not identical. */
  "NEGATIVE_RULES_CHANGED",
  /** `limits.deletion_denied` is not identical. */
  "DELETION_DENIED_CHANGED",
  /** A numeric budget was lowered. */
  "LIMIT_TIGHTENED",
  /** A numeric budget the base did not declare was introduced. */
  "LIMIT_INTRODUCED",
  /** The proposal is the base. An expansion must expand something. */
  "NO_OP",
] as const;
export type RelaxationRefusalReason = (typeof RELAXATION_REFUSAL_REASONS)[number];

export type RelaxationVerdict =
  | { readonly kind: "permitted" }
  | {
      readonly kind: "refused";
      readonly reason: RelaxationRefusalReason;
      /** The constraint field at fault, as `<group>.<field>`. Absent for `NO_OP`. */
      readonly field?: string;
    };

/** The three numeric budgets, named once so both halves below agree. */
const NUMERIC_LIMITS = ["max_files", "max_change_groups", "max_deletions"] as const;
type NumericLimit = (typeof NUMERIC_LIMITS)[number];

function numericLimit(limits: ScopeLimits | undefined, key: NumericLimit): number | undefined {
  return limits?.[key];
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Whether `proposed` is a permitted relaxation of `base`.
 *
 * Both arrays are schema-guaranteed sorted and deduped, so element-wise
 * comparison is set comparison and containment is a linear scan.
 */
export function permittedRelaxation(
  base: SessionScopeContract,
  proposed: SessionScopeContract,
): RelaxationVerdict {
  // NO_OP first. Every other refusal describes a direction of change, and
  // "unchanged" has no direction. Compared by digest rather than field by
  // field, so the answer cannot disagree with the identity the fold uses.
  if (effectiveScopeDigest(base) === effectiveScopeDigest(proposed)) {
    return { kind: "refused", reason: "NO_OP" };
  }

  const allowed = new Set(proposed.paths.allowed);
  if (base.paths.allowed.some((pattern) => !allowed.has(pattern))) {
    return { kind: "refused", reason: "ALLOWED_PATTERN_REMOVED", field: "paths.allowed" };
  }

  if (!sameStrings(base.paths.denied, proposed.paths.denied)) {
    return { kind: "refused", reason: "NEGATIVE_RULES_CHANGED", field: "paths.denied" };
  }
  if (!sameStrings(base.paths.protected, proposed.paths.protected)) {
    return { kind: "refused", reason: "NEGATIVE_RULES_CHANGED", field: "paths.protected" };
  }

  const baseDeletionDenied = base.limits?.deletion_denied ?? [];
  const proposedDeletionDenied = proposed.limits?.deletion_denied ?? [];
  if (!sameStrings(baseDeletionDenied, proposedDeletionDenied)) {
    return {
      kind: "refused",
      reason: "DELETION_DENIED_CHANGED",
      field: "limits.deletion_denied",
    };
  }

  for (const key of NUMERIC_LIMITS) {
    const before = numericLimit(base.limits, key);
    const after = numericLimit(proposed.limits, key);
    if (before === undefined) {
      // Absent means unbounded. Declaring one now would be a tightening wearing
      // an expansion's clothes.
      if (after !== undefined) {
        return { kind: "refused", reason: "LIMIT_INTRODUCED", field: `limits.${key}` };
      }
      continue;
    }
    // `after === undefined` LIFTS the budget, which is the maximal relaxation of
    // a quantity and is explicit and provable, so it is permitted.
    if (after !== undefined && after < before) {
      return { kind: "refused", reason: "LIMIT_TIGHTENED", field: `limits.${key}` };
    }
  }

  return { kind: "permitted" };
}
