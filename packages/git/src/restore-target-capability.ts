// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The directory-target limitation, in ONE place (M 0.9.0).
//
// Selective restore creates a directory in exactly one way: a
// `create_parent_directory` operation the planner synthesizes for a parent some
// leaf write needs. A `restore_candidate` whose TARGET worktree state is a
// directory asks for something else, namely "put a directory back at this
// path", and no materializer performs it.
//
// =============================================================================
// Why it is its own module
// =============================================================================
//
// Its two consumers must not import each other, and it renders differently in
// each:
//
//     the planner          a plan conflict, refusing the request
//     the transplant gate  an invariant violation, saying the plan cannot have
//                          come from the planner
//
// Those are different claims, so the RULE is shared and the reporting is not.
//
// Before this module the rule lived only in the gate. The planner therefore
// produced `eligible` plans the gate then refused, and the read-only preview
// reported `[RESTORED]` for a path the apply always rejected. One rule in one
// place is what makes that disagreement unrepresentable.
//
// It imports `PathState` and nothing else, deliberately. A leaf with no sibling
// imports cannot create a cycle between the planner and the schedule, where no
// runtime edge exists today: the schedule's existing import of the planner is
// `import type` only, which is erased at build time and says nothing about
// runtime. Adding a runtime edge where only a type edge exists is a structural
// change, and this module is how it is avoided rather than assumed safe.
//
// =============================================================================
// What `supported: true` means, and what it does NOT
// =============================================================================
//
// It means ONLY that the directory-target limitation does not reject this
// target. It is NOT a verdict that the restore is supported. Every other rule
// still applies in full and still rejects on its own terms:
//
//     unmerged index entries, gitlinks       stage A's `unsupportedStateDetail`
//     unsupported worktree kinds, both sides  the same
//     symlink creation without core.symlinks  stage A's capability check
//     transplantable index states             the gate's `requireTransplantable`
//
// A caller reading `supported: true` as "this path can be restored" is taking a
// narrow answer for a broad one. The type name says `DirectoryTarget` for that
// reason, and the tests are named for the limitation rather than for support.

import type { PathState } from "@viberevert/session-format";

/**
 * Whether the directory-target limitation rejects a candidate's target state.
 *
 * Structured rather than boolean so each consumer renders the same machine fact
 * its own way, and so `reason` is addressable instead of being recovered by
 * matching on prose. The discriminant admits later members without either
 * consumer changing shape.
 */
export type DirectoryTargetCapability =
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: "target_directory";
      /** Reads correctly both as a conflict detail and inside the gate's wrapper. */
      readonly detail: string;
    };

/**
 * Apply the directory-target limitation to one candidate TARGET state.
 *
 * Target-only by construction. A candidate whose OBSERVED state is a directory
 * is supported and is handled elsewhere: replacing a directory is what
 * `destroysDescendants` and the stage C1a descendant passes exist for. Taking a
 * whole `PathState` rather than a bare `WorktreeState` keeps the call sites
 * reading as "this target", and leaves room for an index-axis clause without
 * changing either signature.
 */
export function directoryTargetCapability(target: PathState): DirectoryTargetCapability {
  if (target.worktree.kind === "directory") {
    return {
      supported: false,
      reason: "target_directory",
      detail:
        "restoring this path would recreate a directory, and a directory is only ever created as the parent of a restored file",
    };
  }
  return { supported: true };
}
