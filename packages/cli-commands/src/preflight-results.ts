// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Preflight per-path results, derived from a plan alone (M 0.9.0).
//
// ONE conversion, so the dry run and a preflight apply cannot describe the same
// plan with two different mappings. The dry run then ENRICHES these with oracle
// evidence; a preflight apply does not, and the receipt's `assessment_basis`
// records which happened rather than leaving a reader to infer it from a
// disagreement.
//
// =============================================================================
// Why this is not "the dry run's mapper, reused"
// =============================================================================
//
// `selective-dry-run-mapper.ts` builds its results from `preview.paths`, which
// is the plan's verdicts AFTER `collectMissingEvidence` has had a chance to
// override them: evidence outranks a plan, so a path the planner called
// `unsupported_state` can legitimately be reported as `missing_evidence` there.
// A preflight apply opens no oracle, so it has no such override to apply and
// must not pretend to. Making the dry run call THIS function would throw away
// the evidence it paid for; making the apply call the dry run's path would make
// it pay for an oracle it does not need in order to refuse.
//
// So the shared thing is the plan-to-result conversion, and the difference in
// evidence is recorded instead of hidden.

import type { SelectiveRestorePlan } from "@viberevert/git";
import type { PreflightPathOutcome, PreflightPathResult } from "@viberevert/session-format";

/**
 * One classification's outcome and optional detail, from the plan alone.
 *
 * The mapping is total over the plan's own vocabulary: a conflict carries its
 * reason code's outcome and detail, and a planned disposition carries neither a
 * reason nor an evidence verdict, because the plan has none to give.
 */
function outcomeOf(classification: SelectiveRestorePlan["classifications"][number]): {
  readonly outcome: PreflightPathOutcome;
  readonly detail?: string;
} {
  const result = classification.outcome;
  if (result.kind === "planned") {
    return {
      outcome: result.disposition === "already_at_before" ? "already_at_before" : "restored",
    };
  }
  // A conflict's reason is a structured union, and its code is what the receipt
  // vocabulary names. `detail` is present on some codes and not others, so it
  // is forwarded only when it exists rather than synthesized.
  switch (result.reason.code) {
    case "MODIFIED_SINCE":
      return { outcome: "modified_since" };
    case "UNSUPPORTED_STATE":
      return { outcome: "unsupported_state", detail: result.reason.detail };
    default: {
      // A new conflict code fails to compile here rather than being silently
      // mapped to a neighbouring outcome.
      const unhandled: never = result.reason;
      return unhandled;
    }
  }
}

/**
 * Every selected path's preflight result, in the receipt's canonical order.
 *
 * Sorted by path then change group, matching the receipt's own canonicality
 * rule, so a caller cannot produce an array the schema will reject for ordering
 * it had no part in choosing.
 */
export function preflightResultsFromPlan(
  plan: SelectiveRestorePlan,
): readonly PreflightPathResult[] {
  return plan.classifications
    .map((classification): PreflightPathResult => {
      const { outcome, detail } = outcomeOf(classification);
      return {
        path: classification.path,
        change_group_id: classification.changeGroupId,
        outcome,
        ...(detail === undefined ? {} : { reason: detail }),
      };
    })
    .sort((a, b) =>
      a.path === b.path
        ? a.change_group_id.localeCompare(b.change_group_id)
        : a.path.localeCompare(b.path),
    );
}
