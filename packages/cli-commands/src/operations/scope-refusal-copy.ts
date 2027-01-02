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

import type { ExpansionStoreRefusal, PublicationFailure, PublicationStage } from "@viberevert/core";
import { MAX_EXPANSION_SEQUENCE } from "@viberevert/core";
import type { RelaxationRefusalReason } from "@viberevert/session-format";

import type { ScopeEvaluationFailure } from "../scope-evaluator.js";
import type {
  ApplicationFailureCause,
  PublicationStatus,
  ScopeOperationRefusal,
} from "./scope-expansion.js";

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
      return `${relaxationCopy(refusal)}\nVibeRevert wrote nothing. An expansion may only widen the positive envelope or raise a budget. ${relaxationAdvice(refusal.relaxation)}\n`;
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
      return `The report for ${sessionId} cannot be read: ${refusal.detail}.\nVibeRevert wrote nothing. ${reportUnreadableAdvice(refusal.source, sessionId)}\n`;
    case "report_superseded":
      return `${refusal.detail}\nVibeRevert wrote nothing. A session's report is overwritten by every later \`check\`, so the evaluation you reviewed is gone. Re-run \`viberevert check --since ${sessionId}\`, review the result, and cite that report id.\n`;
    case "report_binding_mismatch":
      return `The report does not describe this request: ${refusal.detail}.\nVibeRevert wrote nothing. Re-run \`viberevert check --since ${sessionId}\` and build the request from the current state.\n`;
    case "report_stale":
      return `The report is no longer current: ${refusal.detail}.\nVibeRevert wrote nothing and left the report on disk untouched. Re-run \`viberevert check --since ${sessionId}\` and cite the new report.\n`;
    case "group_not_in_report":
      return `Change group ${refusal.change_group_id} does not appear in that report.\nVibeRevert wrote nothing. A waiver may only name groups the cited evaluation examined. Review the cited report and pass a group it actually examined.\n`;
    case "group_not_faulted":
      return `That report did not fault change group ${refusal.change_group_id}.\nVibeRevert wrote nothing. Waiving a group the authority did not fault would waive nothing. Drop that group from the request; if no faulted group remains, there is nothing to waive and the request is not needed.\n`;
    case "group_already_waived":
      return `Change group ${refusal.change_group_id} is already covered by the waiver at sequence ${String(refusal.sequence)}.\nVibeRevert wrote nothing. A one-time allowance is consumed by the record that granted it. ${show}\n`;
    case "group_not_violating_base":
      return `Change group ${refusal.change_group_id} does not violate the effective scope.\nVibeRevert wrote nothing. There is nothing to waive for that group. Drop it from the request and name only the groups the report faulted.\n`;
    case "group_still_violating_proposal":
      return `Change group ${refusal.change_group_id} would still violate the proposed scope.\nVibeRevert wrote nothing. The proposal has to be the widening that justifies the waiver, so a group it does not cover cannot be waived through it. Review whether a permitted widening can cover that group and request that instead. A denied, protected or deletion-denied path can never be waived: those are prohibitions rather than budgets, so do not attempt to clear one through an expansion.\n`;
    case "contribution_unavailable":
      return `Session ${sessionId} has no verified contribution.\nVibeRevert wrote nothing. Change groups exist only in a contribution, so a post-session waiver is unavailable without one. ${contributionAdvice(refusal.phase, sessionId)}\n`;
    case "store_refused":
      // An AUTHORITY-RECORD claim. This code is used only where no authority
      // record has landed yet, so the narrow claim is also the true one; the
      // ALLOW application, where a decision IS already published, reports
      // `application_store_refused` instead.
      return `The authority record was refused: ${refusal.detail}${refusal.at_path === undefined ? "" : ` at ${refusal.at_path}`}.\nVibeRevert published no new authority record. ${show}\n`;
    case "publication_failed":
      return `${recordPublicationIntro(refusal.record, sessionId, refusal.publication)}\n${recordPublicationAdvice(refusal, sessionId)} ${show}\n`;
    case "application_store_refused": {
      const recorded = `The decision for session ${sessionId} was recorded at sequence ${String(refusal.decision_sequence)}`;
      return `${applicationIntro(recorded, refusal.cause)}\n${applicationFailureCopy(refusal.cause)} ${show}\n`;
    }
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
/**
 * The opening sentence for a record published where nothing of this operation
 * exists yet, which has to agree with the certainty.
 */
