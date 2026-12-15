// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Recording a preflight decision, and failing to (M 0.9.0).
//
// Three properties no end-to-end run can show cheaply:
//
//   1. a RECORDING failure is reported as a failure, never as a recorded
//      refusal and never as a successful noop;
//   2. the apply's per-path conclusions come from the plan ALONE, which is why
//      they can differ from a dry run's and why the basis is persisted;
//   3. the ordering of those conclusions is the mapper's, not the caller's.
//
// Nothing is mocked. Both failure phases are reached by making the real thing
// fail: a selection the receipt schema refuses, and a path that cannot be
// written. A test-supplied writer would only prove that the test's writer
// failed.

import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SelectiveRestorePlan } from "@viberevert/git";
import { deriveChangeGroupId, type SelectiveRollbackReceipt } from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { preflightResultsFromPlan } from "../src/preflight-results.js";
import { _persistPreflightReceiptForTests } from "../src/rollback-locked-phase.js";
import { mapSelectiveDryRunReceipt } from "../src/selective-dry-run-mapper.js";
import { mapSelectivePreflightReceipt } from "../src/selective-preflight-mapper.js";

/** Not barrel-exported by `@viberevert/git`; taken from the plan it belongs to. */
type SelectiveRestoreClassification = SelectiveRestorePlan["classifications"][number];

const SESSION = "sess_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ROLLBACK = "rb_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CHECKPOINT = "cp_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DIGEST = "a".repeat(64);
const WHEN = "2026-01-01T00:00:00Z";
// Not `as const`: the selector families are mutable arrays in the schema, and a
// readonly literal is not assignable to them.
const SELECTORS = { kind: "selectors" as const, selectors: { only: ["src/**"] } };

const groupFor = (path: string): string => deriveChangeGroupId(SESSION, [path]);

const REGULAR = {
  worktree: { kind: "regular", content_ref: "b".repeat(64), executable: null },
  index: { kind: "absent" },
} as const;

/** A conflicted classification, with the reason the receipt will carry. */
function conflicted(path: string, detail?: string): SelectiveRestoreClassification {
  return {
    path,
    changeGroupId: groupFor(path),
    expectedBefore: REGULAR,
    expectedAfter: REGULAR,
    observed: REGULAR,
    outcome: {
      kind: "conflict",
      reason:
        detail === undefined ? { code: "MODIFIED_SINCE" } : { code: "UNSUPPORTED_STATE", detail },
    },
  } as SelectiveRestoreClassification;
}

function planOf(classifications: readonly SelectiveRestoreClassification[]): SelectiveRestorePlan {
  return {
    outcome: "conflicted",
    capabilities: { symlinkCheckout: true },
    // Sorted, as a real plan's is: the receipt's group-id set is canonical, so
    // classification order would be refused by the schema rather than silently
    // reordered.
    selectedChangeGroupIds: [...classifications.map((c) => c.changeGroupId)].sort(),
    classifications,
    topologyDependencyPaths: [],
    operations: [],
    conflicts: classifications.map((c) => ({
      changeGroupId: c.changeGroupId,
      path: c.path,
      reason:
        c.outcome.kind === "conflict" ? c.outcome.reason : { code: "MODIFIED_SINCE" as const },
    })),
  } as unknown as SelectiveRestorePlan;
}

const boundFor = (plan: SelectiveRestorePlan) =>
  ({
    plan,
    sessionId: SESSION,
    checkpointId: CHECKPOINT,
    contributionSha256: DIGEST,
    source: SELECTORS,
    // Unused by the persistence path; present so the shape matches.
    contribution: { entries: [] },
  }) as unknown as Parameters<typeof _persistPreflightReceiptForTests>[0]["bound"];

