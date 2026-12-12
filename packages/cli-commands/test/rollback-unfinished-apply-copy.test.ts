// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// What a selective rollback SAYS when it stopped without finishing.
//
// =============================================================================
// Why this file exists
// =============================================================================
//
// `describeUnfinishedApply` had no coverage at all. `selective-apply-result.test.ts`
// exercises `classifySelectiveApply`, the classifier that decides WHICH outcome
// was reached; nothing checked what the user is then told.
//
// The cost of that gap was concrete. The `after_recovery_checkpoint` arm folded
// FOUR distinct causes into one sentence naming none of them, so a real refusal
// could not be diagnosed from the CLI's own output: a session whose deletion
// emptied its directory refused with "Nothing was mutated. Retry is safe", and
// narrowing that to a cause required reading the source and instrumenting.
//
// =============================================================================
// Two orthogonal facts
// =============================================================================
//
// `mutation_state` answers whether retry can DAMAGE anything. `retry_guidance`
// answers whether retry can WORK. The old copy had one axis and said "Retry is
// safe" for deterministic causes, which is true about damage and misleading
// about outcome: retrying a handle mismatch reproduces it exactly.
//
// So every arm is asserted on both axes, and a prohibited-wording assertion
// stops a deterministic arm from ever claiming retry is safe again.

import { describe, expect, it } from "vitest";

import {
  _EVIDENCE_LIST_CAP_FOR_TESTS as CAP,
  _describeUnfinishedApplyForTests as describeUnfinishedApply,
} from "../src/commands/rollback.js";

/**
 * The outcome union, reached as raw data.
 *
 * These fixtures construct mid-transaction states no public builder produces,
 * which is precisely why the copy went untested: typing each one would mean
 * re-declaring ten internal unions in a test. `describe_` funnels every
 * fixture through one cast so the escape hatch exists in exactly one place.
 */
// biome-ignore lint/suspicious/noExplicitAny: see the note above.
type Outcome = any;

const CHECKPOINT_ID = "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CREATED_RECOVERY = {
  status: "created",
  checkpointId: CHECKPOINT_ID,
  checkpointDir: "/tmp/e",
} as const;

const EMPTY_STATE_DIFFERENCE = {
  addedPaths: [],
  removedPaths: [],
  changedPaths: [],
} as const;

function describe_(outcome: Outcome): string {
  return describeUnfinishedApply(outcome as never);
}

/** Every arm that reports an unchanged tree must say so, and only once. */
function expectUnchanged(text: string): void {
  expect(text).toContain("Nothing was changed.");
  expect(text, "an unchanged tree must not ask the reader to recover").not.toContain(
    "Treat the working tree as untrusted",
  );
}

// =============================================================================
// The four after-recovery causes, each distinguishable
// =============================================================================

