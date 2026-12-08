// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Expansion-chain coherence: the couplings a single record cannot enforce.
//
// M 0.9.0 step 0B.
//
// =============================================================================
// Why this is here and not in step 10
// =============================================================================
//
// `AuthorityExpansionEventSchema` enforces everything visible from inside ONE
// record. It cannot enforce that an application references a decision that
// permitted it, because the application does not carry the decision. Leaving
// those couplings as prose would make "impossible states are prevented" an
// unproven claim, so they are a function with tests.
//
// This module is pure: no I/O, no clock, no storage. Step 10 owns persistence,
// the expansion-attempt marker, read-back verification, the effective-scope
// fold and the recovery path.
//
// =============================================================================
// INPUT ORDER IS IRRELEVANT
// =============================================================================
//
// Events are indexed by `sequence` before anything is validated. The chain is
// persisted as separate records, so a reader obtains them in whatever order the
// filesystem enumerated: directory order must never decide whether authority is
// valid. Faults are reported as `at_sequence`, never as an index into the input
// array, because an input index is meaningless to a reader holding a different
// permutation. A permutation test asserts every ordering of the same event set
// yields an identical result, failure reasons included.
//
// A duplicate sequence number is REFUSED during indexing rather than resolved
// by picking one, because choosing would make the effective scope depend on
// which copy won.
//
// =============================================================================
// TIMESTAMPS ARE NOT CONSULTED
// =============================================================================
//
// Nothing below compares a timestamp. Order comes from sequence numbers and
// predecessor digests. A chain whose clock moved backward between two events is
// VALID. The alternative turns an NTP correction into an authority failure,
// which is worse than a confusing timeline.
//
// =============================================================================
// What step 10 owed, and where each item landed
// =============================================================================
//
// Updated by M 0.9.0 step 10a, which settled four of the six, and CLOSED by
// step 10b, which settled the last two.
//
//   1. DISCHARGED BY REMOVAL. A `policy_rule` decision source had to reference
//      a rule present in the bound snapshot. That check was necessary and not
//      sufficient, because no predicate describes a proposed contract, so the
//      arm was removed instead. See `DecisionSourceSchema` and ADR 0011.
//   2. DONE, in `effective-scope.ts`. A request's `base_effective_scope_digest`
//      must equal the effective scope in force when it applied, which is what
//      makes a stale request unusable after another expansion landed. It is
//      enforced by the FOLD, so it holds on every read rather than only at
//      write time.
//   3. DONE, in `scope-relaxation.ts`. `proposed_scope` must be an allowed
//      relaxation of the base: not a no-op, and not an unrelated rewrite.
//      Without glob containment it proves exact pattern additions and numeric
//      limit widening, and deliberately does NOT claim that a newly added
//      pattern is semantically non-redundant. It is called by the operation
//      that CREATES a request, where a refusal can be reported to whoever
//      wrote it.
//   4. DONE, in the fold. `ALLOW_ONCE` must record the digest of the scope it
//      did not move.
//   5. DONE, in the fold. `EXPAND_SESSION_SCOPE` must record the digest of the
//      verified proposed scope.
//   6. DISCHARGED BY CONSTRUCTION, and the obligation's own wording was
//      corrected in step 10b. It used to say every code in a stored decision is
//      "verified against evaluator output". That is now FALSE and would have
//      been misleading to leave standing: with `policy_rule` gone, a decision
//      code is DERIVED EXACTLY from the CLI decision cell, as the one-element
//      set `[requiredExpansionCode("cli", decision)]`, so there is no input
//      path a code could arrive from and nothing to verify against. Evaluation
//      evidence is bound SEPARATELY, through the preserved report digest on an
//      `ALLOW_ONCE` application. Codes are still produced by VibeRevert and
//      never accepted from configuration or from the request.

import { expansionEventDigest } from "./authority-digest.js";
import type {
  AllowOnceBinding,
  AuthorityExpansionEvent,
  IntendedApplication,
} from "./authority-expansion.js";

/**
 * Every way a chain can be incoherent.
 *
 * A closed enum rather than free text, following `SelectionInvalidReason`: a
 * refusal a user has to act on is a machine value first and a sentence second,
 * and release gate 11 requires the sentence to name the next safe action.
 */