function recordPublicationIntro(
  record: "request" | "decision",
  sessionId: string,
  publication: PublicationStatus,
): string {
  const what = record === "request" ? "expansion request" : "decision";
  return publication.certainty === "indeterminate"
    ? `VibeRevert could not confirm whether the ${what} for session ${sessionId} was published.`
    : `VibeRevert published no new authority record: the ${what} for session ${sessionId} was not published by this attempt.`;
}

/**
 * What to do about it, which depends on the record and NOT only the stage.
 *
 * The two retry semantics are genuinely different, and this is the only place
 * an operator learns which one they are in. Re-running a decision is
 * self-correcting: a recorded ALLOW resumes from its decision and a recorded
 * DENY answers `already_decided`, so either way the retry converges on the
 * truth. Re-running a REQUEST does not, because a request's digest covers its
 * sequence, its predecessor and the time it was made, so a second attempt
 * publishes a second, separate request rather than replacing the first.
 *
 * That asymmetry is reported, not engineered away: deduplicating requests would
 * change request identity, which is a different decision from this one.
 */
function recordPublicationAdvice(
  refusal: Extract<ScopeOperationRefusal, { code: "publication_failed" }>,
  sessionId: string,
): string {
  const diagnostic = publicationDiagnostic(refusal.publication.stage, refusal.failure);
  const show = `\`viberevert scope show --session ${sessionId}\``;

  if (refusal.publication.certainty === "indeterminate") {
    // Must not claim an outcome, and must not recommend an unconditional retry
    // either: for a request those are two different mistakes, and only the
    // second one can leave a duplicate behind.
    const shared = `The record at ${refusal.at_path} may exist: the publication was rejected, and that rejection does not prove the record was not created. Inspect ${show} before re-running, bearing in mind that a record being present does not establish what it contains or that it validates.`;
    return refusal.record === "request"
      ? `${shared} Re-running publishes a SECOND, separate request rather than replacing the first, because a request is identified by its position in the chain and the time it was made. A session may hold several pending requests, so establish which one this attempt was recording before deciding any of them: finding a pending request does not identify it as this one.${diagnostic}`
      : `${shared} Re-running is safe once the authority state says what is there: reported with no decision for this request, the decision is taken now; reported with one, an ALLOW resumes from it and an identical DENY reports the denial already recorded.${diagnostic}`;
  }

  // Scoped to THIS attempt. A session-wide claim is not one a failed operation
  // can make: other requests may already be pending, and saying otherwise sends
  // an operator looking for a state nobody established.
  return refusal.record === "request"
    ? `This attempt did not publish the request record, so nothing it would have recorded exists. Any requests this session already held are unaffected. Re-run the request.${diagnostic}`
    : `This attempt recorded no decision and the effective scope is unchanged. Re-run the same decision.${diagnostic}`;
}

/**
 * The opening sentence, which has to agree with the certainty.
 *
 * "applying it failed" was wrong for the indeterminate case: in the lost
 * acknowledgement shape the application SUCCEEDED and only the confirmation was
 * lost, so that sentence told an operator an operation had failed when it may
 * already have taken effect. The whole indeterminate model exists to prevent
 * exactly that claim, and the first line is where a reader forms it.
 */
function applicationIntro(recorded: string, cause: ApplicationFailureCause): string {
  if (cause.kind === "publication_failed" && cause.publication.certainty === "indeterminate") {
    return `${recorded}. VibeRevert could not confirm whether its application was published.`;
  }
  return `${recorded}, but this attempt did not publish its application.`;
}

