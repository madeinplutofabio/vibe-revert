// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The directory-target limitation, directly (M 0.9.0).
//
// Named for the LIMITATION throughout, never for support. `supported: true`
// here means only that this one rule does not reject the target; it is not a
// verdict that the path can be restored, and a test titled "accepts a regular
// target" would teach the broader reading the module's header warns against.
//
// The planner and the gate have their own cases elsewhere. This file is the
// rule itself, over the whole `WorktreeState` vocabulary, because the rule is a
// total function of one state and an exhaustive table is the honest way to pin
// one.

import type { IndexState, PathState, WorktreeState } from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { directoryTargetCapability } from "../src/restore-target-capability.js";

const REF = "a".repeat(64);
const OID = "b".repeat(40);

const WORKTREE_STATES: readonly WorktreeState[] = [
  { kind: "absent" },
  { kind: "regular", content_ref: REF, executable: false },
  { kind: "regular", content_ref: REF, executable: null },
  { kind: "symlink", target_ref: REF },
  { kind: "directory" },
  { kind: "unsupported", fs_kind: "fifo" },
  { kind: "unsupported", fs_kind: "socket" },
];

const INDEX_STATES: readonly IndexState[] = [
  { kind: "absent" },
  { kind: "entry", mode: "100644", oid: OID },
  { kind: "entry", mode: "120000", oid: OID },
  { kind: "entry", mode: "160000", oid: OID },
  { kind: "unmerged", entries: [{ stage: 2, mode: "100644", oid: OID }] },
];

const state = (worktree: WorktreeState, index: IndexState): PathState => ({ worktree, index });

describe("the directory-target limitation", () => {
  it("rejects a directory target, whatever the index axis holds", () => {
    for (const index of INDEX_STATES) {
      const result = directoryTargetCapability(state({ kind: "directory" }, index));
      expect(result.supported, `index ${index.kind}`).toBe(false);
      if (result.supported) continue;
      expect(result.reason).toBe("target_directory");
      // The detail is shared with the gate, which wraps it, so it has to read
      // as a clause rather than as a sentence.
      expect(result.detail).toContain("would recreate a directory");
    }
  });

  it("does not reject any other worktree kind, on this rule alone", () => {
    // "Not rejected by THIS rule" is the whole claim. Unmerged index entries,
    // gitlinks, unsupported kinds and uncheckoutable symlinks are all still
    // rejected, by the other rules named in the module header.
    for (const worktree of WORKTREE_STATES) {
      if (worktree.kind === "directory") continue;
      for (const index of INDEX_STATES) {
        expect(
          directoryTargetCapability(state(worktree, index)).supported,
          `${worktree.kind} / ${index.kind} must be left to the other rules`,
        ).toBe(true);
      }
    }
  });

  it("covers the whole worktree vocabulary, so the table is not vacuous", () => {
    // A member added to `WorktreeState` without a row here would make the
    // sweep above quietly narrower than it claims.
    expect(new Set(WORKTREE_STATES.map((w) => w.kind))).toEqual(
      new Set(["absent", "regular", "symlink", "directory", "unsupported"]),
    );
  });
});
