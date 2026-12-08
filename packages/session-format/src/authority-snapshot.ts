// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The session-start authority: the scope a session was authorized to change and
// the project policy it is judged against.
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
// Where this lands, and what it is NOT wired into yet
// =============================================================================
//
// Step 5 adds `authority_snapshot` as an optional field on `SessionState`, as a
// SIBLING of `evaluation_snapshot` and never inside it: that module's own header
// states it carries no policy decisions, no reason codes and no digest, and
// putting authority there would falsify its stated contract rather than extend
// it.
//
// Nothing in 0B touches `schemas.ts`. `SessionStateBaseSchema` is
// `z.strictObject`, so a 0.8 reader rejects a session carrying an unknown
// `authority_snapshot` key, exactly the argument step 3 made for both rollback
// artifacts. Step 5 therefore lands the field, the bump of
// `SESSION_STATE_SCHEMA_VERSION` to `1.1`, an any-version reader, a REAL
// 0.8-written `session.json` fixture and the migration row as ONE compatibility
// event. Splitting a version bump across two steps is worse than either half.
//
// This snapshot gets no schema-version constant of its own, for the same reason
// `evaluation_snapshot` has none: it is nested, and its reader is always
// current.
//
// =============================================================================
// What 0.9.0 claims here, and what it does not
// =============================================================================
//
// It prevents CONFIGURATION DRIFT: an agent that rewrites `.viberevert.yml`
// mid-session cannot change the authority its own session is judged against,
// because the decision reads this record.
//
// It does NOT prevent COHERENT SAME-USER REWRITING. `session.json` has no
// self-digest, and a process with write access to the session directory can
// edit this record and have it re-validate, including recomputing the digests
// below. 1.0.0 owns that threat, and roadmap section 8 records that a
// self-digest alone would not be sufficient.
//
// The wording that follows from that binds the whole release: the initial scope
// is APPLICATION-FROZEN, not immutable, and this record is RECORDED AT SESSION
// START AND NOT REREAD FROM LIVE CONFIGURATION, not beyond the agent's
// influence. Principle 12 applies to this release's own vocabulary first.

import { z } from "zod";
import { sha256ObjectRef } from "./atoms.js";
import {
  AUTHORITY_SNAPSHOT_DOMAIN,
  framedPart,
  projectPolicyDigest,
  scopeContractDigest,
} from "./authority-digest.js";
import { domainSeparatedDigest } from "./domain-digest.js";
import { ResolvedProjectPolicySchema } from "./project-policy.js";
import { AuthoritativeScopeSchema } from "./scope-contract.js";

const AUTHORITY_SNAPSHOT_SHAPE = {
  /** Absent means no scope was established: the zero-configuration path. */
  scope: AuthoritativeScopeSchema.optional(),
  /** Present iff `scope` is. Re-verified on parse, see below. */
  scope_digest: sha256ObjectRef.optional(),
  /** Absent means no project policy was configured. */
  policy: ResolvedProjectPolicySchema.optional(),
  /** Present iff `policy` is. Re-verified on parse. */
  policy_digest: sha256ObjectRef.optional(),
} as const;

/**
 * The session-start authority.
 *
 * ## The digests are stored AND reverified
 *
 * Storing them is what the roadmap asks for, and it lets 1.0.0 verify a
 * historical record without recomputing against a construction that may have
 * moved in the meantime. Reverifying on parse removes the failure mode a stored
 * derived value otherwise introduces, namely a digest that silently disagrees
 * with the thing it describes. The precedent is `contribution.ts`, which
 * re-derives and verifies every change group on parse.
 *
 * ## Both fields absent is unrepresentable
 *
 * A session with no authority writes no snapshot. Same discipline as the empty
 * contract: one state, one spelling.
 */