describe("after the emergency checkpoint, source: transaction", () => {
  const base = {
    kind: "not_attempted",
    stage: "after_recovery_checkpoint",
    source: "transaction",
    recovery: CREATED_RECOVERY,
  } as const;

  it("a thrown handle validation names the phase and the cause, and is addressable", () => {
    const text = describe_({
      ...base,
      transaction: {
        outcome: "failed",
        phase: "validate_recovery_handle",
        cause: new Error("EACCES: permission denied, open '/repo/.git/index'"),
      },
    });
    expect(text).toContain("validating the emergency checkpoint handle failed");
    expect(text).toContain("EACCES: permission denied");
    // A permission error is DETERMINISTIC, and still addressable. That pairing
    // is exactly why the two axes are separate: "address it, then retry" is
    // neither "retry is safe" nor "retry will repeat forever".
    expect(text).toContain("Address the reported failure, then retry.");
    expectUnchanged(text);
  });

  it("a recovery-handle mismatch names the differing paths and will repeat", () => {
    const text = describe_({
      ...base,
      transaction: {
        outcome: "recovery_handle_mismatch",
        mismatch: {
          differences: [
            {
              kind: "protected_states",
              difference: {
                addedPaths: ["src/new.ts"],
                removedPaths: [],
                changedPaths: ["src/changed.ts"],
              },
            },
          ],
          cleanupWarnings: [],
        },
      },
    });
    expect(text).toContain("not a usable recovery handle");
    expect(text).toContain("appeared: src/new.ts");
    expect(text).toContain("changed: src/changed.ts");
    expect(text).toContain("repeat this refusal");
    expectUnchanged(text);
  });

  it("a head mismatch on the handle reports BOTH shas", () => {
    const text = describe_({
      ...base,
      transaction: {
        outcome: "recovery_handle_mismatch",
        mismatch: {
          differences: [
            {
              kind: "head_mismatch",
              expectedHeadSha: "a".repeat(40),
              observedHeadSha: "b".repeat(40),
            },
          ],
          cleanupWarnings: [],
        },
      },
    });
    expect(text).toContain(`HEAD was ${"a".repeat(40)} and is now ${"b".repeat(40)}`);
  });

  it("missing evidence names the path and the gap, and will repeat", () => {
    const text = describe_({
      ...base,
      transaction: {
        outcome: "missing_evidence",
        evidence: {
          outcome: "missing_evidence",
          path: "src/schema/0001.sql",
          detail:
            "the contribution asserts worktree regular(aaaa), but the checkpoint reconstructs absent",
        },
        cleanupWarnings: [],
      },
    });
    expect(text).toContain("cannot rebuild a selected path's recorded state");
    expect(text).toContain("src/schema/0001.sql");
    expect(text).toContain("the contribution asserts worktree regular(aaaa)");
    expect(text).toContain("repeat this refusal");
    expectUnchanged(text);
  });

  it("a final-fence difference names the domain change and the topology watch", () => {
    // The shape the empty-directory investigation needs to be able to read:
    // a watched parent whose membership moved.
    const text = describe_({
      ...base,
      transaction: {
        outcome: "precondition_changed",
        source: "final_fence",
        fence: {
          outcome: "precondition_changed",
          differences: [
            {
              kind: "protected_domain",
              difference: {
                ...EMPTY_STATE_DIFFERENCE,
                topologyWatchDifferences: [
                  {
                    path: "src/schema",
                    reason: "membership_changed",
                    addedMembers: [],
                    removedMembers: ["src/schema/0001.sql"],
                    changedMembers: [],
                  },
                ],
              },
            },
          ],
        },
        cleanupWarnings: [],
      },
    });
    expect(text).toContain(
      "the repository changed between this rollback's plan and its final check",
    );
    expect(text).toContain("src/schema (membership_changed)");
    expect(text).toContain("lost: src/schema/0001.sql");
    expect(text).toContain("repeat this refusal");
    expectUnchanged(text);
  });

  it("a marker-bearing oracle failure names ITS phase, not the handle phase", () => {
    // `AfterRecoveryNoMarkerTransaction` has TWO arms with `outcome: "failed"`.
    // Keying the copy on the outcome word would give this one the
    // handle-validation sentence, which is the same collapse this change
    // exists to remove, one level down.
    const text = describe_({
      ...base,
      transaction: {
        outcome: "failed",
        phase: "oracle_evidence",
        marker: { status: "not_published" },
        cause: new Error("the oracle worktree vanished"),
        cleanupWarnings: [],
      },
    });
    expect(text).toContain("it failed at the oracle_evidence stage");
    expect(text).not.toContain("validating the emergency checkpoint handle");
    expect(text).toContain("the oracle worktree vanished");
    expectUnchanged(text);
  });

  it("every cause produces DISTINGUISHABLE copy", () => {
    // The regression that matters most. Four causes used to print one sentence.
    const texts = [
      describe_({
        ...base,
        transaction: {
          outcome: "failed",
          phase: "validate_recovery_handle",
          cause: new Error("x"),
        },
      }),
      describe_({
        ...base,
        transaction: {
          outcome: "recovery_handle_mismatch",
          mismatch: { differences: [], cleanupWarnings: [] },
        },
      }),
      describe_({
        ...base,
        transaction: {
          outcome: "missing_evidence",
          evidence: { outcome: "missing_evidence", path: "p", detail: "d" },
          cleanupWarnings: [],
        },
      }),
      describe_({
        ...base,
        transaction: {
          outcome: "precondition_changed",
          source: "final_fence",
          fence: { outcome: "precondition_changed", differences: [] },
          cleanupWarnings: [],
        },
      }),
    ];
    expect(new Set(texts).size).toBe(4);
  });
});

// =============================================================================
// The inspection source: a different kind of evidence
// =============================================================================

describe("after the emergency checkpoint, source: inspection", () => {
  it("reports the transaction cause AND that inspection settled the classification", () => {
    const text = describe_({
      kind: "not_attempted",
      stage: "after_recovery_checkpoint",
      source: "inspection",
      recovery: CREATED_RECOVERY,
      transaction: {
        outcome: "failed",
        phase: "gate",
        marker: { status: "possibly_published" },
        cause: new Error("ETIMEDOUT while publishing"),
      },
      inspection: {
        outcome: "not_published",
        rollbackDir: ".viberevert/sessions/s/rollbacks/rb_1",
      },
    });
    // Both halves. The transaction says what went wrong; the inspection says
    // how we know nothing was authorized. Printing only one would leave the
    // reader unable to tell a proof from a guess.
    expect(text).toContain("it failed at the gate stage");
    expect(text).toContain("ETIMEDOUT while publishing");
    expect(text).toContain("was INSPECTED");
    expect(text).toContain(".viberevert/sessions/s/rollbacks/rb_1");
    expect(text).toContain("establishes that no mutation was authorized");
    expectUnchanged(text);
  });
});

