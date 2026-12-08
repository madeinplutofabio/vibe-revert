// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Scope expansion, as THREE separate chained events.
//
// M 0.9.0 step 0B.
//
// =============================================================================
// PROVISIONAL FOR THE 0.9 BETA SERIES
// =============================================================================
//
// See `scope-contract.ts`. A vocabulary revision bumps every affected persisted
// artifact family, each with its own any-version reader and migration note, and
// may affect more than one constant.
//
// =============================================================================
// Why separate events and not one record
// =============================================================================
//
// An earlier draft bundled the whole operation into one record with an optional
// approval field. That shape could not represent a request nobody has answered
// yet, which is the single most important state in the flow, and it
// reintroduced the ambiguous-absence problem the 0.8 selection discriminants
// exist to remove.
//
// So each event is its own record with its own sequence number and its own
// predecessor digest. A PENDING request is simply a chain whose last event is a
// request, and an interrupted application is a chain whose last event is a
// decision.
//
// M 0.9.0 step 10a reduced this from four events to three. The approval record
// existed to answer a `REQUIRE_APPROVAL` decision, which only a policy source
// could produce, and that source was unsound. See `DecisionSourceSchema`.
//
// =============================================================================
// Why the request carries a COMPLETE proposed contract
// =============================================================================
//
// A path-only request cannot express a budget or a dependency relaxation, and
// both are first-class scope constraints. Carrying a patch instead would mean
// inventing patch semantics now, with no evaluator to test them against.
//
// So the request carries the whole proposed contract plus
// `base_effective_scope_digest`, the effective scope it was computed against.
// Step 10 compares proposed against base and enforces permitted relaxation, and
// the base digest is what makes a STALE request detectable: if another expansion
// landed first, the base no longer matches and the request cannot be applied.
//
// =============================================================================
// Timestamps are DESCRIPTIVE. Sequence and digests establish order
// =============================================================================
//
// Nothing here or in `expansion-chain.ts` compares timestamps to decide
// validity. A chain whose `decided_at` precedes its `requested_at`, or whose
// clock moved backward between two events, is VALID when sequence numbers and
// predecessor digests agree. The alternative turns an NTP correction into an
// authority failure, which would be a worse outcome than a confusing timeline.

import { z } from "zod";
import { nonBlankString, SESSION_ID_REGEX, sha256ObjectRef } from "./atoms.js";
import { PolicyDecisionSchema } from "./policy-decision.js";
import type { ReasonCode } from "./reason-codes.js";
import { EXPANSION_OUTCOME_CODES, nonEmptySortedUniqueReasonCodes } from "./reason-codes.js";
import {
  nonEmptySortedUniqueStringArray,
  persistedFreeText,
  SessionScopeContractSchema,
} from "./scope-contract.js";

/**
 * Independent schema version for the authority-expansion artifact family.
 *
 * A NEW family, so it starts at `1.0` and needs no any-version reader: nothing
 * older ever wrote one. The eighth schema-version constant in the repository;
 * `docs/session-format.md` carries its row, enforced by
 * `session-format-docs.test.ts`.
 */
export const AUTHORITY_EXPANSION_SCHEMA_VERSION = "1.0" as const;
export type AuthorityExpansionSchemaVersion = typeof AUTHORITY_EXPANSION_SCHEMA_VERSION;

const isoTimestamp = z.iso.datetime({ offset: true, precision: 0 });

// =============================================================================
// Application: what a permitted expansion DOES
// =============================================================================

/**
 * How a permitted expansion applies. Separate from the decision, per locked
 * decision 5.
 *
 * `ALLOW_ONCE` authorizes one bound request and leaves later effective scope
 * unchanged: the fold skips it. `EXPAND_SESSION_SCOPE` moves the effective
 * scope for the rest of the session.
 */
export const ExpansionApplicationSchema = z.enum(["ALLOW_ONCE", "EXPAND_SESSION_SCOPE"]);
export type ExpansionApplication = z.infer<typeof ExpansionApplicationSchema>;

// =============================================================================
// Request source
// =============================================================================