/**
 * What an application failure means, and what may honestly be done about it.
 *
 * The decision is already published whenever this runs, so every sentence here
 * has to hold that line: the expansion is half recorded, and telling an operator
 * otherwise in either direction is the defect this code exists to prevent.
 *
 * Neither switch below has a `default`. A fifth publication stage in core, or a
 * ninth store refusal, fails `pnpm typecheck` here until its advice is written.
 * That is deliberate: a catch-all would quietly give a new case the advice of
 * an old one, which is how a reason nobody considered ends up with confident
 * instructions that do not apply to it.
 */
function applicationFailureCopy(cause: ApplicationFailureCause): string {
  // True wherever publication did NOT happen: the decision landed, so a retry
  // is a resumption rather than a second decision.
  const resumes =
    "The decision stands and the expansion has not taken effect. Re-running the same decision resumes from the recorded decision rather than recording a second one.";

  if (cause.kind === "store_refused") {
    return `The application record was refused: ${cause.reason} at ${cause.at_path}. ${resumes} ${storeRefusalAdvice(cause.reason)}`;
  }

  const diagnostic = publicationDiagnostic(cause.publication.stage, cause.failure);
  switch (cause.publication.stage) {
    case "temp_write":
      return `No application record was published: preparing it at ${cause.at_path} failed before any record was claimed. ${resumes}${diagnostic}`;
    case "verification_io":
      return `No application record was published: the prepared record at ${cause.at_path} could not be read back, so it was never judged. ${resumes}${diagnostic}`;
    case "verification_rejected":
      // Must NOT promise a retry. The candidate was read and found wrong, so
      // whatever produced it will produce it again.
      return `No application record was published: the prepared record at ${cause.at_path} failed verification and was discarded rather than published. ${resumes} Re-running is unlikely to differ, because the record was examined and rejected rather than lost.${diagnostic}`;
    case "publication":
      // The one branch that must not claim an outcome, and must not recommend
      // an unconditional retry either. Those are independent guarantees: a
      // message can be honest about uncertainty and still give advice that is
      // only safe once the uncertainty is resolved.
      return `VibeRevert cannot establish whether the application record at ${cause.at_path} was published: the publication was rejected, and that rejection does not prove the record was not created. Inspect the authority state before re-running. The presence of a record at that path does not establish that the decision was applied: a record can be malformed, can belong to another operation, or can fail chain validation, and each of those reads as a chain fault rather than as an application.${diagnostic}`;
  }
}

/**
 * What to do about a store refusal, by reason.
 *
 * Grouped by what an operator can actually change, not by wording. None of
 * these promises a retry: every one of them reaches the same state until
 * something outside this command changes.
 */
function storeRefusalAdvice(reason: ExpansionStoreRefusal): string {
  switch (reason) {
    case "SEQUENCE_OVERFLOW":
      return `This session's authority chain is full, so applying the decision is unavailable for the rest of this session and re-running reaches the same limit. Record further authority in a new session.`;
    case "NOT_A_REGULAR_FILE":
    case "SEQUENCE_NAME_MISMATCH":
    case "FOREIGN_SESSION":
    case "FOREIGN_AUTHORITY":
    case "MALFORMED_RECORD":
      return `Applying a decision is unavailable while that record does not read cleanly, and re-running unchanged reaches the same refusal. Inspect that path.`;
    case "NO_BOUND_AUTHORITY":
    case "NO_DECLARED_SCOPE":
      // Not reachable from here: the operation already read this session's
      // authority and declared scope to build the decision it is applying.
      // Kept exhaustive and honest rather than asserted away, because a reason
      // that "cannot happen" still has to render something true if it does.
      return `The session's authority no longer reports a declared scope, which this operation had already read. Inspect the session record; re-running unchanged reaches the same refusal.`;
  }
}

/**
 * The part of the original exception that is appropriate to show.
 *
 * Never the message wholesale and never a stack. At `verification_rejected` the
 * cause is VibeRevert's own verifier text, which names WHICH check failed and
 * is the single most useful line available, so it is shown. Everywhere else the
 * cause came from the filesystem, and only its machine fields are shown: a
 * foreign error string is evidence, not guidance, and pasting one into advice
 * dresses it up as one.
 */
