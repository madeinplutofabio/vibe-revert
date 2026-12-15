// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The bounded integrity event: what the session's authority had to say about
// the changes it actually made.
//
// M 0.9.0 step 9.
//
// =============================================================================
// PROVISIONAL FOR THE 0.9 BETA SERIES
// =============================================================================
//
// See `scope-contract.ts`. A vocabulary revision bumps every affected persisted
// artifact family, each with its own any-version reader and migration note.
//
// =============================================================================
// ONE record, not a decision plus an event
// =============================================================================
//
// The plan asks for a bounded integrity event carrying the subject, a reference
// to its evidence, the decision, the reason codes, the affected change groups,
// the capability timing and the enforcement effect. That IS a decision record
// plus timing, so it is one schema. Two would be two serializations of one
// fact, which this repository has already paid for twice.
//
// This is NOT 0.10's normalized enforcement event. 0.10 owns the pre-execution
// event and the adapter pipeline; 0.9 owns a stable shape for what it already
// decides, so that 0.10 extends rather than replaces.
//
// =============================================================================
// Why an outcome is a UNION and not an optional decision
// =============================================================================
//
// Four states are not decisions, and an optional `decision` field would make
// them indistinguishable from each other:
//
//   decided                 a rule matched and nothing outranked it unevaluated
//   unresolved_authority    a HIGHER-precedence rule could not be evaluated, so
//                           the matched rule is not proven to govern
//   no_matching_rule        a policy exists and said nothing about this group
//   no_policy_configured    a scope is bound and no policy exists
//   not_decidable_by_rule   a budget violation: every predicate describes a
//                           CHANGE, and a budget is not a change
//
// `no_matching_rule` and `no_policy_configured` stay distinct because the next
// action differs: write a rule, or widen one.
//
// `unresolved_authority` is the arm that exists so a consumer CANNOT read the
// lower rule as governing. The evaluator names the first matched rule and what
// was left undetermined; this record refuses to call that a decision.
//
// =============================================================================
// Events are keyed by OUTCOME, not by change group
// =============================================================================
//
// One event per distinct outcome, carrying every group that reached it. A
// 4000-file session where everything matched one ALLOW rule produces ONE event
// rather than four thousand. The grouping key covers every outcome-specific
// field, `undetermined_by` included, because two groups whose undetermined sets
// differ have genuinely different outcomes and collapsing them would describe
// one group's situation as the other's.
//
// =============================================================================
// Evidence is persisted here because the report cannot supply it
// =============================================================================
//
// The evaluator reads the RAW finding stream; the report persists the CLUSTERED
// one. A finding absorbed into a cluster summary therefore has NO counterpart
// in `report.results`, so an event that merely cited `report_id` would leave a
// reader unable to see which findings produced the evaluation. That is the
// `0.8.0-beta.2` shape: a documented obligation the artifact cannot support.
//
// So each event carries its own minimal canonical evidence, and a finding is
// referenced by `(rule_id, affected_paths)`. That pair is a genuine identity
// rather than a convention: the engine's identity-coalescing stage guarantees
// at most one finding per pair.
//
// Evidence is UNCAPPED, the same ruling `affected_paths` already carries
// against capped `evidence`: a cap here would reintroduce exactly the
// incompleteness this closes.
//
// =============================================================================
// Findings are NORMALIZED once per event
// =============================================================================
//
// An earlier shape put the finding references inside each group's evidence.
// That is QUADRATIC: a finding touching N groups carries N paths and would be
// copied into all N groups, persisting N squared path entries, and
// task-text-drift is a realistic trigger because one of its findings spans
// every risky file it matched.
//
// So each reference is stored ONCE per event with its eligibility and the group
// ids it attributed to, and group evidence keeps only path and code evidence.
// A consumer answering "which findings does this group have" inverts
// `attributed_change_group_ids`, which is a trivial pass over a list that is
// linear in the findings rather than quadratic in groups.
//
// That normalization also removes the need for a disjointness rule between two
// finding arrays: there is one array and one eligibility per reference.