export const EXPANSION_CHAIN_INVALID_REASONS = [
  "APPLICATION_AFTER_DENY",
  "AUTHORITY_MISMATCH",
  "BROKEN_PREDECESSOR",
  "DUPLICATE_APPLICATION_FOR_DECISION",
  "DUPLICATE_DECISION_FOR_REQUEST",
  "DUPLICATE_SEQUENCE",
  "EMPTY_CHAIN",
  "INTENDED_APPLICATION_MISMATCH",
  "MISSING_FIRST_SEQUENCE",
  "REFERENCE_NOT_EARLIER",
  "SEQUENCE_GAP",
  "SESSION_MISMATCH",
  "UNKNOWN_REFERENCE",
  "WRONG_REFERENCE_KIND",
] as const;
export type ExpansionChainInvalidReason = (typeof EXPANSION_CHAIN_INVALID_REASONS)[number];

/** One indexed event: the record, in sequence position, with its digest. */
export interface IndexedExpansionEvent {
  readonly event: AuthorityExpansionEvent;
  readonly digest: string;
}

export type ExpansionChainValidation =
  | {
      readonly kind: "valid";
      /** Sequence-ordered, with digests, ready for step 10's fold. */
      readonly indexed: readonly IndexedExpansionEvent[];
    }
  | {
      readonly kind: "invalid";
      readonly reason: ExpansionChainInvalidReason;
      /** The sequence the fault is attributable to. `null` only for an empty chain. */
      readonly at_sequence: number | null;
    };

function invalid(
  reason: ExpansionChainInvalidReason,
  at_sequence: number | null,
): ExpansionChainValidation {
  return { kind: "invalid", reason, at_sequence };
}

type Resolution =
  | { readonly ok: true; readonly entry: IndexedExpansionEvent }
  | { readonly ok: false; readonly reason: ExpansionChainInvalidReason };

/**
 * Resolve a referenced event digest, requiring the target to be an EARLIER
 * event.
 *
 * The earlier-than requirement is not pedantry: without it a decision could
 * reference a request that comes after it, and the chain would describe a
 * decision about something not yet asked.
 */
function resolveReference(
  byDigest: ReadonlyMap<string, IndexedExpansionEvent>,
  reference: string,
  atSequence: number,
): Resolution {
  const target = byDigest.get(reference);
  if (target === undefined) {
    return { ok: false, reason: "UNKNOWN_REFERENCE" };
  }
  if (target.event.sequence >= atSequence) {
    return { ok: false, reason: "REFERENCE_NOT_EARLIER" };
  }
  return { ok: true, entry: target };
}

/** Element-wise comparison of two already-sorted, deduped id lists. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Whether an application is exactly what its decision intended.
 *
 * An ALLOW decision always carries an intended application, which the record
 * schema enforces, so `undefined` here means the referenced decision was a
 * DENY. That case is already refused as `APPLICATION_AFTER_DENY` before this
 * runs, and returning `false` rather than throwing keeps this function total.
 */
function sameIntendedApplication(
  intended: IntendedApplication | undefined,
  application: {
    readonly application: string;
    readonly allow_once?: AllowOnceBinding | undefined;
  },
): boolean {
  if (intended === undefined) return false;
  if (intended.application !== application.application) return false;
  if (intended.application !== "ALLOW_ONCE") return application.allow_once === undefined;

  const actual = application.allow_once;
  if (actual === undefined) return false;
  const expected = intended.allow_once;
  return (
    expected.report_id === actual.report_id &&
    expected.source_report_sha256 === actual.source_report_sha256 &&
    expected.source_contribution_sha256 === actual.source_contribution_sha256 &&
    sameIds(expected.change_group_ids, actual.change_group_ids)
  );
}

/** Count one occurrence and report whether it is the second or later. */
function countIsDuplicate(counts: Map<string, number>, key: string): boolean {
  const next = (counts.get(key) ?? 0) + 1;
  counts.set(key, next);
  return next > 1;
}

/**
 * Validate a chain of already-parsed expansion events.
 *
 * Takes PARSED events: schema validation is `AuthorityExpansionEventSchema`'s
 * job, and doing it in both places would put two authorities over one contract.
 */
