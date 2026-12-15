// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The receipt for an apply decided BEFORE its transaction began (M 0.9.0).
//
// Two invocations end here: one refused by planning conflicts, and one with
// nothing to restore. Both are invocations, so both leave a receipt, which is
// what the rollback contract has always claimed and what a conflicted apply
// used to break by leaving nothing at all.
//
// Separate from `selective-receipt-mapper.ts` because that one maps a
// transaction that RAN: it requires a created recovery checkpoint, a
// finalization source, and a verification posture, none of which exists here.
// Reusing it would mean inventing all three.
//
// Separate from `selective-dry-run-mapper.ts` because this is not a dry run.
// The mode is `apply`, the user asked for a mutation and did not get one, and
// the exit code differs. What the two DO share is the per-path conversion, in
// `preflight-results.ts`, so neither can describe a plan the other way.
//
// NEVER THROWS, for the same reason the sibling mappers do not: a refusal must
// still be reportable when its own record cannot be built.

import type { SelectiveRestorePlan } from "@viberevert/git";
import {
  ROLLBACK_OUT_OF_SCOPE_NOTICE,
  type RollbackSelectionSource,
  SELECTIVE_ROLLBACK_RECEIPT_SCHEMA_VERSION,
  SelectiveRollbackReceiptSchema,
} from "@viberevert/session-format";

import { preflightResultsFromPlan } from "./preflight-results.js";
import type { ReceiptMapping } from "./selective-receipt-mapper.js";

export interface MapSelectivePreflightReceiptArgs {
  /** Which preflight decision this records. */
  readonly outcome: "refused_before_start" | "noop";
  readonly plan: SelectiveRestorePlan;
  readonly rollbackId: string;
  readonly sessionId: string;
  readonly checkpointId: string;
  readonly contributionSha256: string;
  readonly selectionSource: RollbackSelectionSource;
  readonly writtenAt: string;
}

function mapInternal(args: MapSelectivePreflightReceiptArgs): ReceiptMapping {
  const candidate = {
    schema_version: SELECTIVE_ROLLBACK_RECEIPT_SCHEMA_VERSION,
    mode: "apply",
    rollback_id: args.rollbackId,
    session_id: args.sessionId,
    checkpoint_id: args.checkpointId,
    contribution_sha256: args.contributionSha256,
    selection_source: args.selectionSource,
    resolved_change_group_ids: [...args.plan.selectedChangeGroupIds],
    results: [...preflightResultsFromPlan(args.plan)],
    outcome: args.outcome,
    // Stated, not inferred: no session-start oracle was opened, so these
    // conclusions rest on planning alone. A dry run over the same plan records
    // `plan_and_oracle` and may legitimately differ, which this field is what
    // makes explainable.
    assessment_basis: "plan_only",
    written_at: args.writtenAt,
    out_of_scope_notice: ROLLBACK_OUT_OF_SCOPE_NOTICE,
  };

  const parsed = SelectiveRollbackReceiptSchema.safeParse(candidate);
  return parsed.success
    ? { outcome: "mapped", receipt: parsed.data }
    : { outcome: "failed", cause: parsed.error };
}

/** Map a preflight decision into its apply receipt. Never throws. */
export function mapSelectivePreflightReceipt(
  args: MapSelectivePreflightReceiptArgs,
): ReceiptMapping {
  try {
    return mapInternal(args);
  } catch (cause) {
    return { outcome: "failed", cause };
  }
}