import { z } from "zod";
import { nonBlankString, sha256ObjectRef, sortedUniquePathArray } from "./atoms.js";
// No cycle: `authority-expansion.ts` does not import this module. The applied
// event list reuses that module's application vocabulary rather than restating
// it (M 0.9.0 step 12).
import { ExpansionApplicationSchema } from "./authority-expansion.js";
import { PolicyDecisionSchema, ResolvedRuleProvenanceSchema } from "./policy-decision.js";
import {
  type ReasonCode,
  sortedUniqueIntegrityEventCodes,
  sortedUniquePathEvidenceCodes,
} from "./reason-codes.js";

const isoTimestamp = z.iso.datetime({ offset: true, precision: 0 });

function sortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || (values[index - 1] ?? "") < value);
}

const nonEmptySortedUniquePathArray = sortedUniquePathArray.refine(
  (paths) => paths.length > 0,
  // Step 8 refuses a finding whose paths do not map to the contribution, so a
  // reference with no path is a state the evaluator cannot produce. The
  // persisted schema must not re-admit it.
  { message: "must not be empty: a finding reference with no path is unattributable" },
);

const nonEmptySortedUniqueStrings = z
  .array(nonBlankString)
  .refine(sortedUnique, { message: "must be sorted ascending and contain no duplicates" })
  .refine((values) => values.length > 0, { message: "must not be empty" });

// =============================================================================
// Capability timing and enforcement effect: LITERALS, not the enums
// =============================================================================

/**
 * When the surface that produced this event could have acted.
 *
 * `post_write` is the only value 0.9 can truthfully emit, because no 0.9
 * surface gates a write before it happens. A literal rather than an enum, so
 * the persisted schema cannot accept a timing no producer can deliver. 0.10
 * owns pre-write capability and widens this with the surface that delivers it,
 * which is backward compatible precisely because no user input populates it.
 */
export const EVENT_CAPABILITY_TIMING = "post_write" as const;

/**
 * What actually happened as a result.
 *
 * Also a literal, and for the same reason. `EnforcementEffectSchema` in
 * `policy-decision.ts` carries a second member, `refused_at_next_boundary`,
 * which has NO 0.9 producer: no policy decision drives an exit code, and
 * attributing the existing risk gate's exit 2 to a policy decision would be a
 * false claim about what caused it. That enum stays internal and
 * forward-looking; this persisted schema admits one value.
 *
 * Both fields sit on EVERY event, including the outcomes that are not
 * decisions, because they are facts about the OBSERVATION rather than about the
 * decision: a budget violation was also detected after the write, and nothing
 * was prevented.
 */
export const EVENT_ENFORCEMENT_EFFECT = "detected_after_write" as const;

// =============================================================================
// Evidence
// =============================================================================

export const FindingEligibilitySchema = z.enum(["authoritative_policy_eligible", "context_only"]);
export type FindingEligibility = z.infer<typeof FindingEligibilitySchema>;

/**
 * One raw finding, referenced by its canonical pre-identity key.
 *
 * `affected_paths` is the finding's COMPLETE path set, not a per-group
 * projection, because the pair is an identity: truncating it would name a
 * different finding. A finding spanning two groups therefore appears once, with
 * both group ids in `attributed_change_group_ids`.
 *
 * `eligibility` is what makes obligation 6 of the policy contract satisfiable
 * from the artifact alone: a context-only finding is NAMED as excluded rather
 * than silently absent.
 */
export const EventFindingSchema = z.strictObject({
  rule_id: nonBlankString,
  affected_paths: nonEmptySortedUniquePathArray,
  eligibility: FindingEligibilitySchema,
  /** Non-empty: an unattributed finding is a typed evaluator failure, not a row. */
  attributed_change_group_ids: nonEmptySortedUniqueStrings,
});
export type EventFinding = z.infer<typeof EventFindingSchema>;

/**
 * One alias of a change group, with what the scope said about it.
 *
 * The group's CLASSIFICATION is deliberately not stored. It is a total function
 * of these codes, computed by `classificationFromPathCodes`, which owns that
 * mapping; storing it here would be a second serialization of one fact. With no
 * bound scope there are no codes, which is the honest representation of
 * "nothing classified it".
 *
 * M 0.9.0 step 12 narrowed `reason_codes` from the whole registry to the six
 * codes whose carrier is a path. Before that a schema-valid report could put a
 * budget code, a rule-match code or an expansion outcome on an individual
 * alias, and no consumer could explain what it meant.
 */