// =============================================================================
// Before the emergency checkpoint
// =============================================================================

describe("before the emergency checkpoint", () => {
  it("a throw is addressable and names its cause", () => {
    const text = describe_({
      kind: "not_attempted",
      stage: "before_recovery_checkpoint",
      transaction: {
        outcome: "failed",
        phase: "capture_expected_state",
        cause: new Error("ENOENT: missing checkpoint manifest"),
      },
      recovery: { status: "not_created" },
    });
    expect(text).toContain("capture_expected_state stage");
    expect(text).toContain("ENOENT: missing checkpoint manifest");
    expect(text).toContain("Address the reported failure, then retry.");
    expectUnchanged(text);
  });

  it("a stabilization difference is rendered per invariant and will repeat", () => {
    const text = describe_({
      kind: "not_attempted",
      stage: "before_recovery_checkpoint",
      transaction: {
        outcome: "precondition_changed",
        source: "stabilization",
        differences: [
          { invariant: "selected_prestate", path: "src/a.ts", detail: "observed state moved" },
          { invariant: "derived_conflict", path: "src/b.ts", reason: { code: "MODIFIED_SINCE" } },
          {
            invariant: "derived_conflict",
            path: "src/c.ts",
            reason: { code: "UNSUPPORTED_STATE", detail: "fifo" },
          },
          {
            invariant: "executable_projection",
            addedPaths: ["src/d.sh"],
            removedPaths: [],
            changedPaths: [],
          },
        ],
      },
      recovery: { status: "not_created" },
    });
    expect(text).toContain("src/a.ts: observed state moved");
    expect(text).toContain("src/b.ts: MODIFIED_SINCE");
    expect(text).toContain("src/c.ts: UNSUPPORTED_STATE: fifo");
    expect(text).toContain("executable bits moved");
    expect(text).toContain("appeared: src/d.sh");
    expect(text).toContain("repeat this refusal");
    expectUnchanged(text);
  });
});

// =============================================================================
// The recovery checkpoint itself
// =============================================================================

describe("the emergency checkpoint could not be created", () => {
  it("names the stage and the cause", () => {
    const text = describe_({
      kind: "recovery_checkpoint_unavailable",
      transaction: {
        outcome: "failed",
        phase: "create_recovery_checkpoint",
        cause: new Error("ENOSPC: no space left on device"),
      },
      recovery: { status: "failed", stage: "rename" },
    });
    expect(text).toContain("at the rename stage");
    expect(text).toContain("ENOSPC: no space left on device");
    expect(text).toContain("Address the reported failure, then retry.");
    expectUnchanged(text);
  });
});

// =============================================================================
// Determinism, bounding and terminal safety
// =============================================================================

