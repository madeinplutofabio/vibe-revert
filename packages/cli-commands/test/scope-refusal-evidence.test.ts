// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The refusal evidence model, asserted at COMPILE time.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Why these are type assertions and not runtime ones
// =============================================================================
//
// Every guarantee here is about what a producer can WRITE, so a runtime test
// would assert the wrong layer: the defects these pin all compiled and ran
// fine, and were visible only in what the type system failed to reject.
//
// Three were real and measured, not hypothetical:
//
//   1. A two-argument generic indexing a type map accepts a UNION code, which
//      makes `RefusalEvidence[C]` a union of evidence shapes, so a literal
//      satisfying one arm is taken for another. `SingleCode` closes it.
//   2. `{ code: C } & Record<string, never>` is UNINHABITABLE, because the
//      index signature forbids every string property including `code`. The
//      cast inside `refuse()` hid it: a compiling implementation is not proof
//      that the union members it claims to build can exist. The positive
//      controls below are what prove it, and they use no cast.
//   3. `{ code, ...evidence }` lets evidence carrying a `code` replace the
//      discriminator. Structural typing admits a VARIABLE with extra
//      properties where an object literal would be refused, so the excess
//      property check is no defence.
//
// Guarantees 1 and 3 are about `refuse()`, which is module-private and cannot
// be called from here with a bad argument. They are asserted in
// `scope-expansion.ts` beside the function, the same way the registry ties are,
// because a compile-time guarantee is only enforceable inside the compilation
// that owns the symbol.
//
// =============================================================================
// Why the negatives annotate a TYPED CONST and not a `satisfies` expression
// =============================================================================
//
// `@ts-expect-error` binds to a LINE. A `satisfies` on an object literal puts
// the error on the closing `} satisfies ...` line, so when the formatter
// reflows the literal across several lines the annotation detaches and
// `pnpm typecheck` reports TS2578 for an unused directive. That happened here
// on the first attempt. A type ANNOTATION reports on the declaration instead,
// which the formatter never moves away from the comment above it.
//
// `pnpm typecheck` enforces the directives either way: an annotation on a line
// that compiles is itself an error, so these cannot rot into no-ops. The
// repository uses the same mechanism in `engine.test.ts` and
// `expansion-store.test.ts`.

import { describe, expect, it } from "vitest";
import type { ScopeOperationRefusal } from "../src/operations/scope-expansion.js";

// =============================================================================
// POSITIVE controls: the union members must be CONSTRUCTIBLE, without a cast
// =============================================================================

/** An evidence-free code. Fails to compile if its arm is an impossible type. */
const evidenceFree = {
  code: "no_authority",
} satisfies ScopeOperationRefusal;

/** An evidence-bearing code, with exactly the evidence its message reads. */
const evidenceBearing = {
  code: "group_already_waived",
  change_group_id: "cg_abc",
  sequence: 4,
} satisfies ScopeOperationRefusal;

/** A code whose evidence includes a producer-supplied discriminator. */
const discriminated = {
  code: "report_unreadable",
  detail: "the object is corrupt",
  source: "preserved",
} satisfies ScopeOperationRefusal;

// =============================================================================
// NEGATIVE controls: what the model must refuse
// =============================================================================

/** Evidence belonging to another code. */
// @ts-expect-error group_already_waived requires change_group_id and sequence
const wrongEvidence: ScopeOperationRefusal = { code: "group_already_waived", detail: "x" };

/** Required evidence omitted. */
// @ts-expect-error already_decided requires both detail and sequence
const missingEvidence: ScopeOperationRefusal = { code: "already_decided", detail: "ALLOW" };

/** Evidence an evidence-free code does not carry. */
// @ts-expect-error no_authority interpolates nothing
const surplusEvidence: ScopeOperationRefusal = { code: "no_authority", detail: "x" };

/** A code outside the registry. */
// @ts-expect-error there is no such refusal
const unknownCode: ScopeOperationRefusal = { code: "not_a_refusal" };

describe("the refusal evidence model", () => {
  it("constructs every shape the producers rely on", () => {
    // The declarations above are the test. These keep the bindings used, so the
    // file cannot be mistaken for dead code, and prove the positives are real
    // objects rather than types that merely satisfy a constraint.
    expect(evidenceFree.code).toBe("no_authority");
    expect(evidenceBearing.sequence).toBe(4);
    expect(discriminated.source).toBe("preserved");
    expect([wrongEvidence, missingEvidence, surplusEvidence, unknownCode]).toHaveLength(4);
  });
});
