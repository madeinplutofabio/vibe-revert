// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The human copy for every scope-operation refusal.
//
// M 0.9.0 step 15.
//
// Extracted from `commands/scope.ts` unchanged, so that the renderer can be
// tested exhaustively against `SCOPE_OPERATION_REFUSALS` rather than through
// one CLI journey per code. Pure rendering: no I/O, no state, and the refusal
// registry is NOT duplicated here.
//
// =============================================================================
// Refusal copy follows release gate 11
// =============================================================================
//
// Each refusal names what was involved, the governing rule or constraint, what
// VibeRevert did, WHICH CAPABILITY WAS UNAVAILABLE, and the next safe action.
// The capability sentence is not decoration: on an observe-only surface the
// honest statement is that nothing was prevented, and principle 12 applies to
// this release's own vocabulary before anything else.
//
// Gate 10 is unaffected. These are advanced surfaces a zero-configuration user
// never reaches, and the default `check` output gains no digest or chain
// terminology from them.

import { MAX_EXPANSION_SEQUENCE } from "@viberevert/core";

import type { ScopeEvaluationFailure } from "../scope-evaluator.js";
import type { ApplicationFailureCause, ScopeOperationRefusal } from "./scope-expansion.js";

/** The copy for each refusal, and the action that follows it. */
export function refusalCopy(refusal: ScopeOperationRefusal, sessionId: string): string {
  const show = `Run \`viberevert scope show --session ${sessionId}\` to see the current authority state.`;
  switch (refusal.code) {
    case "no_authority":
      return `Session ${sessionId} recorded no authority at start, so there is no scope to expand.\nVibeRevert wrote nothing. Expansion is unavailable for a session with no bound authority; declare \`session_scope\` in .viberevert.yml and start a new session.\n`;
    case "no_declared_scope":
      return `Session ${sessionId} declares no scope.\nAn expansion widens a declared envelope, and there is nothing here to widen. VibeRevert wrote nothing. Declare \`session_scope\` in .viberevert.yml before starting a session you intend to expand.\n`;
    case "chain_unreadable":
      return `The authority chain for ${sessionId} cannot be read: ${refusal.detail}${refusal.at_path === undefined ? "" : ` at ${refusal.at_path}`}.\nVibeRevert wrote nothing and changed nothing. Inspect that record; authority mutation is unavailable until it reads cleanly.\n`;
    case "chain_invalid":
      return `The authority chain for ${sessionId} is invalid: ${refusal.detail}${refusal.sequence === undefined ? "" : ` at sequence ${String(refusal.sequence)}`}.\nVibeRevert wrote nothing, changed nothing and deleted nothing. Authority mutation is unavailable while the chain does not fold. ${show}\n`;
    case "invalid_pattern":
      return `\`${refusal.detail ?? ""}\` is not a valid scope pattern for ${refusal.field}.\nVibeRevert wrote nothing. Fix the pattern and re-run; see docs/scope-contract.md for the grammar.\n`;
    case "sequence_capacity_exhausted": {
      // An AUTHORITY-RECORD claim, not a filesystem-wide one. "Wrote nothing"
      // would be false on the ALLOW path: `buildIntendedApplication` runs
      // before this check and a post-session waiver has already preserved its
      // report object by then. No retry is promised either, because the limit
      // is per session and re-running reaches it again.
      const needed =
        refusal.required === 1
          ? "1 more authority record"
          : `${String(refusal.required)} more authority records`;
      const left = refusal.remaining === 1 ? "1 remains" : `${String(refusal.remaining)} remain`;
      return `This operation needs ${needed} for session ${sessionId}, and ${left}.\nVibeRevert published no new authority record. A session's authority chain is capped at ${String(MAX_EXPANSION_SEQUENCE)} records, so this operation is unavailable for the rest of this session and re-running it reaches the same limit. Record further authority in a new session. ${show}\n`;
    }
    case "scope_evaluation_failed":
      // Two claims this must NOT make. It cannot deny a prior decision, which
      // resumption has already recorded. And it cannot say the proposal was not
      // applied: `buildIntendedApplication` runs BEFORE the already-applied
      // check, so an application from an earlier invocation may exist. An
      // authority-record claim about THIS operation is true in both cases.
      return `The ${refusal.evaluation === "base" ? "effective" : "proposed"} scope could not be evaluated against this session's change groups: ${refusal.failure}.\nVibeRevert wrote no authority record. This evaluation failure does not establish whether the proposal is permitted. Evaluating change groups against that scope is unavailable while its inputs disagree. ${evaluationFailureAdvice(refusal.failure, sessionId)}\n`;
    case "relaxation_refused":
      return `${relaxationCopy(refusal)}\nVibeRevert wrote nothing. An expansion may only widen the positive envelope or raise a budget.\n`;
    case "no_delta":
      return `The proposed scope is identical to the effective scope.\nVibeRevert wrote nothing. An expansion must expand something: pass at least one \`--allow\` pattern or a higher budget.\n`;
    case "request_not_found":
      return `No request in this session has digest ${refusal.detail}.\nVibeRevert wrote nothing. ${show}\n`;
    case "stale_request_base":
      return `That request is stale: ${refusal.detail}.
VibeRevert wrote nothing. Another expansion landed after the request was made, so applying it would discard that one. Make a new request against the current scope. ${show}
`;
    case "already_decided":
      return `That request was already decided${refusal.detail === undefined ? "" : ` as ${refusal.detail}`}${refusal.sequence === undefined ? "" : ` at sequence ${String(refusal.sequence)}`}.\nVibeRevert wrote nothing and did not change the existing decision. A decision is final; request a new expansion instead. ${show}\n`;
    case "application_conflict":
      return `An application already exists for that decision with different binding data${refusal.sequence === undefined ? "" : ` at sequence ${String(refusal.sequence)}`}.\nVibeRevert wrote nothing. This is a conflict rather than a repeat, so it is not treated as success. ${show}\n`;
    case "groups_required":
      return `This session has ended, so a decision waives named change groups.\nVibeRevert wrote nothing. Pass \`--group <id>\` once per group, and \`--report <report_id>\` naming the evaluation you reviewed.\n`;
    case "groups_not_permitted":
      return `This session is still active, so it has no contribution and therefore no change groups.\nVibeRevert wrote nothing. Drop \`--group\`: an active session's decision expands the scope for the rest of the session.\n`;
    case "report_required":
      return `A post-session waiver must name the evaluation it was granted against.\nVibeRevert wrote nothing. Run \`viberevert check --since ${sessionId}\`, then pass that report's id as \`--report\`.\n`;
    case "report_not_permitted":
      return `${refusal.detail}\nVibeRevert wrote nothing. Drop \`--report\` and \`--group\`.\n`;
    case "report_missing":
      return `No report exists for session ${sessionId}.\nVibeRevert wrote nothing. Run \`viberevert check --since ${sessionId}\` first: a waiver names the groups an evaluation identified, so there must be one.\n`;
    case "report_unreadable":
      return `The report for ${sessionId} cannot be read: ${refusal.detail}.\nVibeRevert wrote nothing. Re-run \`viberevert check --since ${sessionId}\` to produce a readable one.\n`;
    case "report_superseded":
      return `${refusal.detail}\nVibeRevert wrote nothing. A session's report is overwritten by every later \`check\`, so the evaluation you reviewed is gone. Re-run \`viberevert check --since ${sessionId}\`, review the result, and cite that report id.\n`;
    case "report_binding_mismatch":
      return `The report does not describe this request: ${refusal.detail}.\nVibeRevert wrote nothing. Re-run \`viberevert check --since ${sessionId}\` and build the request from the current state.\n`;
    case "report_stale":
      return `The report is no longer current: ${refusal.detail}.\nVibeRevert wrote nothing and left the report on disk untouched. Re-run \`viberevert check --since ${sessionId}\` and cite the new report.\n`;
    case "group_not_in_report":
      return `Change group ${refusal.change_group_id} does not appear in that report.\nVibeRevert wrote nothing. A waiver may only name groups the cited evaluation examined.\n`;
    case "group_not_faulted":
      return `That report did not fault change group ${refusal.change_group_id}.\nVibeRevert wrote nothing. Waiving a group the authority did not fault would waive nothing.\n`;
    case "group_already_waived":
      return `Change group ${refusal.change_group_id} is already covered by the waiver at sequence ${String(refusal.sequence)}.\nVibeRevert wrote nothing. A one-time allowance is consumed by the record that granted it. ${show}\n`;
    case "group_not_violating_base":
      return `Change group ${refusal.change_group_id} does not violate the effective scope.\nVibeRevert wrote nothing. There is nothing to waive for that group.\n`;
    case "group_still_violating_proposal":
      return `Change group ${refusal.change_group_id} would still violate the proposed scope.\nVibeRevert wrote nothing. The proposal has to be the widening that justifies the waiver, so a group it does not cover cannot be waived through it. Note that a denied, protected or deletion-denied path can never be waived: those are prohibitions, not budgets.\n`;
    case "contribution_unavailable":
      return `Session ${sessionId} has no verified contribution.\nVibeRevert wrote nothing. Change groups exist only in a contribution, which \`viberevert end\` writes, so a post-session waiver is unavailable until the session has ended cleanly.\n`;
    case "store_refused":
      // An AUTHORITY-RECORD claim. This code is used only where no authority
      // record has landed yet, so the narrow claim is also the true one; the
      // ALLOW application, where a decision IS already published, reports
      // `application_store_refused` instead.
      return `The authority record was refused: ${refusal.detail}${refusal.at_path === undefined ? "" : ` at ${refusal.at_path}`}.\nVibeRevert published no new authority record. ${show}\n`;
    case "application_store_refused":
      return `The decision for session ${sessionId} was recorded at sequence ${String(refusal.decision_sequence)}, but applying it failed.\n${applicationFailureCopy(refusal.cause)} ${show}\n`;
    case "authority_changed_during_read":
      return `${refusal.detail}\nNothing was changed. Re-run the command for a consistent view.\n`;
  }
}

