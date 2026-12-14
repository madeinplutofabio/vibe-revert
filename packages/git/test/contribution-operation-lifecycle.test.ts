// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The lifecycle rule: which `operation` a before/after PathState pair yields.
//
// =============================================================================
// Why this file exists
// =============================================================================
//
// `classifyOperation` decided `added` and `deleted` through a single predicate
// that ORed worktree presence with index presence. An agent that deletes a file
// with `rm`, `fs.unlink` or `git apply` removes it from the WORKTREE only,
// leaving the index holding the HEAD blob, so the union reported the path as
// still present, the `deleted` branch was never reached, and control fell
// through to `modified`.
//
// That was not cosmetic. `scope.deletion_denied_path` and
// `scope.deletion_limit_exceeded` both key on `operation === "deleted"`, so a
// declared deletion prohibition could not fire against the commonest way an
// agent deletes a file. Staged deletions were classified correctly, which is
// exactly why it survived: the rarer path was the right one.
//
// =============================================================================
// Why a TABLE and not only end-to-end sessions
// =============================================================================
//
// The rule is a total function of two `PathState` values, so an exhaustive
// table is the honest way to state it. End-to-end cases prove a different and
// also necessary thing, that real git produces the states this table reasons
// about, and they live in `contribution-deletion-live.test.ts`.
//
// The two PROPERTIES at the bottom are the ones that generalize. A table only
// covers the rows someone thought of; a property covers the rows nobody did.

import type { IndexState, PathState, WorktreeState } from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import {
  _classifyOperationForTests as classifyOperation,
  _deriveFacetsForTests as deriveFacets,
} from "../src/contribution.js";
import { pathStateEqual } from "../src/path-state.js";

// =============================================================================
// State builders
// =============================================================================

const ABSENT_W: WorktreeState = { kind: "absent" };
const ABSENT_I: IndexState = { kind: "absent" };

function regular(contentRef: string): WorktreeState {
  return { kind: "regular", content_ref: contentRef.repeat(64).slice(0, 64), executable: null };
}
function symlink(targetRef: string): WorktreeState {
  return { kind: "symlink", target_ref: targetRef.repeat(64).slice(0, 64) };
}
function entry(
  oid: string,
  mode: "100644" | "100755" | "120000" | "160000" = "100644",
): IndexState {
  return { kind: "entry", mode, oid: oid.repeat(40).slice(0, 40) };
}
function state(worktree: WorktreeState, index: IndexState): PathState {
  return { worktree, index };
}

// =============================================================================
// The table
// =============================================================================

interface Row {
  readonly name: string;
  readonly before: PathState;
  readonly after: PathState;
  readonly expected: "added" | "modified" | "deleted" | "type_changed";
  /** Why this row is what it is, when the answer is not self-evident. */
  readonly because?: string;
}

const ROWS: readonly Row[] = [
  // ---- the defect, and its mirror ------------------------------------------
  {
    name: "worktree-only deletion: file gone from disk, index still carries HEAD",
    before: state(regular("a"), entry("1")),
    after: state(ABSENT_W, entry("1")),
    expected: "deleted",
    because:
      "THE DEFECT. `rm`, `fs.unlink` and `git apply` all produce exactly this, and the union predicate called it `modified`.",
  },
  {
    name: "worktree-only addition: file created where the index already had one",
    before: state(ABSENT_W, entry("1")),
    after: state(regular("a"), entry("1")),
    expected: "added",
    because:
      "The mirror of the defect. Recreating a file that was deleted before the session reaches this, and the union predicate called it `modified` too.",
  },

  // ---- deletions that were already correct, kept correct --------------------
  {
    name: "fully staged deletion: gone from disk and from the index",
    before: state(regular("a"), entry("1")),
    after: state(ABSENT_W, ABSENT_I),
    expected: "deleted",
  },
  {
    name: "staging a deletion that predated the session: absent on disk both sides",
    before: state(ABSENT_W, entry("1")),
    after: state(ABSENT_W, ABSENT_I),
    expected: "deleted",
    because:
      "The index is the ONLY axis that can testify here, which is the one case it is consulted for lifecycle. A standalone 'both absent implies unchanged index presence' rule would have made this unwritable.",
  },

  // ---- the case that guards against over-fixing ----------------------------
  {
    name: "git rm --cached: index entry removed, file still on disk",
    before: state(regular("a"), entry("1")),
    after: state(regular("a"), ABSENT_I),
    expected: "modified",
    because:
      "Nothing was deleted. The file is still there. Narrowing lifecycle to the worktree must NOT turn an index change into a deletion.",
  },
  {
    name: "staging an untracked file: index entry appears, file unchanged on disk",
    before: state(regular("a"), ABSENT_I),
    after: state(regular("a"), entry("1")),
    expected: "modified",
  },

  // ---- ordinary cases ------------------------------------------------------
  {
    name: "plain content modification",
    before: state(regular("a"), entry("1")),
    after: state(regular("b"), entry("2")),
    expected: "modified",
  },
  {
    name: "brand new untracked file",
    before: state(ABSENT_W, ABSENT_I),
    after: state(regular("a"), ABSENT_I),
    expected: "added",
  },
  {
    name: "worktree type change: regular becomes a symlink",
    before: state(regular("a"), entry("1")),
    after: state(symlink("b"), entry("1")),
    expected: "type_changed",
  },
  {
    name: "index type change: regular mode becomes symlink mode",
    before: state(regular("a"), entry("1", "100644")),
    after: state(regular("a"), entry("1", "120000")),
    expected: "type_changed",
    because:
      "The index axis is what makes this observable on Windows, where both worktree `executable` values are null.",
  },
];