export const PathEvidenceSchema = z.strictObject({
  path: nonBlankString,
  reason_codes: sortedUniquePathEvidenceCodes,
});
export type PathEvidence = z.infer<typeof PathEvidenceSchema>;

export const GroupEvidenceSchema = z.strictObject({
  change_group_id: nonBlankString,
  /** Every alias of the group. Non-empty: a group exists because an entry names it. */
  paths: z
    .array(PathEvidenceSchema)
    .refine((paths) => paths.length > 0, { message: "a change group has at least one path" })
    .refine((paths) => sortedUnique(paths.map((p) => p.path)), {
      message: "paths must be sorted by path ascending with no duplicates",
    }),
  /**
   * The expansion sequence of the `ALLOW_ONCE` application that waived this
   * group, when one did.
   *
   * M 0.9.0 step 10b. It exists so a cleared recovery candidate is never
   * unexplained: the codes above still say the authority faulted this group,
   * and `scope_violation_candidate` on the evaluator's result is nonetheless
   * `false`. Those answer two different questions, and this names the record
   * that separates them.
   *
   * It does NOT mean the classification changed, and it does not override an
   * independently matched project-policy decision. See
   * `AllowOnceBindingSchema`.
   *
   * The enclosing report refines this against its own
   * `authority_evaluation_binding.applied_authority_events`, because the event
   * alone cannot see that list.
   */
  waived_by_sequence: z.int().positive().optional(),
});
export type GroupEvidence = z.infer<typeof GroupEvidenceSchema>;

/**
 * The codes that mean the AUTHORITY faulted a path.
 *
 * Classification is deliberately not stored (see `PathEvidenceSchema`), so this
 * is how a stored report answers "did the authority fault this group". Derived
 * from the four codes that map to `protected`, to `outside_scope`, or to a
 * deletion-denied path.
 */
export const VIOLATION_IMPLYING_CODES: readonly ReasonCode[] = [
  "scope.deletion_denied_path",
  "scope.path_denied",
  "scope.path_outside_declared_scope",
  "scope.path_protected",
];

/**
 * The `scope.*` codes that do NOT imply a violation, listed explicitly.
 *
 * Exported so a test can assert the two lists PARTITION the `scope.*` namespace
 * exactly. Without that, a reason code added to the registry later would
 * silently fall outside `VIOLATION_IMPLYING_CODES` and a waiver check would
 * quietly stop recognising it. Same discipline as the reason-code registry's own
 * coverage partition.
 */
export const VIOLATION_NEUTRAL_SCOPE_CODES: readonly ReasonCode[] = [
  "scope.budget_change_groups_exceeded",
  "scope.budget_files_exceeded",
  "scope.deletion_limit_exceeded",
  "scope.path_unclassified",
  "scope.path_within_declared_scope",
];

/**
 * Whether a stored group's own codes say the authority faulted it.
 *
 * ONE derivation, used by the `ALLOW_ONCE` writer to check that every group it
 * waives was actually faulted by the report it cites, and by the report schema
 * to refuse a waiver on a group the authority never faulted. A second
 * derivation elsewhere could disagree with this one, which is why there is not
 * one.
 *
 * Distinct from `scope_violation_candidate` on the evaluator's result, which is
 * this fact MINUS a verified waiver. This function never consults a waiver: it
 * answers what the authority said, and that answer does not change when a human
 * waives recovery for the group.
 */
export function authorityViolationCandidacy(group: GroupEvidence): boolean {
  return group.paths.some((path) =>
    path.reason_codes.some((code) => VIOLATION_IMPLYING_CODES.includes(code)),
  );
}

// =============================================================================
// Subject and outcome
// =============================================================================