/**
 * What an application failure means, and what may honestly be done about it.
 *
 * The decision is already published whenever this runs, so every sentence here
 * has to hold that line: the expansion is half recorded, and telling an operator
 * otherwise in either direction is the defect this code exists to prevent.
 *
 * The switch over `publication.stage` has no `default`, so a fifth stage in core
 * fails `pnpm typecheck` here until its advice is written. That is deliberate:
 * a catch-all would quietly give a new stage the advice of an old one.
 *
 * The underlying message is shown on its own labelled sentence and is NEVER
 * interpolated into the instruction. A raw errno string is evidence, not
 * guidance, and pasting it into a recovery step dresses it up as one.
 */
function applicationFailureCopy(cause: ApplicationFailureCause): string {
  // True for every branch: the decision landed, the application did not, and a
  // retry is therefore a resumption rather than a second decision.
  const resumes =
    "The decision stands and the expansion has not taken effect. Re-running the same decision resumes from the recorded decision rather than recording a second one.";

  if (cause.kind === "store_refused") {
    return `The application record was refused: ${cause.reason} at ${cause.at_path}. Applying a decision is unavailable until that record is resolved, and re-running unchanged reaches the same refusal. ${resumes} Inspect that path.`;
  }

  switch (cause.publication.stage) {
    case "temp_write":
      return `No application record was published: preparing it at ${cause.at_path} failed before any record was claimed. ${resumes} Underlying error: ${cause.detail}`;
    case "verification_io":
      return `No application record was published: the prepared record at ${cause.at_path} could not be read back, so it was never judged. ${resumes} Underlying error: ${cause.detail}`;
    case "verification_rejected":
      // Must NOT promise a retry. The candidate was read and found wrong, so
      // whatever produced it will produce it again.
      return `No application record was published: the prepared record at ${cause.at_path} failed verification and was discarded rather than published. ${resumes} Re-running is unlikely to differ, because the record was examined and rejected rather than lost. Underlying error: ${cause.detail}`;
    case "publication":
      // The one branch that must not claim an outcome. See `PublicationStage`.
      return `VibeRevert cannot establish whether the application record at ${cause.at_path} was published: the publication was rejected, and that rejection does not prove the record was not created. Inspect that path before re-running. If the record is there, the expansion took effect and re-running reports it as already applied; if it is absent, re-running resumes from the recorded decision. Underlying error: ${cause.detail}`;
  }
}