describe("the lifecycle table", () => {
  for (const row of ROWS) {
    it(`${row.name} -> ${row.expected}`, () => {
      expect(classifyOperation(row.before, row.after, false), row.because).toBe(row.expected);
    });
  }

  it("an accepted rename short-circuits every other rule", () => {
    // Including a pair that would otherwise classify as a deletion, which is
    // what a rename's source side looks like in isolation.
    expect(
      classifyOperation(state(regular("a"), entry("1")), state(ABSENT_W, ABSENT_I), true),
    ).toBe("renamed");
  });
});

// =============================================================================
// The two properties
// =============================================================================

/** Every distinct worktree state the table uses, plus a directory. */
const WORKTREE_STATES: readonly WorktreeState[] = [
  ABSENT_W,
  regular("a"),
  regular("b"),
  symlink("c"),
  { kind: "directory" },
];
const INDEX_STATES: readonly IndexState[] = [
  ABSENT_I,
  entry("1"),
  entry("2"),
  entry("1", "120000"),
];

function everyPair(): readonly { before: PathState; after: PathState }[] {
  const pairs: { before: PathState; after: PathState }[] = [];
  for (const bw of WORKTREE_STATES) {
    for (const bi of INDEX_STATES) {
      for (const aw of WORKTREE_STATES) {
        for (const ai of INDEX_STATES) {
          pairs.push({ before: state(bw, bi), after: state(aw, ai) });
        }
      }
    }
  }
  return pairs;
}

describe("properties over the whole state space", () => {
  it("covers a non-trivial space", () => {
    // Guards the two properties below from passing vacuously.
    expect(everyPair().length).toBe(
      WORKTREE_STATES.length * INDEX_STATES.length * WORKTREE_STATES.length * INDEX_STATES.length,
    );
    expect(everyPair().length).toBeGreaterThan(300);
  });

  it("a worktree presence transition NEVER produces 'modified'", () => {
    // The generalization of the defect. The table covers the two rows someone
    // thought of; this covers every row in the space, including ones no
    // producer reaches today but a future observer might.
    for (const { before, after } of everyPair()) {
      const beforePresent = before.worktree.kind !== "absent";
      const afterPresent = after.worktree.kind !== "absent";
      if (beforePresent === afterPresent) continue;
      const operation = classifyOperation(before, after, false);
      expect(
        operation,
        `a worktree transition ${before.worktree.kind} -> ${after.worktree.kind} must be a lifecycle event, not 'modified'`,
      ).toBe(afterPresent ? "added" : "deleted");
    }
  });

  it("reversing a non-rename lifecycle transition SWAPS 'added' and 'deleted'", () => {
    // Asymmetry here would mean the rule reads one direction differently from
    // the other, which is how a classifier ends up with a fallback on one side
    // only. That is precisely the shape of the original defect.
    for (const { before, after } of everyPair()) {
      const forward = classifyOperation(before, after, false);
      if (forward !== "added" && forward !== "deleted") continue;
      const reverse = classifyOperation(after, before, false);
      expect(reverse, `reversing a ${forward} must yield the opposite lifecycle event`).toBe(
        forward === "added" ? "deleted" : "added",
      );
    }
  });

  it("every produced 'modified' carries a derived facet", () => {
    // The producer-side proof of the attribution invariant. The schema can only
    // refuse a facetless `modified`; it cannot show the producer never writes
    // one. This can, over the whole space.
    //
    // Elision is part of the claim: `deriveDraftEntries` drops an ordinary
    // entry whose states are equal, so a pair that reaches persistence has
    // something to attribute, and the two cells where it would not are closed
    // by the classifier rather than by this assertion. A differing
    // `unsupported` fs_kind is a type-class change and classifies
    // `type_changed`; an executable bit null on one side only cannot be
    // observed, since the gate is `process.platform` alone.
    let reached = 0;
    for (const { before, after } of everyPair()) {
      if (classifyOperation(before, after, false) !== "modified") continue;
      if (pathStateEqual(before, after)) continue; // the producer elides these
      reached += 1;
      expect(
        deriveFacets(before, after),
        `modified ${JSON.stringify(before)} -> ${JSON.stringify(after)} attributes nothing`,
      ).not.toEqual([]);
    }
    // Not vacuous: the space genuinely contains persisted modifications.
    expect(reached).toBeGreaterThan(0);
  });

  it("reaches both lifecycle verdicts, so the swap property is not vacuous", () => {
    const verdicts = new Set(
      everyPair().map(({ before, after }) => classifyOperation(before, after, false)),
    );
    expect(verdicts.has("added")).toBe(true);
    expect(verdicts.has("deleted")).toBe(true);
    expect(verdicts.has("modified")).toBe(true);
  });
});