/**
 * Which CHANNEL captured the request. DESCRIPTIVE AND NOT AUTHENTICATED.
 *
 * Nothing authenticates whoever invoked the command, so this carries NO
 * authority. A later surface must not read it as provenance;
 * `ResolvedRuleProvenance` is provenance.
 *
 * ## The `agent` and `integration` arms are gone
 *
 * M 0.9.0 step 10b. They carried a free-text `id` and had NO PRODUCER: the CLI
 * is the only thing that writes a request, and an arm nothing can write is
 * vocabulary without a producer, which this milestone has already deleted four
 * times. The `id` field went with them, because `cli` has nothing to identify:
 * the channel IS the whole statement.
 *
 * The discriminant stays with one member for the same reason
 * `DecisionSourceSchema` keeps its: a later authenticated channel, or a genuine
 * integration surface that can actually write one, arrives as an additive arm
 * with the version bump that implies.
 *
 * M 0.9.0 step 7 moved and renamed this out of `scope-contract.ts`. The
 * initial-scope proposal it was named for no longer exists, and
 * `RequestEventSchema` below is its only consumer.
 */
export const ExpansionRequestSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cli") }),
]);
export type ExpansionRequestSource = z.infer<typeof ExpansionRequestSourceSchema>;

// =============================================================================
// Decision source
// =============================================================================

/**
 * Which CHANNEL captured the decision.
 *
 * ## The `policy_rule` arm is gone, and that closed a real hole
 *
 * M 0.9.0 step 10a. It carried a `ResolvedRuleProvenance`, and
 * `expansion-chain.ts` recorded that step 10 owed it a check that the cited
 * rule was present in the bound snapshot. That check was necessary and NOT
 * sufficient, exactly as the initial-scope acceptance arm's was: no predicate
 * in the project-policy vocabulary describes a PROPOSED CONTRACT. Every one of
 * them describes a CHANGE, and the natural reading, whether a proposed pattern
 * falls inside a rule's pattern, needs glob containment, which step 7
 * established is decidable in principle and deliberately not implemented.
 * String comparison or sample matching would be unsound.
 *
 * A CONFIGURED DEFAULT was considered as a replacement and rejected on the
 * stronger objection: with no constraints on what a request may propose, an
 * unconditional `ALLOW` default would authorize whatever contract the requester
 * wrote, which is a blank cheque. Its only other capability, automatic denial,
 * is redundant, because an undecided request cannot be applied and the flow
 * therefore already fails closed.
 *
 * ## Why `cli` and not `user`
 *
 * It names the channel that captured the decision, not the person. Nothing
 * authenticates whoever invoked the command, and an agent with shell access can
 * invoke it, so a `user` arm would claim human provenance the record cannot
 * support. The same discipline `SessionIntent.channel` already follows.
 *
 * The discriminant stays even with one member, so a later authenticated
 * approval channel, a proposal-policy vocabulary with sound contract
 * comparison, or a configured default with an EXPLICIT permitted expansion
 * envelope arrives as an additive arm with the version bump that implies.
 */
export const DecisionSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cli") }),
]);
export type DecisionSource = z.infer<typeof DecisionSourceSchema>;

// =============================================================================
// The source-and-decision coupling, as an exhaustive table
// =============================================================================

export interface ExpansionDecisionCell {
  readonly source_kind: DecisionSource["kind"];
  readonly decision: z.infer<typeof PolicyDecisionSchema>;
  /** The one expansion-outcome code this cell requires, or null if forbidden. */
  readonly required_code: ReasonCode | null;
}

/**
 * All four cells of source times decision, each either permitted with the one
 * code it requires or explicitly forbidden.
 *
 * Exported so a test can assert exhaustive coverage of the cross product rather
 * than spot-checking the cases someone remembered.
 *
 * A CLI-captured decision may only ALLOW or DENY. Whoever answers an expansion
 * request either permits it or does not. `WARN` and `REQUIRE_APPROVAL` are
 * outcomes a POLICY produces about a change, and with no sound policy source
 * for an expansion neither has a producer here: `REQUIRE_APPROVAL` in
 * particular would mean the answerer requesting approval from themselves, and
 * the state it was meant to represent is already a request with no decision.
 *
 * M 0.9.0 step 10a shrank this from eight cells to four with the `policy_rule`
 * source. See `DecisionSourceSchema`.
 */
