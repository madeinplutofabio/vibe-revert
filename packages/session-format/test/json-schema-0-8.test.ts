// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.8.0 step 0 -- the derived JSON Schema exports for the new persisted
// artifacts.
//
// A separate file rather than an addition to schemas.test.ts, following the
// receipt-file.test.ts and report-file.test.ts precedent: an artifact family
// keeps its assertions next to its own concerns.
//
// The point of these tests is NOT to restate that conversion succeeded. It is to
// pin the BOUNDARY the json-schema.ts header claims: representable zod
// constraints survive into JSON Schema, custom .refine() semantics do not. Both
// halves are asserted, because a consumer who validates only against the derived
// schema needs to know precisely which guarantees they did and did not get.

import { describe, expect, it } from "vitest";

import {
  RollbackAttemptJsonSchema,
  SelectiveRollbackReceiptJsonSchema,
  SessionContributionFileJsonSchema,
  SessionStateJsonSchema,
} from "../src/index.js";

const DRAFT = "https://json-schema.org/draft/2020-12/schema";

/**
 * A JSON Schema node, typed loosely enough to navigate and strictly enough to
 * catch a misspelled keyword.
 *
 * The declared members are the JSON Schema KEYWORDS this file reads, so they can
 * be dot-accessed and a typo like `minItem` fails to compile. The index
 * signature admits probing an arbitrary keyword by name, which the negative
 * tests need in order to rule out encodings they do not expect.
 */
interface SchemaNode {
  readonly $schema?: string;
  readonly $ref?: string;
  readonly type?: string;
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly pattern?: string;
  readonly properties?: Record<string, SchemaNode>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly oneOf?: readonly SchemaNode[];
  readonly items?: SchemaNode;
  readonly minItems?: number;
  readonly minProperties?: number;
  readonly [keyword: string]: unknown;
}

const node = (value: unknown): SchemaNode => value as SchemaNode;
const props = (schema: unknown): Record<string, SchemaNode> => node(schema).properties ?? {};
const required = (schema: unknown): readonly string[] => node(schema).required ?? [];

/**
 * One named JSON property of a schema node.
 *
 * A function rather than a bracket expression at each call site, for a reason
 * beyond taste: `props()` returns a pure index-signature type, so TypeScript's
 * `noPropertyAccessFromIndexSignature` forbids `props(x).selection`, while
 * Biome's `useLiteralKeys` objects to `props(x)["selection"]`. Passing the name
 * as an argument satisfies both, and says plainly that these are data keys
 * rather than fields.
 *
 * Returns `undefined` on a miss rather than an empty node, so a navigation
 * mistake surfaces instead of quietly passing an existence check.
 */
const prop = (schema: unknown, name: string): SchemaNode | undefined => props(schema)[name];

/**
 * The `selectors` node inside the attempt marker's selection.
 *
 * M 0.9.0 step 3 moved it one level deeper: `selection.source` is now a
 * discriminated union, emitted as `oneOf` with a `selectors` branch and a
 * discriminant-only `scope_violation` branch. The branch is located by its
 * `kind` const rather than by index, so reordering the union cannot silently
 * point these assertions at the wrong arm.
 */
const SOURCE_BRANCHES =
  node(prop(prop(RollbackAttemptJsonSchema, "selection"), "source")).oneOf ?? [];
const SELECTORS_BRANCH = (() => {
  const found = SOURCE_BRANCHES.find((b) => prop(b, "kind")?.const === "selectors");
  if (found === undefined) throw new Error('no selection-source branch with kind "selectors"');
  return found;
})();
const SELECTORS = node(prop(SELECTORS_BRANCH, "selectors"));

/** The receipt roots as a union; find a branch by its `mode` const. */
/**
 * Every leaf branch of the receipt union, flattened.
 *
 * The root is a union on `mode`, and its apply member is ITSELF a union on
 * `outcome`, because an apply whose transaction never began carries neither a
 * recovery checkpoint nor any verification record. So a leaf is one nesting
 * level deeper than it used to be, and a helper that only looked at the root
 * would silently stop finding the apply arms.
 */
