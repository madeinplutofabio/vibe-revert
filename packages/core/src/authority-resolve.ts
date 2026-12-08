// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Resolves the session-start authority: the scope a session is authorized to
// change and the project policy it is judged against.
//
// M 0.9.0 step 7.
//
// =============================================================================
// The four states, and why one of them writes NOTHING
// =============================================================================
//
//   session_scope   project_policy   result
//   -------------   --------------   ------------------------------------------
//   absent          absent           undefined: NO snapshot is written at all
//   present         absent           { scope, scope_digest }
//   absent          present          { policy, policy_digest }
//   present         present          all four fields
//
// A snapshot carrying neither is UNREPRESENTABLE: `AuthoritySnapshotSchema`
// refuses it. So "no authority" is the absence of the field, never an empty
// object, and that absence is a PERMANENTLY SUPPORTED state rather than a
// transitional one. With no recorded authority, no authoritative decision may
// be manufactured from live configuration, which is the absent-case half of the
// authority-source invariant.
//
// A written contract with an empty `paths.allowed` is NOT one of the absent
// rows. It declares that no positive envelope was given, so a non-matching path
// is `unclassified` rather than `outside_scope`. Absence of the key is the only
// spelling of "no scope".
//
// =============================================================================
// The policy-only session writes a snapshot even though nothing reads it
// =============================================================================
//
// Deliberate. Authority binds at session start, and a policy resolved at start
// and never reread IS the configuration-drift guarantee. Deferring the write
// until an evaluator exists would mean the first session an evaluator ever ran
// against had no bound policy to run against.
//
// =============================================================================
// This function is TOTAL
// =============================================================================
//
// Given a `Config` that satisfied `ConfigSchema`, it cannot fail. Every refusal
// lives on the input schemas, so a malformed scope or policy is a
// `ConfigValidationError` from `loadConfig` before any session work begins. The
// one failure path left is a bug in this module, and the post-condition parse
// through `AuthoritySnapshotSchema` is what turns that into a loud failure
// rather than a snapshot whose digests nothing can reproduce.
//
// =============================================================================
// Where this is called from, and why there
// =============================================================================
//
// `startSessionOperation`, after the single operation timestamp is resolved and
// BEFORE the D22 start lock is entered. A failure there leaves no lock, no
// session id, no temporary directory, no checkpoint and nothing on disk, so a
// failed authority resolution cannot publish a partially authorized session:
// the write never begins. The precedent is the evaluation snapshot, resolved one
// step earlier for the stated reason that a malformed policy should fail before
// any checkpoint work starts.
//
// The write-side boundary is NOT here and is not new. `core.startSession`
// already verifies the complete written record byte for byte, then against the
// strict schema, then for authority presence, then for the authority digest,
// all before the atomic rename. Step 5a built that gate ahead of its producer
// precisely so it would be live from the first commit; this module is the
// producer it was waiting for.

import {
  type AuthoritySnapshot,
  AuthoritySnapshotSchema,
  projectPolicyDigest,
  scopeContractDigest,
} from "@viberevert/session-format";
import type { Config } from "./config.js";
import { resolveProjectPolicy } from "./project-policy-resolve.js";
import { resolveSessionScopeContract } from "./session-scope-input.js";

/**
 * Resolves the authority to bind to a starting session, or `undefined` when the
 * project declares none.
 *
 * `authorizedAt` MUST be the resolving operation's single clock read, never a
 * value from configuration. Two reasons, and the second is the one that
 * matters: a configuration-supplied timestamp could backdate the binding, and
 * sharing the operation's clock makes `acceptance.authorized_at` exactly equal
 * to the session's `started_at` rather than approximately so.
 *
 * Its meaning is THE TIME THIS CONFIGURATION WAS BOUND FOR THE SESSION. It is
 * not the time a human authored anything, and the acceptance it lands in,
 * `config_declared`, makes the same narrower claim: the contract arrived through
 * the project's own configuration rather than as an agent proposal.
 */
export function resolveAuthoritySnapshot(
  config: Config,
  authorizedAt: string,
): AuthoritySnapshot | undefined {
  const scopeInput = config.session_scope;
  const policyInput = config.project_policy;
  if (scopeInput === undefined && policyInput === undefined) {
    return undefined;
  }

  const scope =
    scopeInput === undefined
      ? undefined
      : {
          contract: resolveSessionScopeContract(scopeInput),
          acceptance: { kind: "config_declared" as const, authorized_at: authorizedAt },
        };
  const policy = policyInput === undefined ? undefined : resolveProjectPolicy(policyInput);

  return AuthoritySnapshotSchema.parse({
    ...(scope !== undefined ? { scope, scope_digest: scopeContractDigest(scope.contract) } : {}),
    ...(policy !== undefined ? { policy, policy_digest: projectPolicyDigest(policy) } : {}),
  });
}