export const EventSubjectSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("change_groups"),
    groups: z
      .array(GroupEvidenceSchema)
      .refine((groups) => groups.length > 0, { message: "must name at least one change group" })
      .refine((groups) => sortedUnique(groups.map((g) => g.change_group_id)), {
        message: "groups must be sorted by change_group_id ascending with no duplicates",
      }),
  }),
  z.strictObject({
    kind: z.literal("authority_budget"),
    constraint: z.enum(["max_files", "max_change_groups", "max_deletions"]),
    limit: z.int().nonnegative(),
    actual: z.int().nonnegative(),
    /**
     * The groups whose entries counted toward the exceeded budget.
     *
     * Attribution WITHOUT blame: for `max_files` every group contributed, and
     * naming them all is the honest statement rather than labelling whichever
     * group canonical order happened to put last. These ids are NOT part of the
     * change-group partition below, because this event decides nothing about
     * them.
     */
    contributing_change_group_ids: nonEmptySortedUniqueStrings,
  }),
]);
export type EventSubject = z.infer<typeof EventSubjectSchema>;

export const EventOutcomeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("decided"),
    decision: PolicyDecisionSchema,
    /**
     * The rule that decided, cited in full.
     *
     * `ResolvedRuleProvenance` directly rather than `DecisionSourceSchema`:
     * that union carries a `user` arm which has no producer at this level, and
     * admitting it would be exactly the vocabulary-without-a-producer shape
     * this release keeps deleting. It also keeps that union expansion-only, so
     * the unsound policy-rule-for-scope-requests question stays where the
     * policy contract already assigns it.
     */
    rule: ResolvedRuleProvenanceSchema,
  }),
  z.strictObject({
    kind: z.literal("unresolved_authority"),
    /** Rules that could not be evaluated and could have governed. */
    undetermined_by: nonEmptySortedUniqueStrings,
  }),
  z.strictObject({ kind: z.literal("no_matching_rule") }),
  z.strictObject({ kind: z.literal("no_policy_configured") }),
  z.strictObject({ kind: z.literal("not_decidable_by_rule") }),
]);
export type EventOutcome = z.infer<typeof EventOutcomeSchema>;

export type EventSubjectKind = EventSubject["kind"];
export type EventOutcomeKind = EventOutcome["kind"];

/**
 * Which outcomes each subject may carry, as an exhaustive table.
 *
 * Exported so a test asserts the full cross product rather than the cells
 * someone remembered, the same shape as `EXPANSION_DECISION_CELLS`. A producer
 * that avoids an impossible combination is not the same as a schema that
 * refuses one, and the schema is what a programmatic writer meets.
 */
export interface SubjectOutcomeCell {
  readonly subject_kind: EventSubjectKind;
  readonly outcome_kind: EventOutcomeKind;
  readonly permitted: boolean;
}

export const SUBJECT_OUTCOME_CELLS: readonly SubjectOutcomeCell[] = [
  { subject_kind: "change_groups", outcome_kind: "decided", permitted: true },
  { subject_kind: "change_groups", outcome_kind: "unresolved_authority", permitted: true },
  { subject_kind: "change_groups", outcome_kind: "no_matching_rule", permitted: true },
  { subject_kind: "change_groups", outcome_kind: "no_policy_configured", permitted: true },
  { subject_kind: "change_groups", outcome_kind: "not_decidable_by_rule", permitted: false },
  { subject_kind: "authority_budget", outcome_kind: "decided", permitted: false },
  { subject_kind: "authority_budget", outcome_kind: "unresolved_authority", permitted: false },
  { subject_kind: "authority_budget", outcome_kind: "no_matching_rule", permitted: false },
  { subject_kind: "authority_budget", outcome_kind: "no_policy_configured", permitted: false },
  { subject_kind: "authority_budget", outcome_kind: "not_decidable_by_rule", permitted: true },
];

/** Whether this subject may carry this outcome. */
export function subjectPermitsOutcome(
  subjectKind: EventSubjectKind,
  outcomeKind: EventOutcomeKind,
): boolean {
  return (
    SUBJECT_OUTCOME_CELLS.find(
      (cell) => cell.subject_kind === subjectKind && cell.outcome_kind === outcomeKind,
    )?.permitted === true
  );
}

// =============================================================================
// The event
// =============================================================================