function leafBranches(): readonly SchemaNode[] {
  const out: SchemaNode[] = [];
  for (const branch of node(SelectiveRollbackReceiptJsonSchema).oneOf ?? []) {
    if (branch.oneOf === undefined) {
      out.push(branch);
      continue;
    }
    out.push(...branch.oneOf);
  }
  return out;
}

/** The sole leaf whose `mode` and `outcome` consts match. */
function branchFor(mode: string, outcome?: string): SchemaNode {
  const matches = leafBranches().filter((b) => {
    if (prop(b, "mode")?.const !== mode) return false;
    if (outcome === undefined) return true;
    const declared = prop(b, "outcome");
    return declared?.const === outcome || declared?.enum?.includes(outcome) === true;
  });
  const found = matches[0];
  if (found === undefined || matches.length !== 1) {
    throw new Error(
      `expected exactly one leaf with mode ${JSON.stringify(mode)} and outcome ${JSON.stringify(outcome)}, found ${matches.length}`,
    );
  }
  return found;
}

// =============================================================================
// Root shape
// =============================================================================

describe("root shape", () => {
  it.each([
    ["SessionContributionFileJsonSchema", SessionContributionFileJsonSchema],
    ["RollbackAttemptJsonSchema", RollbackAttemptJsonSchema],
  ])("%s roots as a closed object", (_name, schema) => {
    expect(node(schema).$schema).toBe(DRAFT);
    expect(node(schema).type).toBe("object");
    expect(node(schema).properties).toBeTypeOf("object");
    expect(node(schema).additionalProperties).toBe(false);
  });

  it("SelectiveRollbackReceiptJsonSchema roots as a union, NOT an object", () => {
    // Documented in the json-schema.ts header: the first export here whose root
    // is a `oneOf`. Tooling that assumes `type === "object"` across the module
    // breaks on this one, which is why it cannot join the it.each block in
    // schemas.test.ts.
    const root = node(SelectiveRollbackReceiptJsonSchema);
    expect(root.$schema).toBe(DRAFT);
    expect(root.type).toBeUndefined();
    expect(Array.isArray(root.oneOf)).toBe(true);
    expect(root.oneOf?.length).toBe(2);
  });

  it("every receipt LEAF is a closed object discriminated by a mode const", () => {
    // Four leaves now, not two: one dry run plus three apply arms. Strictness
    // on each is what REJECTS a recovery checkpoint on a refusal and a missing
    // verification record on an executed apply, rather than tolerating either.
    const leaves = leafBranches();
    expect(leaves).toHaveLength(4);
    for (const branch of leaves) {
      expect(branch.type).toBe("object");
      expect(branch.additionalProperties).toBe(false);
      const mode = prop(branch, "mode")?.const;
      expect(mode === "dry_run" || mode === "apply").toBe(true);
    }
  });

  it("the apply member is itself a union over outcome", () => {
    const applyMember = (node(SelectiveRollbackReceiptJsonSchema).oneOf ?? []).find(
      (b) => b.oneOf !== undefined,
    );
    expect(applyMember, "the apply member must be a nested union").toBeDefined();
    expect(applyMember?.oneOf).toHaveLength(3);
    for (const arm of applyMember?.oneOf ?? []) {
      expect(prop(arm, "mode")?.const).toBe("apply");
    }
  });

  it("each receipt leaf carries its full required set", () => {
    // The exact sets, not their cardinality: a count would stay green if one
    // required field vanished and a wrong one took its place.
    const DRY_RUN = [
      "assessment_basis",
      "checkpoint_id",
      "contribution_sha256",
      "eligibility",
      "mode",
      "out_of_scope_notice",
      "resolved_change_group_ids",
      "results",
      "rollback_id",
      "schema_version",
      "selection_source",
      "session_id",
      "written_at",
    ];
    // Every executed-apply member is required: an absent post-command record
    // would be ambiguous between "never run" and "could not be observed".
    const EXECUTED = [
      "assessment_basis",
      "checkpoint_id",
      "contribution_sha256",
      "first_verification",
      "mode",
      "out_of_scope_notice",
      "outcome",
      "post_command_integrity",
      "pre_rollback_checkpoint_id",
      "project_verification",
      "resolved_change_group_ids",
      "results",
      "rollback_id",
      "schema_version",
      "selection_source",
      "session_id",
      "written_at",
    ];
    // A preflight arm requires the identity and the decision, and NOTHING about
    // a transaction. That it lacks these is the point, not an omission.
    const PREFLIGHT = [
      "assessment_basis",
      "checkpoint_id",
      "contribution_sha256",
      "mode",
      "out_of_scope_notice",
      "outcome",
      "resolved_change_group_ids",
      "results",
      "rollback_id",
      "schema_version",
      "selection_source",
      "session_id",
      "written_at",
    ];

    expect([...required(branchFor("dry_run"))].sort()).toEqual([...DRY_RUN].sort());
    expect([...required(branchFor("apply", "succeeded"))].sort()).toEqual([...EXECUTED].sort());
    expect([...required(branchFor("apply", "refused_before_start"))].sort()).toEqual(
      [...PREFLIGHT].sort(),
    );
    expect([...required(branchFor("apply", "noop"))].sort()).toEqual([...PREFLIGHT].sort());

    // And the fields a preflight arm must NOT be able to carry at all.
    for (const outcome of ["refused_before_start", "noop"]) {
      const arm = branchFor("apply", outcome);
      for (const forbidden of [
        "pre_rollback_checkpoint_id",
        "first_verification",
        "project_verification",
        "post_command_integrity",
      ]) {
        expect(prop(arm, forbidden), `${outcome} must not declare ${forbidden}`).toBeUndefined();
      }
    }
  });
});