export function validateExpansionChain(
  events: readonly AuthorityExpansionEvent[],
): ExpansionChainValidation {
  if (events.length === 0) {
    return invalid("EMPTY_CHAIN", null);
  }

  // ---------------------------------------------------------------------------
  // Index by sequence. Everything after this point is order-independent.
  // ---------------------------------------------------------------------------
  const bySequence = new Map<number, AuthorityExpansionEvent>();
  const duplicates: number[] = [];
  for (const event of events) {
    if (bySequence.has(event.sequence)) {
      duplicates.push(event.sequence);
      continue;
    }
    bySequence.set(event.sequence, event);
  }
  if (duplicates.length > 0) {
    // The lowest duplicated sequence, so the answer does not depend on which
    // copy the caller happened to list first.
    return invalid("DUPLICATE_SEQUENCE", Math.min(...duplicates));
  }

  const sequences = [...bySequence.keys()].sort((a, b) => a - b);
  const lowest = sequences[0];
  if (lowest === undefined) {
    return invalid("EMPTY_CHAIN", null);
  }
  if (lowest !== 1) {
    return invalid("MISSING_FIRST_SEQUENCE", lowest);
  }

  const ordered: AuthorityExpansionEvent[] = [];
  for (let i = 0; i < sequences.length; i++) {
    const sequence = sequences[i];
    if (sequence === undefined || sequence !== i + 1) {
      return invalid("SEQUENCE_GAP", sequence ?? lowest);
    }
    const event = bySequence.get(sequence);
    if (event === undefined) {
      return invalid("SEQUENCE_GAP", sequence);
    }
    ordered.push(event);
  }

  // ---------------------------------------------------------------------------
  // Whole-chain bindings and the predecessor links.
  // ---------------------------------------------------------------------------
  const first = ordered[0];
  if (first === undefined) {
    return invalid("EMPTY_CHAIN", null);
  }
  const sessionId = first.session_id;
  const authorityDigest = first.initial_authority_digest;

  const indexed: IndexedExpansionEvent[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const event = ordered[i];
    if (event === undefined) {
      return invalid("SEQUENCE_GAP", i + 1);
    }
    if (event.session_id !== sessionId) {
      return invalid("SESSION_MISMATCH", event.sequence);
    }
    if (event.initial_authority_digest !== authorityDigest) {
      return invalid("AUTHORITY_MISMATCH", event.sequence);
    }
    if (i > 0) {
      const predecessor = indexed[i - 1];
      if (predecessor === undefined || event.previous_event_digest !== predecessor.digest) {
        // Catches a reordering, a removal and a fork alike: two events claiming
        // the same predecessor cannot both satisfy this, and neither is
        // repaired.
        return invalid("BROKEN_PREDECESSOR", event.sequence);
      }
    }
    indexed.push({ event, digest: expansionEventDigest(event) });
  }

  // ---------------------------------------------------------------------------
  // Cross-event references and the decision couplings.
  // ---------------------------------------------------------------------------
  const byDigest = new Map<string, IndexedExpansionEvent>();
  for (const entry of indexed) {
    byDigest.set(entry.digest, entry);
  }

  const decisionsPerRequest = new Map<string, number>();
  const applicationsPerDecision = new Map<string, number>();

  for (const entry of indexed) {
    const at = entry.event.sequence;
    const payload = entry.event.event;

    if (payload.kind === "decision") {
      const resolved = resolveReference(byDigest, payload.request_digest, at);
      if (!resolved.ok) {
        return invalid(resolved.reason, at);
      }
      if (resolved.entry.event.event.kind !== "request") {
        return invalid("WRONG_REFERENCE_KIND", at);
      }
      if (countIsDuplicate(decisionsPerRequest, payload.request_digest)) {
        return invalid("DUPLICATE_DECISION_FOR_REQUEST", at);
      }
      continue;
    }

    if (payload.kind === "application") {
      const resolved = resolveReference(byDigest, payload.decision_digest, at);
      if (!resolved.ok) {
        return invalid(resolved.reason, at);
      }
      const decision = resolved.entry.event.event;
      if (decision.kind !== "decision") {
        return invalid("WRONG_REFERENCE_KIND", at);
      }
      if (decision.decision === "DENY") {
        return invalid("APPLICATION_AFTER_DENY", at);
      }
      // M 0.9.0 step 10a: no approval coupling remains, because the approval
      // record is gone with the policy source that required it. A permitting
      // decision is itself the answer, so an application may follow any
      // decision that is not a DENY. `WARN` and `REQUIRE_APPROVAL` have no
      // producer for an expansion, which `EXPANSION_DECISION_CELLS` enforces on
      // the record itself rather than here.

      // M 0.9.0 step 10b: the application must be exactly what the decision
      // said it would be, BINDING INCLUDED. The decision carries the complete
      // intended application precisely so a retry can rebuild the application
      // from it; if the two could disagree, that reconstruction would be
      // unverifiable and a resumed application could widen a waiver.
      if (!sameIntendedApplication(decision.intended_application, payload)) {
        return invalid("INTENDED_APPLICATION_MISMATCH", at);
      }

      if (countIsDuplicate(applicationsPerDecision, payload.decision_digest)) {
        return invalid("DUPLICATE_APPLICATION_FOR_DECISION", at);
      }
    }
  }

  return { kind: "valid", indexed };
}
