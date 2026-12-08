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
// `{ sequence, event_digest }` pairs rather than sequence numbers: a sequence
// identifies a position, and a position cannot tell a reader that the record
// occupying it has been replaced.

import type { AppliedAuthorityEvent } from "./authority-decision.js";
import { authorityViolationCandidacy } from "./authority-decision.js";
import { expansionEventDigest } from "./authority-digest.js";
import type { AllowOnceBinding, AuthorityExpansionEvent } from "./authority-expansion.js";
import type { ReportFile } from "./schemas.js";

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
  return events
    .filter((event) => event.event.kind === "application")
    .map((event) => ({ sequence: event.sequence, event_digest: expansionEventDigest(event) }))
    .sort((a, b) => a.sequence - b.sequence);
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

function sameApplied(
  a: readonly AppliedAuthorityEvent[],
  b: readonly AppliedAuthorityEvent[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (event, index) =>
        event.sequence === b[index]?.sequence && event.event_digest === b[index]?.event_digest,
    )
  );
}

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
  if (sameApplied(recorded, actual)) return { kind: "current" };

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