describe("evidence is deterministic, bounded and terminal-safe", () => {
  function fenceWithPaths(paths: readonly string[]): string {
    return describe_({
      kind: "not_attempted",
      stage: "after_recovery_checkpoint",
      source: "transaction",
      recovery: CREATED_RECOVERY,
      transaction: {
        outcome: "precondition_changed",
        source: "final_fence",
        fence: {
          outcome: "precondition_changed",
          differences: [
            {
              kind: "protected_domain",
              difference: {
                addedPaths: paths,
                removedPaths: [],
                changedPaths: [],
                topologyWatchDifferences: [],
              },
            },
          ],
        },
        cleanupWarnings: [],
      },
    });
  }

  it("sorts paths, so one repository state yields one refusal text", () => {
    const shuffled = fenceWithPaths(["src/c.ts", "src/a.ts", "src/b.ts"]);
    const sorted = fenceWithPaths(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(shuffled).toBe(sorted);
    expect(shuffled).toContain("appeared: src/a.ts, src/b.ts, src/c.ts");
  });

  it("caps a long list and says how many were withheld", () => {
    const many = Array.from({ length: CAP + 7 }, (_, i) => `src/f${String(i).padStart(3, "0")}.ts`);
    const text = fenceWithPaths(many);
    expect(text).toContain("and 7 more");
    expect(text).toContain("src/f000.ts");
    // The eleventh is withheld, which is the boundary the cap defines.
    expect(text).not.toContain(`src/f${String(CAP).padStart(3, "0")}.ts`);
  });

  it("escapes control and bidi characters in a path, and keeps paths distinct", () => {
    const hostile = fenceWithPaths(["src/a\u001b[31mb.ts"]);
    expect(hostile).toContain("src/a\\u001b[31mb.ts");
    expect(hostile, "an ESC byte must never reach the terminal raw").not.toContain("\u001b");

    const bidi = fenceWithPaths(["src/evil‮gnp.js"]);
    expect(bidi).toContain("src/evil\\u202egnp.js");

    // DELETING control characters would make two different paths render
    // identically, which is the failure mode escaping exists to prevent.
    expect(fenceWithPaths(["src/a\nb.ts"])).not.toBe(fenceWithPaths(["src/ab.ts"]));
  });

  it("escapes a hostile thrown message too", () => {
    const text = describe_({
      kind: "recovery_checkpoint_unavailable",
      transaction: {
        outcome: "failed",
        phase: "create_recovery_checkpoint",
        cause: new Error("boom\u001b[2Jcleared"),
      },
      recovery: { status: "indeterminate" },
    });
    expect(text).toContain("boom\\u001b[2Jcleared");
    expect(text).not.toContain("\u001b");
  });
});

// =============================================================================
// Prohibited wording
// =============================================================================

describe("prohibited wording", () => {
  const deterministic = [
    {
      name: "handle mismatch",
      transaction: {
        outcome: "recovery_handle_mismatch",
        mismatch: { differences: [], cleanupWarnings: [] },
      },
    },
    {
      name: "missing evidence",
      transaction: {
        outcome: "missing_evidence",
        evidence: { outcome: "missing_evidence", path: "p", detail: "d" },
        cleanupWarnings: [],
      },
    },
    {
      name: "fence difference",
      transaction: {
        outcome: "precondition_changed",
        source: "final_fence",
        fence: { outcome: "precondition_changed", differences: [] },
        cleanupWarnings: [],
      },
    },
  ];

  it("no deterministic cause claims retry is safe", () => {
    // The exact misdirection that cost a diagnosis: retry IS harmless and will
    // NOT work, and the old copy said only the first half.
    for (const { name, transaction } of deterministic) {
      const text = describe_({
        kind: "not_attempted",
        stage: "after_recovery_checkpoint",
        source: "transaction",
        recovery: CREATED_RECOVERY,
        transaction,
      });
      expect(text.toLowerCase(), `${name} must not promise a useful retry`).not.toContain(
        "retry is safe",
      );
      expect(text).toContain("repeat this refusal");
    }
  });
});

// =============================================================================
// The three arms whose copy is deliberately unchanged
// =============================================================================

describe("arms with no evidence loss keep their copy", () => {
  it("publication_indeterminate still surfaces its inspection detail", () => {
    const text = describe_({
      kind: "publication_indeterminate",
      transaction: {
        outcome: "failed",
        phase: "gate",
        marker: { status: "possibly_published" },
        cause: new Error("x"),
      },
      recovery: CREATED_RECOVERY,
      inspection: {
        outcome: "indeterminate",
        rollbackDir: "d",
        detail: "an attempt marker is present and is not this attempt's",
      },
    });
    expect(text).toContain("may have started mutating");
    expect(text).toContain("an attempt marker is present and is not this attempt's");
    expect(text).toContain("Treat the working tree as untrusted");
    expect(text).toContain(CHECKPOINT_ID);
  });

  it("finalization_failed still surfaces its phase, reason and cause", () => {
    const mapFailure = describe_({
      kind: "finalization_failed",
      recovery: CREATED_RECOVERY,
      failure: { phase: "map_receipt", cause: new Error("receipt invariant violated") },
    });
    expect(mapFailure).toContain("receipt could not be assembled");
    expect(mapFailure).toContain("receipt invariant violated");

    const writeFailure = describe_({
      kind: "finalization_failed",
      recovery: CREATED_RECOVERY,
      failure: {
        phase: "write_receipt",
        reason: "conflicting",
        cause: new Error("a different receipt is present"),
        intendedReceipt: {},
      },
    });
    expect(writeFailure).toContain("could not be published (conflicting)");
    expect(writeFailure).toContain("a different receipt is present");
  });

  it("internal_mapping_failure still names its detail and the handle", () => {
    const text = describe_({
      kind: "internal_mapping_failure",
      detail: "an outcome the bookkeeping cannot express",
      recovery: CREATED_RECOVERY,
    });
    expect(text).toContain("an outcome the bookkeeping cannot express");
    expect(text).toContain(CHECKPOINT_ID);
  });
});