// =============================================================================
// What SURVIVES conversion
// =============================================================================

describe("representable constraints survive", () => {
  it.each(["only", "except", "finding"])("%s keeps minItems: 1", (family) => {
    // `.min(1)` is representable, so the non-empty-family rule DOES reach a
    // JSON Schema consumer. This is the half of the boundary that holds.
    const array = node(prop(SELECTORS, family));
    expect(array.minItems).toBe(1);
    expect(array.type).toBe("array");
  });

  it("keeps the finding-id pattern", () => {
    expect(node(prop(SELECTORS, "finding")).items?.pattern).toBe("^fnd_[0-9a-f]{64}$");
  });

  it("keeps the change-group pattern and minItems on the resolved selection", () => {
    const selection = prop(RollbackAttemptJsonSchema, "selection");
    const resolved = node(prop(selection, "resolved_change_group_ids"));
    expect(resolved.minItems).toBe(1);
    expect(resolved.items?.pattern).toBe("^cg_[0-9a-f]{64}$");
  });

  it("keeps the risk threshold as a scalar enum, not an array", () => {
    const risk = node(prop(SELECTORS, "risk"));
    expect(risk.type).toBe("string");
    expect(risk.enum).toEqual(["low", "medium", "high", "critical"]);
  });

  it("keeps closure at every nesting level", () => {
    expect(node(prop(RollbackAttemptJsonSchema, "selection")).additionalProperties).toBe(false);
    expect(SELECTORS.additionalProperties).toBe(false);
  });

  it("marks the contribution's optional field optional and the rest required", () => {
    const req = required(SessionContributionFileJsonSchema);
    expect(req).not.toContain("detected_frameworks_at_end");
    expect([...req].sort()).toEqual(
      [
        "after_head_sha",
        "before_head_sha",
        "captured_at",
        "checkpoint_id",
        "ended_at",
        "entries",
        "schema_version",
        "session_id",
      ].sort(),
    );
  });

  it("marks every attempt-marker field required", () => {
    // The marker has no optional fields: a partially populated marker would be
    // exactly the ambiguity it exists to remove.
    expect([...required(RollbackAttemptJsonSchema)].sort()).toEqual(
      Object.keys(props(RollbackAttemptJsonSchema)).sort(),
    );
  });
});