const INTEGRITY_EVENT_SHAPE = {
  /** Equal to the enclosing report's id. Refined on the wrapper. */
  report_id: nonBlankString,
  /** Equal to the enclosing report's binding. Refined on the wrapper. */
  source_contribution_sha256: z.hash("sha256"),
  /** The authority this event was judged against. One value per report. */
  initial_authority_digest: sha256ObjectRef,
  /**
   * The scope actually in force when this event was produced: the initial
   * contract folded with every applied expansion.
   *
   * M 0.9.0 step 10b. Absent exactly when the bound authority declares no
   * scope, so presence here matches `AuthoritySnapshot.scope`. Equal to the
   * initial scope digest on a session that never expanded.
   *
   * Copied onto the event, like `initial_authority_digest`, because an event is
   * designed to be extracted and consumed alone. The list of APPLIED EVENTS is
   * deliberately NOT copied here: it lives once on the enclosing report's
   * `authority_evaluation_binding`, because a chain may hold thousands of
   * records and repeating that list per event would be pure amplification. An
   * adapter extracting one event extracts the binding alongside it as the
   * envelope.
   */
  governing_scope_digest: sha256ObjectRef.optional(),
  /**
   * Equal to the enclosing report's `written_at`, refined on the wrapper.
   *
   * Named for what it is: `unresolved_authority`, `no_matching_rule`,
   * `no_policy_configured` and `not_decidable_by_rule` are not decisions, so
   * `decided_at` would be false on four arms out of five. One resolved
   * timestamp per run, the same discipline that makes `authorized_at` exactly
   * equal `started_at` rather than approximately.
   */
  evaluated_at: isoTimestamp,
  capability_timing: z.literal(EVENT_CAPABILITY_TIMING),
  enforcement_effect: z.literal(EVENT_ENFORCEMENT_EFFECT),
  /**
   * MAY be empty. See `sortedUniqueReasonCodes` for the measured case that
   * reaches empty, and for why this is not refined per outcome.
   *
   * M 0.9.0 step 12 narrowed this to `INTEGRITY_EVENT_REASON_CODES`, the union
   * of the path codes and the event-only ones. An expansion outcome belongs to
   * a decision record in another artifact family and was never meaningful here.
   */
  reason_codes: sortedUniqueIntegrityEventCodes,
  subject: EventSubjectSchema,
  outcome: EventOutcomeSchema,
  /** Each raw finding once, with its eligibility and the groups it reached. */
  findings: z
    .array(EventFindingSchema)
    .refine(
      (findings) =>
        sortedUnique(findings.map((f) => JSON.stringify([f.rule_id, f.affected_paths]))),
      {
        message:
          "findings must be sorted by (rule_id, affected_paths) ascending with no duplicate identity",
      },
    ),
} as const;

export const IntegrityEventSchema = z
  .strictObject(INTEGRITY_EVENT_SHAPE)
  .refine((e) => subjectPermitsOutcome(e.subject.kind, e.outcome.kind), {
    message: "this subject may not carry this outcome: see SUBJECT_OUTCOME_CELLS",
    path: ["outcome"],
  })
  .refine(
    (e) => {
      if (e.subject.kind !== "change_groups") return e.findings.length === 0;
      const known = new Set(e.subject.groups.map((g) => g.change_group_id));
      return e.findings.every((f) => f.attributed_change_group_ids.every((id) => known.has(id)));
    },
    {
      message:
        "every attributed change group must be one this event carries, and a budget event carries no findings",
      path: ["findings"],
    },
  )
  .refine(
    (e) =>
      e.subject.kind !== "change_groups" ||
      e.subject.groups.every(
        (group) => group.waived_by_sequence === undefined || authorityViolationCandidacy(group),
      ),
    {
      // Waiving a group the authority never faulted waives nothing, so the
      // record would be a claim with no subject.
      message:
        "a group carrying waived_by_sequence must carry at least one violation-implying reason code",
      path: ["subject", "groups"],
    },
  );
export type IntegrityEvent = z.infer<typeof IntegrityEventSchema>;

/** Top-level event keys, derived for the coverage invariant. */
export const INTEGRITY_EVENT_KEYS: readonly string[] = Object.keys(INTEGRITY_EVENT_SHAPE).sort();

/**
 * Every event a report carries.
 *
 * `[]` means authority WAS evaluated and had no subjects, which an empty
 * contribution reaches. ABSENCE means no bound authority or no evaluation.
 * Both states are load-bearing and neither may stand for a failure: an
 * evaluator or producer refusal aborts the report instead, because encoding it
 * here would overwrite a meaning that already exists.
 */
