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
import type { ResolvedRuleProvenance } from "./policy-decision.js";
import type { ResolvedProjectPolicy } from "./project-policy.js";
import { ResolvedProjectPolicySchema, rulePermitsAcceptance } from "./project-policy.js";
import { AuthoritativeScopeSchema } from "./scope-contract.js";

/**
 * Compare two resolved provenances FIELD BY FIELD.
 *
 * Never `JSON.stringify`. This milestone already corrected one comparator built
 * that way in `rollback-history.ts`: a serialized comparison is a claim about
 * key order that nothing enforces, and it answers a different question from the
 * one being asked. Four fields, compared as four fields.
 */
function provenanceEquals(a: ResolvedRuleProvenance, b: ResolvedRuleProvenance): boolean {
  return (
    a.rule_id === b.rule_id &&
    a.origin === b.origin &&
    a.layer === b.layer &&
    a.priority === b.priority
  );
}

/**
 * Whether a bound policy contains a rule that could have accepted a proposal.
 *
 * Two conditions, and both matter. The rule must EXIST in the bound policy, so
 * an acceptance cannot cite a rule the session was never judged against. And
 * the rule must PERMIT acceptance: `ALLOW` or `WARN`. A `DENY` rule authorizes
 * nothing by definition, and `REQUIRE_APPROVAL` means a human made the call,
 * which is recorded as `user_accepted_proposal` instead of as a policy
 * acceptance.
 */
function policyPermitsAcceptance(
  policy: ResolvedProjectPolicy,
  acceptingRule: ResolvedRuleProvenance,
): boolean {
  const match = policy.rules.find((rule) => provenanceEquals(rule.provenance, acceptingRule));
  return match !== undefined && rulePermitsAcceptance(match);
}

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
  })
  .refine(
    (s) => {
      if (s.scope === undefined) return true;
      const acceptance = s.scope.acceptance;
      if (acceptance.kind !== "policy_accepted_proposal") return true;
      if (s.policy === undefined) return false;
      return policyPermitsAcceptance(s.policy, acceptance.accepting_rule);
    },
    {
      message:
        "a policy-accepted proposal requires the bound policy to contain the accepting rule, with decision ALLOW or WARN",
      path: ["scope", "acceptance", "accepting_rule"],
    },
  );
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
 * The acceptance is covered as well as the contract, because a contract
 * accepted by project policy and the same contract declared by the user are
 * different authority.
 */
export function initialAuthorityDigest(sessionId: string, snapshot: AuthoritySnapshot): string {
  const acceptance = snapshot.scope?.acceptance;
  const acceptingRule =
    acceptance !== undefined && acceptance.kind === "policy_accepted_proposal"
      ? acceptance.accepting_rule
      : undefined;
  return domainSeparatedDigest(AUTHORITY_SNAPSHOT_DOMAIN, [
    framedPart("session_id", sessionId),
    framedPart("scope_digest", snapshot.scope_digest ?? null),
    framedPart("acceptance.kind", acceptance?.kind ?? null),
    framedPart("acceptance.authorized_at", acceptance?.authorized_at ?? null),
    framedPart(
      "acceptance.proposal_digest",
      acceptance !== undefined && acceptance.kind !== "user_declared"
        ? acceptance.proposal_digest
        : null,
    ),
    framedPart("acceptance.accepting_rule_id", acceptingRule?.rule_id ?? null),
    framedPart("acceptance.accepting_rule_origin", acceptingRule?.origin ?? null),
    framedPart("acceptance.accepting_rule_layer", acceptingRule?.layer ?? null),
    framedPart("acceptance.accepting_rule_priority", acceptingRule?.priority ?? null),
    framedPart("policy_digest", snapshot.policy_digest ?? null),
  ]);
}