function relaxationCopy(
  refusal: Extract<ScopeOperationRefusal, { code: "relaxation_refused" }>,
): string {
  const field = refusal.field ?? "the contract";
  switch (refusal.relaxation) {
    case "ALLOWED_PATTERN_REMOVED":
      return `The proposal drops a pattern the effective scope allows (${field}).`;
    case "NEGATIVE_RULES_CHANGED":
      return `The proposal changes ${field}, and a denied or protected declaration is a prohibition rather than a budget. No expansion can relax one; change .viberevert.yml and start a new session instead.`;
    case "DELETION_DENIED_CHANGED":
      return `The proposal changes ${field}, and a deletion-denied path is a prohibition rather than a budget. No expansion can relax one.`;
    case "LIMIT_TIGHTENED":
      return `The proposal lowers ${field}.`;
    case "LIMIT_INTRODUCED":
      return `The proposal introduces ${field}, which the effective scope does not declare, so it is a tightening rather than a widening.`;
    default:
      return `The proposal is not a permitted relaxation of the effective scope (${field}).`;
  }
}

/**
 * What to do about a failed evaluation, by failure.
 *
 * Deliberately not one sentence for all six. An invalid pattern is the
 * project's own configuration; a finding the contribution cannot place is a
 * disagreement between two artifacts; a governing-scope or unbound-waiver
 * mismatch is an integrity condition where re-running unchanged reaches the
 * same state. Promising that a retry resolves any of them would be the same
 * defect this refusal exists to avoid.
 */
function evaluationFailureAdvice(
  failure: ScopeEvaluationFailure["code"],
  sessionId: string,
): string {
  switch (failure) {
    case "invalid_scope_pattern":
      // Must NOT imply that editing the file changes THIS session: authority is
      // bound at `start`, which is the whole point of the snapshot.
      return "Fix the pattern in .viberevert.yml and start a new session; this session's authority was bound when it started, so editing the file does not change it. See docs/scope-contract.md for the grammar.";
    case "unknown_finding_rule":
    case "unattributed_finding":
    case "duplicate_finding_identity":
      return `Re-run \`viberevert check --since ${sessionId}\` and inspect the findings it reports: the evaluation's inputs disagree about which rules and paths exist.`;
    case "governing_scope_mismatch":
    case "unbound_waiver":
      return `Inspect the authority chain with \`viberevert scope show --session ${sessionId}\`. Re-running this command unchanged will reach the same state.`;
  }
}
