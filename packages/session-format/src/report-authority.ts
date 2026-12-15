// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Whether a persisted report still describes the authority in force, and which
// waivers a contribution currently carries.
//
// M 0.9.0 step 10b.
//
// =============================================================================
// Why a report can go stale at all
// =============================================================================
//
// A report is evaluated against the FOLDED effective scope plus the waivers
// that existed when it ran. Both can move afterwards: an expansion widens the
// envelope, a waiver clears a recovery candidate. A report produced before
// either one no longer describes the authority a reader is holding.
//
// Requests and decisions CANNOT make a report stale, and that asymmetry is the
// whole design. Neither changes what an evaluation is judged against: a request
// is a proposal, a denial is a refusal, and an undecided or refused request has
// no effect on scope at all. Only an APPLICATION moves anything, so only
// applications are compared.
//
// This is why `AuthorityEvaluationBinding.applied_authority_events` holds
// `{ sequence, event_digest, application }` records rather than sequence
// numbers: a sequence identifies a position, and a position cannot tell a
// reader that the record occupying it has been replaced.
//
// M 0.9.0 step 12 added `application`. Expansions and waivers are both applied
// events, so without the mode a report could not say that the declared scope
// was widened. See `AppliedAuthorityEventSchema` for why subtracting the
// waivers a report happens to cite is not a sound substitute.

import type { AppliedAuthorityEvent, GroupEvidence } from "./authority-decision.js";
import { authorityViolationCandidacy } from "./authority-decision.js";
import { expansionEventDigest } from "./authority-digest.js";
import type { AllowOnceBinding, AuthorityExpansionEvent } from "./authority-expansion.js";
import { classificationFromPathCodes } from "./reason-codes.js";
import type { ReportFile } from "./schemas.js";
import type { ScopeClassification } from "./scope-contract.js";
import { worstScopeClassification } from "./scope-contract.js";

/**
 * Every applied authority event in a chain, as the report records them.
 *
 * Takes the events in whatever order the caller holds them and sorts by
 * sequence, so a directory enumeration cannot change the answer. Chain
 * coherence is NOT revalidated here: the caller folds first, and a chain that
 * does not fold has no effective scope to report against in the first place.
 */
export function appliedAuthorityEvents(
  events: readonly AuthorityExpansionEvent[],
): readonly AppliedAuthorityEvent[] {
  const applied: AppliedAuthorityEvent[] = [];
  for (const event of events) {
    const payload = event.event;
    if (payload.kind !== "application") continue;
    applied.push({
      sequence: event.sequence,
      event_digest: expansionEventDigest(event),
      // Read from the record, never inferred. The application record already
      // states its mode; this copies it so a report can be read without the
      // chain (M 0.9.0 step 12).
      application: payload.application,
    });
  }
  return applied.sort((a, b) => a.sequence - b.sequence);
}

/**
 * Whether two applied-authority lists are the same, COMPLETE entries compared.
 *
 * ONE owner, so the staleness check and the `ALLOW_ONCE` writer's own
 * report-binding check cannot disagree about what "the same applied authority"
 * means. The writer had a second inline copy before M 0.9.0 step 12, and a copy
 * that compares two of three fields is exactly how a weaker check survives a
 * schema change unnoticed.
 *
 * `application` is compared even though `event_digest` already covers the mode.
 * The field is part of the record's identity as a reader sees it, and a
 * comparison that skipped it would silently accept a binding whose stored mode
 * contradicted its own digest rather than reporting that disagreement.
 */
export function sameAppliedAuthority(
  a: readonly AppliedAuthorityEvent[],
  b: readonly AppliedAuthorityEvent[],
): boolean {
  return (
    a.length === b.length &&
    a.every((event, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        event.sequence === other.sequence &&
        event.event_digest === other.event_digest &&
        event.application === other.application
      );
    })
  );
}

/**
 * How many applied events WIDENED the declared scope.
 *
 * Counts `EXPAND_SESSION_SCOPE` only. An `ALLOW_ONCE` clears a recovery
 * candidate for one contribution and changes no envelope, so counting it here
 * would let a report claim a widening that never happened.
 */
export function appliedWideningCount(binding: {
  readonly applied_authority_events: readonly AppliedAuthorityEvent[];
}): number {
  return binding.applied_authority_events.filter(
    (event) => event.application === "EXPAND_SESSION_SCOPE",
  ).length;
}

/**
 * Every `ALLOW_ONCE` waiver in a chain that applies to one contribution.
 *
 * Keyed on the contribution digest rather than on a report id, because the
 * contribution is immutable after `viberevert end` while a session-bound
 * `report.json` is overwritten by every later `check`. The cited `report_id`
 * and `source_report_sha256` are the EVIDENCE a human reviews, not the matching
 * key.
 *
 * Returned with the sequence of the application that carried each one, which is
 * what `GroupEvidence.waived_by_sequence` records.
 */
export function waiversForContribution(
  events: readonly AuthorityExpansionEvent[],
  contributionSha256: string,
): readonly { readonly sequence: number; readonly binding: AllowOnceBinding }[] {
  const waivers: { readonly sequence: number; readonly binding: AllowOnceBinding }[] = [];
  for (const event of events) {
    const payload = event.event;
    if (payload.kind !== "application" || payload.application !== "ALLOW_ONCE") continue;
    const binding = payload.allow_once;
    if (binding === undefined) continue; // unreachable: the schema couples these
    if (binding.source_contribution_sha256 !== contributionSha256) continue;
    waivers.push({ sequence: event.sequence, binding });
  }
  return waivers.sort((a, b) => a.sequence - b.sequence);
}