export const EXPANSION_DECISION_CELLS: readonly ExpansionDecisionCell[] = [
  { source_kind: "cli", decision: "ALLOW", required_code: "expansion.cli_allowed" },
  { source_kind: "cli", decision: "WARN", required_code: null },
  { source_kind: "cli", decision: "REQUIRE_APPROVAL", required_code: null },
  { source_kind: "cli", decision: "DENY", required_code: "expansion.cli_denied" },
];

/** The code a cell requires, or null when the cell is forbidden entirely. */
export function requiredExpansionCode(
  sourceKind: DecisionSource["kind"],
  decision: z.infer<typeof PolicyDecisionSchema>,
): ReasonCode | null {
  const cell = EXPANSION_DECISION_CELLS.find(
    (c) => c.source_kind === sourceKind && c.decision === decision,
  );
  return cell === undefined ? null : cell.required_code;
}

// =============================================================================
// What a permitted expansion will do, in full
// =============================================================================

/**
 * What a one-time allowance actually permits.
 *
 * M 0.9.0 step 10a, and it closes a hole the earlier shape had: `ALLOW_ONCE`
 * was specified only by what it does NOT do, leave the later effective scope
 * unchanged, which never said what received the allowance. A reader could not
 * tell which changes had been waived.
 *
 * So it names them: the contribution it was granted against, and the exact
 * change groups within it. Those identities exist ONLY in a contribution, which
 * is written at `viberevert end`, so this binding is also what makes
 * `ALLOW_ONCE` a POST-SESSION waiver rather than a mid-session one. A
 * mid-session request has no groups to name, and is therefore applicable only
 * as `EXPAND_SESSION_SCOPE`.
 *
 * That is the useful reading rather than a concession. The agent left the
 * declared scope, the evaluation named exactly which groups did it, and this
 * waives those groups once without widening the envelope for anything else.
 *
 * ## What it does NOT do
 *
 * `ALLOW_ONCE` waives the scope-violation recovery candidate for the named
 * groups. It does not alter their classification and does not override an
 * independently matched project-policy decision. The groups keep their path
 * reason codes, `authorityViolationCandidacy` over those codes still answers
 * true, and a policy rule matching the retained classification may still
 * produce `DENY`. Only `scope_violation_candidate` clears, and
 * `GroupEvidence.waived_by_sequence` is what keeps that `false` from ever being
 * unexplained. Stated here rather than only in the docs so "allow once" cannot
 * later be read as a general policy override.
 */
export const AllowOnceBindingSchema = z.strictObject({
  /**
   * The exact evaluation whoever ran the command reviewed.
   *
   * Without it the waiver would name groups without naming the analysis that
   * identified them, so a reviewer could not reconstruct what they had in front
   * of them. The operation that writes one verifies that this report belongs to
   * the same session and the same initial authority, that its contribution
   * digest matches the one below, and that every named group appears in it.
   */
  report_id: nonBlankString,
  /**
   * The PRESERVED bytes of that report, in the object store.
   *
   * M 0.9.0 step 10b. `report_id` alone could not survive: a session-bound
   * report lives at one path that every later `check` overwrites, so citing it
   * by id would leave the approval evidence pointing at a file known to be
   * replaced. The operation stores the exact verified bytes before publishing,
   * and `getObject` rehashes on every read, so the evidence is re-verifiable
   * permanently rather than at write time only.
   *
   * This is a LIVE OBJECT REFERENCE. There is no pruner, collector or exporter
   * in the repository today; when one arrives it must treat this as a root. See
   * the note in `@viberevert/core`'s `object-store.ts`.
   */
  source_report_sha256: z.hash("sha256"),
  /** The contribution these groups belong to, by its persisted-byte digest. */
  source_contribution_sha256: z.hash("sha256"),
  /** The exact change groups the allowance covers. */
  change_group_ids: nonEmptySortedUniqueStringArray,
});
export type AllowOnceBinding = z.infer<typeof AllowOnceBindingSchema>;