export const AuthoritySnapshotSchema = z
  .strictObject(AUTHORITY_SNAPSHOT_SHAPE)
  .refine((s) => (s.scope === undefined) === (s.scope_digest === undefined), {
    message: "scope and scope_digest must both be present or both absent",
    path: ["scope_digest"],
  })
  .refine((s) => (s.policy === undefined) === (s.policy_digest === undefined), {
    message: "policy and policy_digest must both be present or both absent",
    path: ["policy_digest"],
  })
  .refine((s) => s.scope !== undefined || s.policy !== undefined, {
    message:
      "an authority snapshot with neither scope nor policy declares nothing: write no snapshot instead",
  })
  .refine(
    (s) => s.scope === undefined || s.scope_digest === scopeContractDigest(s.scope.contract),
    {
      message: "scope_digest does not match the contract it describes",
      path: ["scope_digest"],
    },
  )
  .refine((s) => s.policy === undefined || s.policy_digest === projectPolicyDigest(s.policy), {
    message: "policy_digest does not match the policy it describes",
    path: ["policy_digest"],
  });
export type AuthoritySnapshot = z.infer<typeof AuthoritySnapshotSchema>;

/** Top-level keys, derived for the digest-coverage invariant. */
export const AUTHORITY_SNAPSHOT_KEYS: readonly string[] =
  Object.keys(AUTHORITY_SNAPSHOT_SHAPE).sort();

/**
 * The digest every expansion event binds to.
 *
 * ## Derived, never stored
 *
 * It is NOT a field of the snapshot. A digest stored inside the object it
 * covers is self-referential: either it is excluded from its own coverage, in
 * which case the record can be edited around it, or it cannot be computed at
 * all. Deriving it on demand avoids the question.
 *
 * ## Session-specific on purpose
 *
 * `session_id` is covered even though it is not a snapshot field, which is why
 * `DigestCoverage` carries an `external_inputs` list. The consequence is the
 * point: two sessions with byte-identical authority produce DIFFERENT initial
 * authority digests, so an expansion event cannot be replayed from one session
 * into another even when both were authorized identically.
 *
 * ## The acceptance is covered, and `authorized_at` is why
 *
 * `authorized_at` VARIES per session, so it must be covered: two sessions
 * binding the same configuration at different times are different authority
 * events.
 *
 * `acceptance.kind` is covered although it is provably constant while
 * `config_declared` is the only arm, and that is a forward-compatibility choice
 * rather than a placeholder. Covering the discriminant now means a digest
 * computed today stays valid when a second arm lands; dropping it would mean
 * re-adding the part later, which would move EVERY existing digest including
 * the `config_declared` ones. A digest covering a field that is written is not a
 * placeholder. Vocabulary with no producer is, which is what step 7 removed.
 *
 * ## Five parts, down from ten
 *
 * M 0.9.0 step 7 removed `acceptance.proposal_digest` and the four
 * `accepting_rule_*` parts: no remaining acceptance arm can carry either, so
 * they were five parts that could only ever be `null`.
 */
/**
 * The parts the initial-authority digest covers.
 *
 * PACKAGE-INTERNAL and deliberately NOT barrel-exported, though it is exported
 * from this module so a direct package test can reach it. A test-support helper
 * must not become a permanent consumer API by accident: `initialAuthorityDigest`
 * is the authority a consumer binds to, and exposing its parts would invite
 * someone to rebuild the digest themselves.
 */
export function initialAuthorityParts(
  sessionId: string,
  snapshot: AuthoritySnapshot,
): readonly string[] {
  const acceptance = snapshot.scope?.acceptance;
  return [
    framedPart("session_id", sessionId),
    framedPart("scope_digest", snapshot.scope_digest ?? null),
    framedPart("acceptance.kind", acceptance?.kind ?? null),
    framedPart("acceptance.authorized_at", acceptance?.authorized_at ?? null),
    framedPart("policy_digest", snapshot.policy_digest ?? null),
  ];
}

/**
 * The digest over those parts.
 *
 * Split from the parts in M 0.9.0 step 10a, mirroring
 * `scopeContractParts` / `scopeContractDigest`, so a test can assert the SHAPE
 * separately from the bytes. That mattered immediately: renaming
 * `acceptance.kind` from `user_declared` to `config_declared` moved this digest
 * without changing its construction, and the only way to tell a renamed VALUE
 * from a changed CONSTRUCTION after the fact is to pin both.
 */
export function initialAuthorityDigest(sessionId: string, snapshot: AuthoritySnapshot): string {
  return domainSeparatedDigest(
    AUTHORITY_SNAPSHOT_DOMAIN,
    initialAuthorityParts(sessionId, snapshot),
  );
}