// =============================================================================
// What does NOT survive conversion
// =============================================================================
//
// These are the assertions that make the json-schema.ts header verifiable rather
// than merely stated. Each one describes a guarantee a JSON-Schema-only consumer
// does not receive.

describe("Zod-only refinements do not survive", () => {
  it("loses the at-least-one-selector rule entirely", () => {
    // Every selector family is optional in the emitted object. Zod rejects `{}`,
    // but the derived schema loses the rule requiring at least one selector
    // family. The marker still carries its non-empty resolved_change_group_ids;
    // what is lost is the selector-side constraint that explains how that
    // resolution was requested.
    //
    // Checking only for an absent `required` would not establish that: the same
    // rule could survive as `minProperties: 1`, or as a conditional keyword, and
    // this test would stay green while nothing was actually lost. So every
    // encoding that could express it is checked.
    expect(SELECTORS.required).toBeUndefined();
    expect(SELECTORS.minProperties).toBeUndefined();

    for (const keyword of ["allOf", "anyOf", "oneOf", "not", "if", "then", "else"]) {
      expect(SELECTORS[keyword]).toBeUndefined();
    }
  });

  it("loses the ULID prefix shapes on all three identifier fields", () => {
    // `rollback_id`, `session_id`, and `pre_rollback_checkpoint_id` are
    // `nonBlankString` in the object body; their rb_/sess_/cp_ shapes are
    // file-level .refine() calls. The derived schema sees plain strings.
    for (const field of ["rollback_id", "session_id", "pre_rollback_checkpoint_id"]) {
      const p = node(prop(RollbackAttemptJsonSchema, field));
      expect(p.type).toBe("string");
      expect(p.pattern).toBeUndefined();
    }
  });

  it("expresses no conditional coupling on either receipt branch", () => {
    // The fourteen file-level refines -- result/group correspondence, dry-run
    // eligibility, the post-command-integrity iff, both pipeline-order rules,
    // the succeeded-conjunction -- would each need a conditional keyword to be
    // expressible. None is emitted, so a structurally valid receipt can still be
    // internally contradictory.
    const conditionals = [
      "if",
      "then",
      "else",
      "allOf",
      "anyOf",
      "not",
      "dependentSchemas",
      "dependentRequired",
    ];
    // Every LEAF, so the three apply arms are covered too. `oneOf` is excluded
    // from the list on purpose: it is how the union itself is expressed, and the
    // apply member legitimately carries one.
    for (const branch of leafBranches()) {
      const label = `${String(prop(branch, "mode")?.const)}/${String(prop(branch, "outcome")?.const ?? "executed")}`;
      for (const keyword of conditionals) {
        expect(branch[keyword], `${label} leaf must not emit "${keyword}"`).toBeUndefined();
      }
    }
  });
});

// =============================================================================
// Nested components reach tooling without standalone exports
// =============================================================================

describe("nested components are reachable through their parents", () => {
  it("inlines the evaluation snapshot inside SessionStateJsonSchema", () => {
    // This is what justifies EvaluationSnapshot having no export of its own: it
    // is embedded in session.json, and tooling reaches it here. If a future zod
    // change emitted a $ref instead, this test fails and the decision gets
    // revisited rather than silently degrading.
    const snapshot = prop(SessionStateJsonSchema, "evaluation_snapshot");
    expect(snapshot).toBeTypeOf("object");
    expect(node(snapshot).$ref).toBeUndefined();
    expect(Object.keys(props(snapshot)).sort()).toEqual(
      [
        "checks",
        "frameworks",
        "risk_block_on",
        "risk_warn_on",
        "rollback_exclude",
        "verify_commands",
      ].sort(),
    );
  });

  it("exposes the contribution binding fields on SessionStateJsonSchema", () => {
    expect(props(SessionStateJsonSchema)).toHaveProperty("contribution_path");
    expect(props(SessionStateJsonSchema)).toHaveProperty("contribution_sha256");
  });
});