/**
 * The COMPLETE thing a permitted expansion will do, recorded on the decision.
 *
 * M 0.9.0 step 10b. Not merely the mode, and that distinction is load-bearing.
 *
 * Deriving the mode from session state at application time was unsafe across a
 * retry: a decision taken while the session was active, a crash, then
 * `viberevert end`, and the retry would derive `ALLOW_ONCE` for a decision that
 * said `EXPAND_SESSION_SCOPE`. The lock does not help, because a crash releases
 * it. Only a recorded value survives.
 *
 * Recording the mode alone would have been only half a fix: the `ALLOW_ONCE`
 * binding names a report and a group set, and if those lived only on the
 * application then a crash after the decision would leave the retry rebuilding
 * them from the MUTABLE `report.json`, or asking the operator to remember the
 * groups again. So the whole intended application is here, and a retry
 * reconstructs the application entirely from the decision plus the preserved
 * object.
 *
 * `expansion-chain.ts` enforces that the application matches this exactly,
 * binding included, as `INTENDED_APPLICATION_MISMATCH`.
 */
export const IntendedApplicationSchema = z.discriminatedUnion("application", [
  z.strictObject({ application: z.literal("EXPAND_SESSION_SCOPE") }),
  z.strictObject({
    application: z.literal("ALLOW_ONCE"),
    allow_once: AllowOnceBindingSchema,
  }),
]);
export type IntendedApplication = z.infer<typeof IntendedApplicationSchema>;

// =============================================================================
// The three events
// =============================================================================

const RequestEventSchema = z.strictObject({
  kind: z.literal("request"),
  /** Descriptive, NOT authenticated. Carries no authority. */
  source: ExpansionRequestSourceSchema,
  requested_at: isoTimestamp,
  /** The effective scope this request was computed against. Staleness guard. */
  base_effective_scope_digest: sha256ObjectRef,
  /** The complete proposed contract, not a patch. */
  proposed_scope: SessionScopeContractSchema,
  /** Display only. Never a policy input, per principle 11's reasoning. */
  reason: persistedFreeText.optional(),
});

const DecisionEventSchema = z.strictObject({
  kind: z.literal("decision"),
  request_digest: sha256ObjectRef,
  decided_at: isoTimestamp,
  decision: PolicyDecisionSchema,
  /**
   * Plural, because one request can be refused for several reasons at once.
   * Exactly one `expansion.*` code, plus any amount of other evidence. The
   * coupling is enforced on the envelope below.
   */
  reason_codes: nonEmptySortedUniqueReasonCodes,
  source: DecisionSourceSchema,
  /**
   * Present IFF `decision` is `ALLOW`, enforced on the envelope below.
   *
   * A `DENY` is never applied, so an intended application on one would describe
   * something that cannot happen. See `IntendedApplicationSchema` for why this
   * carries the whole thing rather than only the mode.
   */
  intended_application: IntendedApplicationSchema.optional(),
});

const ApplicationEventSchema = z.strictObject({
  kind: z.literal("application"),
  decision_digest: sha256ObjectRef,
  applied_at: isoTimestamp,
  application: ExpansionApplicationSchema,
  /**
   * Present IFF `application` is `ALLOW_ONCE`, enforced on the envelope below.
   *
   * `EXPAND_SESSION_SCOPE` needs no binding: it moves the effective scope, and
   * the resulting digest below says what it moved to.
   */
  allow_once: AllowOnceBindingSchema.optional(),
  resulting_effective_scope_digest: sha256ObjectRef,
});

/**
 * THREE events, not four.
 *
 * M 0.9.0 step 10a removed the approval record with the `policy_rule` decision
 * source that was its only reason to exist. An approval answered a
 * `REQUIRE_APPROVAL` decision, which only a policy could produce, and with no
 * sound policy source the state it represented, a decision awaiting a human,
 * is simply A REQUEST WITH NO DECISION. The chain already represents that, so
 * keeping a separate record would have been a second spelling of one state.
 */