function publicationDiagnostic(stage: PublicationStage, failure: PublicationFailure): string {
  const underlying: unknown = failure.cause;
  if (stage === "verification_rejected") {
    return underlying instanceof Error ? ` Verification reported: ${underlying.message}` : "";
  }
  if (!(underlying instanceof Error)) return "";
  const errno = underlying as NodeJS.ErrnoException;
  if (typeof errno.code !== "string") return "";
  const where = typeof errno.syscall === "string" ? ` on ${errno.syscall}` : "";
  return ` The filesystem reported ${errno.code}${where}.`;
}

/**
 * The corrective step for each relaxation reason.
 *
 * Separate from `relaxationCopy`, which states the problem: a reader who now
 * understands that a prohibition is not a budget still has to be told what to
 * change. Exhaustive, so a seventh reason fails `pnpm typecheck`.
 */
function relaxationAdvice(relaxation: RelaxationRefusalReason): string {
  switch (relaxation) {
    case "ALLOWED_PATTERN_REMOVED":
      return "Re-run the request listing every pattern the effective scope already allows as well as the ones being added.";
    case "NEGATIVE_RULES_CHANGED":
    case "DELETION_DENIED_CHANGED":
      return "Drop that declaration from the proposal and request only the widening. Change .viberevert.yml and start a new session if the prohibition itself has to move.";
    case "LIMIT_TIGHTENED":
      return "Re-run the request with a budget at or above the effective one, or omit the budget to leave it as it stands.";
    case "LIMIT_INTRODUCED":
      return "Omit that budget from the proposal: an expansion cannot add a limit the effective scope does not declare.";
    case "NO_OP":
      // Unreachable: the producer answers a no-op with `no_delta` before a
      // refusal is built. Kept exhaustive so a seventh reason fails typecheck
      // rather than silently inheriting this sentence.
      return "Make the proposal differ from the effective scope.";
  }
}

/**
 * What to do about an unreadable report, by WHICH report it was.
 *
 * The live report is regenerable and the preserved object is not. Offering the
 * live advice for a preserved failure would contradict the preservation
 * guarantee: a new `check` writes a new live report and leaves the
 * content-addressed object exactly as it was.
 */
function reportUnreadableAdvice(source: "live" | "preserved", sessionId: string): string {
  switch (source) {
    case "live":
      return `Re-run \`viberevert check --since ${sessionId}\` to produce a readable one.`;
    case "preserved":
      return `This is the preserved evidence a recorded decision was granted against, not the live report, so re-running \`viberevert check\` cannot repair it. Inspect \`.viberevert/objects\`, and request a fresh expansion against a new report rather than resuming this one.`;
  }
}

/**
 * What to do about a missing contribution, by WHEN it was missing.
 *
 * NEITHER branch may say to end the session, and the discriminator does not
 * mean what its names suggest. `initial` separates a fresh verification from a
 * resumption; it does NOT separate an active session from an ended one. An
 * active session returns from `buildIntendedApplication` before this code is
 * reachable at all, so by the time either branch renders, `end` has already
 * run. Advising it again describes a state that has passed, which is the
 * mistake this function was written to avoid and then made on the other arm.
 */
function contributionAdvice(phase: "initial" | "resumption", sessionId: string): string {
  switch (phase) {
    case "initial":
      return `This session has ended and its record carries no verified contribution, so the evidence a waiver names cannot be read. Inspect the session record with \`viberevert scope show --session ${sessionId}\`; re-running \`viberevert end\` is not the fix, because the session is already ended.`;
    case "resumption":
      return `Inspect the session with \`viberevert scope show --session ${sessionId}\`: a recorded decision cites a contribution this session no longer reports, and ending the session again is not the fix.`;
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
    case "NO_OP":
      // See `relaxationAdvice`: the producer maps a no-op to `no_delta`, so
      // this is defence in depth rather than a route. Exhaustive on purpose.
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
