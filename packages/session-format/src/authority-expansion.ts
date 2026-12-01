// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Scope expansion, as FOUR separate chained events.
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
// Why four events and not one record
// =============================================================================
//
// An earlier draft bundled request, decision, approval and application into one
// record with an optional approval field. That shape cannot represent a
// `REQUIRE_APPROVAL` decision while the human has not answered yet, which is
// the single most important state in the whole flow. It also reintroduced the
// ambiguous-absence problem that the 0.8 selection discriminants exist to
// remove: a missing approval could mean "not required" or "not yet given".
//
// So each event is its own record with its own sequence number and its own
// predecessor digest. A pending approval is now simply a chain whose last event
// is a `REQUIRE_APPROVAL` decision, and an interrupted application is a chain
// whose last event is an approval.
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
import { PolicyDecisionSchema, ResolvedRuleProvenanceSchema } from "./policy-decision.js";
import type { ReasonCode } from "./reason-codes.js";
import { EXPANSION_OUTCOME_CODES, nonEmptySortedUniqueReasonCodes } from "./reason-codes.js";
import { persistedFreeText, SessionScopeContractSchema } from "./scope-contract.js";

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
 * Who asked for an expansion. DESCRIPTIVE AND NOT AUTHENTICATED.
 *
 * Nothing verifies that an agent calling itself `claude` is that agent. This
 * field exists so a human reading session history can see where a request came
 * from, and it carries NO authority. A later surface must not read it as
 * provenance; `ResolvedRuleProvenance` is provenance.
 *
 * M 0.9.0 step 7 moved and renamed this out of `scope-contract.ts`. The
 * initial-scope proposal it was named for no longer exists, and
 * `RequestEventSchema` below is its only consumer, so the name now says what it
 * describes and it lives in the module that uses it.
 */
export const ExpansionRequestSourceSchema = z.strictObject({
  kind: z.enum(["agent", "integration"]),
  id: persistedFreeText,
});
export type ExpansionRequestSource = z.infer<typeof ExpansionRequestSourceSchema>;

// =============================================================================
// Decision source
// =============================================================================

/**
 * Who decided.
 *
 * A discriminated union rather than an optional rule field, so "no rule" is
 * never ambiguous between "a human decided" and "the rule was not recorded".
 */
export const DecisionSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("policy_rule"), rule: ResolvedRuleProvenanceSchema }),
  z.strictObject({ kind: z.literal("user") }),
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
 * All eight cells of source times decision, each either permitted with the one
 * code it requires or explicitly forbidden.
 *
 * Exported so a test can assert exhaustive coverage of the cross product rather
 * than spot-checking the cases someone remembered.
 *
 * A USER may only ALLOW or DENY. A human answering an expansion request either
 * permits it or does not; `WARN` and `REQUIRE_APPROVAL` are policy outcomes,
 * and a human emitting `REQUIRE_APPROVAL` would be requesting approval from
 * themselves.
 */
export const EXPANSION_DECISION_CELLS: readonly ExpansionDecisionCell[] = [
  { source_kind: "policy_rule", decision: "ALLOW", required_code: "expansion.policy_allowed" },
  { source_kind: "policy_rule", decision: "WARN", required_code: "expansion.policy_allowed" },
  {
    source_kind: "policy_rule",
    decision: "REQUIRE_APPROVAL",
    required_code: "expansion.approval_required",
  },
  { source_kind: "policy_rule", decision: "DENY", required_code: "expansion.policy_denied" },
  { source_kind: "user", decision: "ALLOW", required_code: "expansion.user_approved" },
  { source_kind: "user", decision: "WARN", required_code: null },
  { source_kind: "user", decision: "REQUIRE_APPROVAL", required_code: null },
  { source_kind: "user", decision: "DENY", required_code: "expansion.user_refused" },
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
// The four events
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
});

const ApprovalEventSchema = z.strictObject({
  kind: z.literal("approval"),
  decision_digest: sha256ObjectRef,
  responded_at: isoTimestamp,
  /**
   * The evidence itself. There are deliberately NO reason codes on this event:
   * `reasonCodesForApproval` derives them, so there is no second stored copy to
   * disagree with the outcome.
   */
  outcome: z.enum(["granted", "refused"]),
});

const ApplicationEventSchema = z.strictObject({
  kind: z.literal("application"),
  decision_digest: sha256ObjectRef,
  /**
   * Present IFF the referenced decision was `REQUIRE_APPROVAL`. That coupling
   * needs the referenced decision, so it is enforced by the chain validator
   * rather than here.
   */
  approval_digest: sha256ObjectRef.optional(),
  applied_at: isoTimestamp,
  application: ExpansionApplicationSchema,
  resulting_effective_scope_digest: sha256ObjectRef,
});

export const ExpansionEventSchema = z.discriminatedUnion("kind", [
  RequestEventSchema,
  DecisionEventSchema,
  ApprovalEventSchema,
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
  );
export type AuthorityExpansionEvent = z.infer<typeof AuthorityExpansionEventSchema>;

/** Top-level envelope keys, derived for the digest-coverage invariant. */
export const AUTHORITY_EXPANSION_EVENT_KEYS: readonly string[] = Object.keys(
  AUTHORITY_EXPANSION_EVENT_SHAPE,
).sort();