export const ExpansionEventSchema = z.discriminatedUnion("kind", [
  RequestEventSchema,
  DecisionEventSchema,
  ApplicationEventSchema,
]);
export type ExpansionEvent = z.infer<typeof ExpansionEventSchema>;

// =============================================================================
// The chained envelope
// =============================================================================

/**
 * One persisted authority-expansion event.
 *
 * The coupling refinements live on the envelope rather than inside the union
 * members because a refined object is not usable as a discriminated-union
 * member, and because the decision coupling needs all three of source, decision
 * and codes, which the decision member happens to carry together.
 */
const AUTHORITY_EXPANSION_EVENT_SHAPE = {
  schema_version: z.literal(AUTHORITY_EXPANSION_SCHEMA_VERSION),
  session_id: nonBlankString,
  /** 1-based. Gaps, duplicates and forks are the chain validator's refusals. */
  sequence: z.int().positive(),
  previous_event_digest: sha256ObjectRef.optional(),
  /** Binds this event to the session-start authority it was evaluated against. */
  initial_authority_digest: sha256ObjectRef,
  event: ExpansionEventSchema,
} as const;

export const AuthorityExpansionEventSchema = z
  .strictObject(AUTHORITY_EXPANSION_EVENT_SHAPE)
  .refine((e) => SESSION_ID_REGEX.test(e.session_id), {
    message: "session_id must be a sess_<26-char Crockford ULID>",
    path: ["session_id"],
  })
  .refine((e) => (e.sequence === 1) === (e.previous_event_digest === undefined), {
    message:
      "sequence 1 must have no previous_event_digest, and every later sequence must have one",
    path: ["previous_event_digest"],
  })
  .refine(
    (e) =>
      e.event.kind !== "decision" ||
      requiredExpansionCode(e.event.source.kind, e.event.decision) !== null,
    {
      message:
        "this decision source may not produce this decision: a user decision is ALLOW or DENY only",
      path: ["event", "decision"],
    },
  )
  .refine(
    (e) => {
      if (e.event.kind !== "decision") return true;
      const required = requiredExpansionCode(e.event.source.kind, e.event.decision);
      if (required === null) return true; // already reported by the refinement above
      const present = e.event.reason_codes.filter((code) => EXPANSION_OUTCOME_CODES.includes(code));
      // EXACTLY the required code, not merely including it. Two expansion-outcome
      // codes in one record would be contradictory evidence about one decision.
      return present.length === 1 && present[0] === required;
    },
    {
      message:
        "reason_codes must contain exactly the one expansion.* code this source and decision require, and no other expansion.* code",
      path: ["event", "reason_codes"],
    },
  )
  .refine(
    (e) =>
      e.event.kind !== "decision" ||
      (e.event.decision === "ALLOW") === (e.event.intended_application !== undefined),
    {
      // A permitted expansion that does not say what it will do cannot be
      // retried, and a refused one has nothing to do.
      message: "intended_application is required on an ALLOW decision and forbidden on any other",
      path: ["event", "intended_application"],
    },
  )
  .refine(
    (e) =>
      e.event.kind !== "application" ||
      e.event.application !== "ALLOW_ONCE" ||
      e.event.allow_once !== undefined,
    {
      // A one-time allowance that names nothing permits nothing identifiable.
      message: "an ALLOW_ONCE application must carry its allow_once binding",
      path: ["event", "allow_once"],
    },
  )
  .refine(
    (e) =>
      e.event.kind !== "application" ||
      e.event.application === "ALLOW_ONCE" ||
      e.event.allow_once === undefined,
    {
      // And the converse, so the binding cannot sit on an application it does not
      // describe: EXPAND_SESSION_SCOPE moves the envelope for everything.
      message: "allow_once is permitted only on an ALLOW_ONCE application",
      path: ["event", "allow_once"],
    },
  );
export type AuthorityExpansionEvent = z.infer<typeof AuthorityExpansionEventSchema>;

/** Top-level envelope keys, derived for the digest-coverage invariant. */
export const AUTHORITY_EXPANSION_EVENT_KEYS: readonly string[] = Object.keys(
  AUTHORITY_EXPANSION_EVENT_SHAPE,
).sort();
