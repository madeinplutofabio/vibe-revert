// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The effective scope, DERIVED from the initial contract plus the accepted
// expansion chain.
//
// M 0.9.0 step 10a.
//
// =============================================================================
// Derived, never stored
// =============================================================================
//
// Locked decision 4. A stored effective scope would be a second freely
// rewritable authority, which is the exact failure this design exists to
// prevent: an agent that could edit one field would not need to produce a
// request, a decision or an application at all.
//
// So this module is the ONLY way to answer "what may this session change now",
// and it answers it from records that each carry their own sequence number,
// predecessor digest and authority binding.
//
// =============================================================================
// What the fold ENFORCES, and what it deliberately does not
// =============================================================================
//
// `expansion-chain.ts` proves the chain is coherent: no gaps, no duplicate
// sequences, no forks, every reference earlier and of the right kind. It cannot
// prove anything about SCOPE, because it never computes one. Three of the five
// obligations its header records for step 10 are therefore properties of this
// fold rather than of the write path, which matters: they hold on every READ,
// not only when a record is created.
//
//   - a request's `base_effective_scope_digest` must equal the effective scope
//     as it stood immediately before its application. That is the STALENESS
//     guard, and it is what makes a request unusable once another expansion
//     has landed on top of the base it was computed against;
//   - `EXPAND_SESSION_SCOPE` must produce the digest of the verified proposed
//     scope;
//   - `ALLOW_ONCE` must leave the effective scope unchanged, so its recorded
//     resulting digest must equal the digest of the scope it did not move. It
//     never enters the fold as a contributor: a waiver applies to named change
//     groups in one completed contribution, not to the envelope.
//
// What this module does NOT check is whether `proposed_scope` is an allowed
// RELAXATION of the base. That needs a syntactic comparison of two contracts
// and belongs with the operation that creates a request, because a refusal
// there can be reported to whoever wrote it. Recorded here so the fold is not
// mistaken for a complete authority check.

import { effectiveScopeDigest } from "./authority-digest.js";
import type { AuthorityExpansionEvent } from "./authority-expansion.js";
import { type ExpansionChainValidation, validateExpansionChain } from "./expansion-chain.js";
import type { SessionScopeContract } from "./scope-contract.js";

/**
 * Every way a coherent chain can still fail to produce an effective scope.
 *
 * A closed enum, like the chain's own reasons, because a refusal a user has to
 * act on is a machine value first and a sentence second.
 */
export const EFFECTIVE_SCOPE_FOLD_INVALID_REASONS = [
  /** The chain itself is incoherent. Its own reason is carried through. */
  "CHAIN_INVALID",
  /** A request was computed against a base that is not what it applied onto. */
  "STALE_REQUEST_BASE",
  /** An application's recorded resulting digest is not what it produced. */
  "RESULTING_DIGEST_MISMATCH",
] as const;
export type EffectiveScopeFoldInvalidReason = (typeof EFFECTIVE_SCOPE_FOLD_INVALID_REASONS)[number];

export type EffectiveScopeFold =
  | {
      readonly kind: "folded";
      /** The contract in force now. */
      readonly contract: SessionScopeContract;
      /** Its digest, for binding a new request against. */
      readonly digest: string;
      /**
       * The sequences of the applications that MOVED the scope, in order.
       *
       * `ALLOW_ONCE` applications are absent by construction: they authorize
       * one bound waiver and leave the envelope alone, so the fold skips them.
       */
      readonly moved_at_sequences: readonly number[];
    }
  | {
      readonly kind: "invalid";
      readonly reason: EffectiveScopeFoldInvalidReason;
      readonly at_sequence?: number;
      /** Present only when `reason` is `CHAIN_INVALID`. */
      readonly chain_reason?: string;
    };

/**
 * The effective scope for a session, from its initial contract and its chain.
 *
 * An EMPTY chain folds to the initial contract, which is the common case and
 * not a special one: a session that never requested an expansion has the scope
 * it started with.
 *
 * Deterministic and order-independent: the chain is indexed by sequence before
 * anything is folded, so the order the caller enumerated the records in cannot
 * change the answer. The accompanying permutation test covers requests,
 * decisions and applications rather than applications alone, because an
 * out-of-order REQUEST is just as likely from a directory listing.
 */
export function foldEffectiveScope(
  initial: SessionScopeContract,
  events: readonly AuthorityExpansionEvent[],
): EffectiveScopeFold {
  if (events.length === 0) {
    return {
      kind: "folded",
      contract: initial,
      digest: effectiveScopeDigest(initial),
      moved_at_sequences: [],
    };
  }

  const validation: ExpansionChainValidation = validateExpansionChain(events);
  if (validation.kind !== "valid") {
    return {
      kind: "invalid",
      reason: "CHAIN_INVALID",
      // `null` on the chain's side means the fault is not attributable to one
      // sequence, so it stays ABSENT here rather than becoming a zero.
      ...(validation.at_sequence !== null ? { at_sequence: validation.at_sequence } : {}),
      chain_reason: validation.reason,
    };
  }

  const byDigest = new Map(validation.indexed.map((entry) => [entry.digest, entry]));
  let contract = initial;
  let digest = effectiveScopeDigest(initial);
  const moved: number[] = [];

  for (const entry of validation.indexed) {
    const payload = entry.event.event;
    if (payload.kind !== "application") {
      continue;
    }
    const at = entry.event.sequence;

    // The chain validator already proved these references resolve to the right
    // kinds, so a miss here would be a validator bug rather than a bad chain.
    // Treated as a chain failure rather than thrown: this function is total.
    const decisionEntry = byDigest.get(payload.decision_digest);
    const decision = decisionEntry?.event.event;
    if (decision?.kind !== "decision") {
      return { kind: "invalid", reason: "CHAIN_INVALID", at_sequence: at };
    }
    const requestEntry = byDigest.get(decision.request_digest);
    const request = requestEntry?.event.event;
    if (request?.kind !== "request") {
      return { kind: "invalid", reason: "CHAIN_INVALID", at_sequence: at };
    }

    // STALENESS. The base this request was computed against must be the scope
    // that was actually in force when it applied. Two requests built against
    // the same base, both approved, cannot both apply: the second one's base is
    // stale the moment the first one moves the envelope.
    if (request.base_effective_scope_digest !== digest) {
      return { kind: "invalid", reason: "STALE_REQUEST_BASE", at_sequence: at };
    }

    // ALLOW_ONCE NEVER CONTRIBUTES TO THE SCOPE. It waives named change groups
    // in one completed contribution, so the fold carries the contract forward
    // untouched and only CHECKS that the record's own claim agrees. The one
    // thing it may not do is move the envelope.
    const next = payload.application === "EXPAND_SESSION_SCOPE" ? request.proposed_scope : contract;
    const nextDigest = effectiveScopeDigest(next);
    if (payload.resulting_effective_scope_digest !== nextDigest) {
      return { kind: "invalid", reason: "RESULTING_DIGEST_MISMATCH", at_sequence: at };
    }

    if (payload.application === "EXPAND_SESSION_SCOPE") {
      moved.push(at);
    }
    contract = next;
    digest = nextDigest;
  }

  return { kind: "folded", contract, digest, moved_at_sequences: moved };
}