async function withRepo<T>(run: (repoRoot: string) => Promise<T>): Promise<T> {
  const tmp = await mkdtemp(join(tmpdir(), "viberevert-preflight-receipt-"));
  try {
    return await run(tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// =============================================================================
// 1. Recording failures
// =============================================================================

describe("a preflight decision whose RECORD cannot be written", () => {
  it("reports a MAPPING failure, and does not claim the refusal was recorded", async () => {
    await withRepo(async (repoRoot) => {
      // A real mapping failure: the receipt requires a non-empty resolved
      // selection, so a plan that selected nothing cannot be expressed. The
      // schema refuses it; nothing here pretends it did not.
      const plan = { ...planOf([conflicted("src/a.ts")]), selectedChangeGroupIds: [] };
      const outcome = await _persistPreflightReceiptForTests({
        repoRoot,
        rollbackId: ROLLBACK,
        bound: boundFor(plan as unknown as SelectiveRestorePlan),
        transaction: { outcome: "plan_conflicted", conflicts: [] },
        selectionSource: SELECTORS,
        writtenAt: WHEN,
      });

      expect(outcome.kind).toBe("preflight_record_failed");
      if (outcome.kind !== "preflight_record_failed") return;
      expect(outcome.phase).toBe("map_receipt");
      expect(outcome.cause).toBeDefined();
      // NOT recorded: no receipt arm, no path, nothing that could be mistaken
      // for a refusal that is safely on file.
      expect(outcome).not.toHaveProperty("receipt");
      expect(outcome).not.toHaveProperty("receiptPath");
      // And nothing was written anywhere.
      await expect(readdir(join(repoRoot, ".viberevert"))).rejects.toThrow();
    });
  });

  it("reports a WRITE failure, and does not claim the noop succeeded", async () => {
    await withRepo(async (repoRoot) => {
      // A real write failure: a FILE occupies the path the invocation directory
      // needs, so creating it fails. The mapping succeeds first, which is what
      // makes this the write phase rather than the mapping one.
      const rollbacks = join(repoRoot, ".viberevert", "sessions", SESSION, "rollbacks");
      await mkdir(rollbacks, { recursive: true });
      await writeFile(join(rollbacks, ROLLBACK), "not a directory\n");

      const outcome = await _persistPreflightReceiptForTests({
        repoRoot,
        rollbackId: ROLLBACK,
        bound: boundFor(planOf([conflicted("src/a.ts")])),
        transaction: { outcome: "plan_noop" },
        selectionSource: SELECTORS,
        writtenAt: WHEN,
      });

      expect(outcome.kind).toBe("preflight_record_failed");
      if (outcome.kind !== "preflight_record_failed") return;
      expect(outcome.phase).toBe("write_receipt");
      expect(outcome).not.toHaveProperty("receipt");
      // The blocking file is still just a file: no directory was forced over it.
      expect(await readdir(rollbacks)).toEqual([ROLLBACK]);
    });
  });

  it("records the decision when nothing obstructs it", async () => {
    // The positive control. Without it the two failures above could pass
    // against a function that can only ever fail.
    await withRepo(async (repoRoot) => {
      const outcome = await _persistPreflightReceiptForTests({
        repoRoot,
        rollbackId: ROLLBACK,
        bound: boundFor(planOf([conflicted("src/a.ts")])),
        transaction: { outcome: "plan_conflicted", conflicts: [] },
        selectionSource: SELECTORS,
        writtenAt: WHEN,
      });

      expect(outcome.kind).toBe("preflight_recorded");
      if (outcome.kind !== "preflight_recorded") return;
      expect(outcome.receipt.mode).toBe("apply");
      if (outcome.receipt.mode !== "apply") return;
      expect(outcome.receipt.outcome).toBe("refused_before_start");
      expect(outcome.receipt.assessment_basis).toBe("plan_only");
    });
  });
});

// =============================================================================
// 2. The two surfaces may differ, and the basis says why
// =============================================================================

describe("a conflicted path that ALSO has an evidence gap", () => {
  it("is recorded differently by each surface, explained by the persisted basis", () => {
    const path = "src/a.ts";
    const group = groupFor(path);
    const plan = planOf([conflicted(path, "would recreate a directory")]);

    // The APPLY's view: the plan alone. No oracle was opened, so the planner's
    // own verdict is all there is, and that is what `plan_only` declares.
    const applyMapping = mapSelectivePreflightReceipt({
      outcome: "refused_before_start",
      plan,
      rollbackId: ROLLBACK,
      sessionId: SESSION,
      checkpointId: CHECKPOINT,
      contributionSha256: DIGEST,
      selectionSource: SELECTORS,
      writtenAt: WHEN,
    });
    expect(applyMapping.outcome).toBe("mapped");
    if (applyMapping.outcome !== "mapped") return;

    // The DRY RUN's view of the SAME plan: its preview materialized an oracle,
    // and evidence outranks a plan's verdict, so this path is reported as
    // `missing_evidence` instead of the conflict.
    const dryRunMapping = mapSelectiveDryRunReceipt({
      preview: {
        outcome: "previewed",
        paths: [
          {
            path,
            changeGroupId: group,
            outcome: "missing_evidence",
            detail: "the session-start checkpoint cannot reconstruct this path",
          },
        ],
        cleanupWarnings: [],
      } as unknown as Parameters<typeof mapSelectiveDryRunReceipt>[0]["preview"],
      plan,
      sessionId: SESSION,
      checkpointId: CHECKPOINT,
      contributionSha256: DIGEST,
      selectionSource: SELECTORS,
      rollbackId: ROLLBACK,
      writtenAt: WHEN,
    });
    expect(dryRunMapping.outcome, JSON.stringify(dryRunMapping)).toBe("mapped");
    if (dryRunMapping.outcome !== "mapped") return;

    const applyResults = applyMapping.receipt.results;
    const dryRunResults = dryRunMapping.receipt.results;

    // They DISAGREE about this path, deliberately.
    expect(applyResults[0]?.outcome).toBe("unsupported_state");
    expect(dryRunResults[0]?.outcome).toBe("missing_evidence");
    expect(applyResults).not.toEqual(dryRunResults);

    // And the disagreement is explainable from the artifacts alone, without
    // knowing which command produced which: each says what it looked at.
    expect(basisOf(applyMapping.receipt)).toBe("plan_only");
    expect(basisOf(dryRunMapping.receipt)).toBe("plan_and_oracle");
  });
});

const basisOf = (receipt: SelectiveRollbackReceipt): string => receipt.assessment_basis;

// =============================================================================
// 3. Ordering is the mapper's rule, not the caller's
// =============================================================================

describe("multiple conflicts", () => {
  const unsorted: readonly SelectiveRestoreClassification[] = [
    conflicted("src/z.ts", "last by path"),
    conflicted("docs/a.md"),
    conflicted("src/a.ts", "first under src"),
  ];

  it("are ordered by the mapper, from unsorted input", () => {
    // Structured order, not rendered text: a renderer could sort on the way out
    // and leave the persisted array in whatever order the planner happened to
    // produce, which is the thing a consumer keys on.
    const results = preflightResultsFromPlan(planOf(unsorted));
    expect(results.map((r) => r.path)).toEqual(["docs/a.md", "src/a.ts", "src/z.ts"]);

    // Deterministic: the same input twice gives the same array.
    expect(preflightResultsFromPlan(planOf(unsorted))).toEqual(results);

    // Every conflict is carried, not just the first, and each keeps its own
    // reason rather than borrowing a neighbour's.
    expect(results).toHaveLength(3);
    expect(results.find((r) => r.path === "src/a.ts")?.reason).toBe("first under src");
    expect(results.find((r) => r.path === "docs/a.md")?.reason).toBeUndefined();
  });

  it("are ordered the SAME way by the apply receipt and the dry-run receipt", () => {
    // One ordering rule across both surfaces. If they diverged, two receipts for
    // one plan would be diffable only by sorting them first.
    const plan = planOf(unsorted);
    const applyMapping = mapSelectivePreflightReceipt({
      outcome: "refused_before_start",
      plan,
      rollbackId: ROLLBACK,
      sessionId: SESSION,
      checkpointId: CHECKPOINT,
      contributionSha256: DIGEST,
      selectionSource: SELECTORS,
      writtenAt: WHEN,
    });
    const dryRunMapping = mapSelectiveDryRunReceipt({
      preview: {
        outcome: "previewed",
        paths: unsorted.map((c) => ({
          path: c.path,
          changeGroupId: c.changeGroupId,
          outcome: "unsupported_state",
          detail: "why",
        })),
        cleanupWarnings: [],
      } as unknown as Parameters<typeof mapSelectiveDryRunReceipt>[0]["preview"],
      plan,
      sessionId: SESSION,
      checkpointId: CHECKPOINT,
      contributionSha256: DIGEST,
      selectionSource: SELECTORS,
      rollbackId: ROLLBACK,
      writtenAt: WHEN,
    });

    expect(applyMapping.outcome).toBe("mapped");
    expect(dryRunMapping.outcome, JSON.stringify(dryRunMapping)).toBe("mapped");
    if (applyMapping.outcome !== "mapped" || dryRunMapping.outcome !== "mapped") return;

    expect(applyMapping.receipt.results.map((r) => r.path)).toEqual(
      dryRunMapping.receipt.results.map((r) => r.path),
    );
  });
});