export const IntegrityEventsSchema = z.array(IntegrityEventSchema);
export type IntegrityEvents = z.infer<typeof IntegrityEventsSchema>;

// =============================================================================
// The report-level authority binding
// =============================================================================

/**
 * One applied authority event, by POSITION, CONTENTS AND MODE.
 *
 * M 0.9.0 step 10b. A sequence number identifies a position, not what is in it,
 * so a list of sequences could not detect that a record at a known position had
 * been replaced. The digest supplies the contents, and the sequence is what
 * lets `GroupEvidence.waived_by_sequence` be checked against this list.
 *
 * ## Why `application` is stored and not inferred (M 0.9.0 step 12)
 *
 * This list holds applied EXPANSIONS and applied WAIVERS together, because both
 * move what an evaluation is judged against and either can make a report stale.
 * With only a sequence and a digest, a reader could not tell the two apart, so
 * a report could not state that the declared scope was widened at all.
 *
 * Subtracting the waivers was not an available workaround. Waivers surface only
 * through `GroupEvidence.waived_by_sequence`, and an `ALLOW_ONCE` that waived
 * groups absent from THIS report leaves no trace in it, so the cited sequences
 * are a lower bound. `length - waivers` would therefore have overstated the
 * widening count on a real artifact.
 *
 * Reuses `ExpansionApplicationSchema` rather than adding a parallel enum: this
 * is the same vocabulary the application record itself carries, and a second
 * spelling of it could drift. The digest already covers the mode, so this field
 * adds no integrity guarantee; what it adds is the ability to READ the mode
 * without holding the chain.
 */
export const AppliedAuthorityEventSchema = z.strictObject({
  sequence: z.int().positive(),
  event_digest: sha256ObjectRef,
  application: ExpansionApplicationSchema,
});
export type AppliedAuthorityEvent = z.infer<typeof AppliedAuthorityEventSchema>;

/**
 * What authority a report's evaluation was produced under, stated ONCE.
 *
 * ## Why this exists at wrapper level and not only on the events
 *
 * `integrity_events: []` is a valid, reachable state: authority WAS evaluated
 * and had no subjects. With the governing scope and the applied-event list
 * carried only on individual events, that state would lose both, and a report
 * saying "evaluated, nothing to report" would be unable to say what it was
 * evaluated against. So the binding is required whenever `integrity_events` is
 * present, including when it is empty.
 *
 * ## Exactly three states, one spelling each
 *
 *   - no bound authority: binding ABSENT and events ABSENT;
 *   - evaluated with no subjects: binding PRESENT and events `[]`;
 *   - evaluated with subjects: binding PRESENT and events non-empty.
 *
 * The enclosing report enforces the biconditional, so a fourth state is
 * unrepresentable rather than merely unwritten.
 */
export const AuthorityEvaluationBindingSchema = z.strictObject({
  /** The session-start authority. Every event copies it. */
  initial_authority_digest: sha256ObjectRef,
  /**
   * The folded scope in force. Absent exactly when the authority declares no
   * scope, matching every event's copy.
   */
  governing_scope_digest: sha256ObjectRef.optional(),
  /**
   * Every applied expansion and waiver that affected this evaluation.
   *
   * Sorted by sequence, with unique sequences and unique digests. Requests and
   * denials are ABSENT by construction: neither changes what an evaluation is
   * judged against, so neither can make a report stale. An applied expansion or
   * waiver can, which is what `reportAuthorityStaleness` compares.
   *
   * `[]` is the common case: a session that never expanded.
   */
  applied_authority_events: z
    .array(AppliedAuthorityEventSchema)
    .refine(
      (events) =>
        events.every(
          (event, index) => index === 0 || event.sequence > (events[index - 1]?.sequence ?? 0),
        ),
      { message: "must be sorted by sequence ascending with no duplicate sequence" },
    )
    .refine((events) => new Set(events.map((e) => e.event_digest)).size === events.length, {
      message: "must contain no duplicate event_digest",
    }),
});
export type AuthorityEvaluationBinding = z.infer<typeof AuthorityEvaluationBindingSchema>;