/**
 * Whether a persisted report still describes the applied authority.
 *
 * `no_authority` is not a degraded answer: a report with no binding was
 * produced on a session with no bound authority, and there is nothing for an
 * expansion to invalidate.
 */
export type ReportAuthorityStaleness =
  | { readonly kind: "current" }
  | { readonly kind: "no_authority" }
  | {
      readonly kind: "stale";
      /** Applied events the chain has and the report does not. */
      readonly added: readonly AppliedAuthorityEvent[];
      /** Applied events the report claims and the chain does not have. */
      readonly missing: readonly AppliedAuthorityEvent[];
    };

/**
 * Compare a report's recorded applied authority against a chain's.
 *
 * Takes the whole report WRAPPER, not its events: the binding is a report-level
 * fact, and a report with zero events still has one.
 *
 * `missing` is populated rather than collapsed into `stale` alone because the
 * two directions mean different things to whoever has to act. Extra applied
 * events mean the report predates them and should be re-run. Events the report
 * claims and the chain lacks mean the chain itself was altered underneath it,
 * which is the 1.0 threat rather than an ordinary staleness, and the caller
 * should say so differently.
 */
export function reportAuthorityStaleness(
  report: ReportFile,
  events: readonly AuthorityExpansionEvent[],
): ReportAuthorityStaleness {
  const binding = report.authority_evaluation_binding;
  if (binding === undefined) return { kind: "no_authority" };

  const recorded = binding.applied_authority_events;
  const actual = appliedAuthorityEvents(events);
  if (sameAppliedAuthority(recorded, actual)) return { kind: "current" };

  const recordedDigests = new Set(recorded.map((e) => e.event_digest));
  const actualDigests = new Set(actual.map((e) => e.event_digest));
  return {
    kind: "stale",
    added: actual.filter((e) => !recordedDigests.has(e.event_digest)),
    missing: recorded.filter((e) => !actualDigests.has(e.event_digest)),
  };
}

/**
 * Every change group a report records as faulted by the authority.
 *
 * Used by the `ALLOW_ONCE` writer to check that each group it waives was
 * actually faulted by the report it cites. Derived through
 * `authorityViolationCandidacy`, the single derivation, so the writer and the
 * report schema cannot disagree about what "faulted" means.
 */
export function reportViolationCandidateGroups(report: ReportFile): ReadonlySet<string> {
  const groups = new Set<string>();
  for (const event of report.integrity_events ?? []) {
    if (event.subject.kind !== "change_groups") continue;
    for (const group of event.subject.groups) {
      if (authorityViolationCandidacy(group)) groups.add(group.change_group_id);
    }
  }
  return groups;
}

/** Every change group a report names at all, faulted or not. */
export function reportChangeGroups(report: ReportFile): ReadonlySet<string> {
  const groups = new Set<string>();
  for (const event of report.integrity_events ?? []) {
    if (event.subject.kind !== "change_groups") continue;
    for (const group of event.subject.groups) groups.add(group.change_group_id);
  }
  return groups;
}

/**
 * Where a stored group sits relative to the envelope, or `undefined` when
 * nothing classified it.
 *
 * M 0.9.0 step 12. The WORST of its aliases, through the one severity table,
 * so a rendered report and the evaluation it renders cannot disagree about
 * which classification governs a rename group.
 *
 * ## This is NOT the violation question
 *
 * Classification and violation candidacy are orthogonal axes.
 * `authorityViolationCandidacy` answers whether the authority faulted the
 * group, and an in-scope deletion of a `deletion_denied` path is faulted while
 * classifying `within_scope`. A caller that needs one must not read the other,
 * and a reporter that collapses them would both undercount violations and
 * mislabel the group it did count.
 *
 * `undefined` is the no-bound-scope answer, carried through from
 * `classificationFromPathCodes` rather than defaulted: a group on a
 * policy-only session was not classified, and saying `within_scope` would
 * assert an envelope that was never declared.
 */
export function groupClassification(group: GroupEvidence): ScopeClassification | undefined {
  const perPath: ScopeClassification[] = [];
  for (const path of group.paths) {
    const classification = classificationFromPathCodes(path.reason_codes);
    if (classification !== undefined) perPath.push(classification);
  }
  return perPath.length === 0 ? undefined : worstScopeClassification(perPath);
}

/**
 * Every group a report faults and NO waiver has cleared.
 *
 * M 0.9.0 step 12. Named `unwaived` rather than `recoverable`, and the
 * distinction is load-bearing: this is the set still carrying an unresolved
 * scope violation, which is not the same as the set a rollback command may be
 * offered for. Whether a group can actually be offered as a recovery candidate
 * depends on the report being current, on the selector resolving to exactly one
 * group, and on the alias being safely printable. Those are the renderer's
 * questions, and answering them in this name would promise something the set
 * cannot deliver.
 *
 * A waived group is excluded here but is NOT thereby accepted: an `ALLOW_ONCE`
 * clears the recovery candidacy and does not override an independently matched
 * project-policy decision, so the group's codes still say what the authority
 * said about it.
 */
export function unwaivedScopeViolationGroups(report: ReportFile): ReadonlySet<string> {
  const groups = new Set<string>();
  for (const event of report.integrity_events ?? []) {
    if (event.subject.kind !== "change_groups") continue;
    for (const group of event.subject.groups) {
      if (!authorityViolationCandidacy(group)) continue;
      if (group.waived_by_sequence !== undefined) continue;
      groups.add(group.change_group_id);
    }
  }
  return groups;
}
