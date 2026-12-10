// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The ONE policy-introspection model, shared by the CLI and by MCP.
//
// M 0.9.0 step 11.
//
// =============================================================================
// Why this lives in core, and why there is exactly one of it
// =============================================================================
//
// Two surfaces answer "what policy applies here": `viberevert policy explain`
// and the `get_policy` MCP tool. Each needs the same four things, and three of
// them are easy to get subtly wrong:
//
//   1. live configuration, resolved;
//   2. the session's STORED check snapshot, which is what a session-bound
//      `check` actually consumes, not a fresh `mergeChecksConfig`;
//   3. the session's BOUND project policy and declared scope, read from the
//      session record and never from live configuration;
//   4. the EFFECTIVE scope, which after M 0.9.0 step 10b is the declared scope
//      FOLDED with every applied expansion, and is therefore not the same thing
//      as the declared one.
//
// A second implementation of (2), (3) or (4) would be a second authority over
// one contract, which is the defect shape this repository has already paid for.
// So the model is assembled once, here, and both surfaces render it. An
// architectural invariant asserts that `get_policy.ts` contains no chain fold,
// no snapshot extraction, no active-lock read and no applicability literal of
// its own.
//
// It lives in core rather than in `cli-commands` because everything it composes
// is core's or session-format's: config resolution, session reading, the
// expansion store and the fold. Assembling it a layer up and handing it back
// down to MCP would be a longer path for no reason.
//
// =============================================================================
// APPLICABILITY IS A FIELD, NOT A COMMENT
// =============================================================================
//
// Every section carries its own `applies_to`. If the labels were prose, each
// renderer would invent its own wording and the shared-resolver rule would be
// true in letter and false in practice. They are also what a client switches
// on, so they are a contract and are documented as one.
//
// The wrapper is PRESENT even when its policy value is `null`, so applicability
// is never inferred from absence.
//
// =============================================================================
// Config-isolated, not stable
// =============================================================================
//
// The precise guarantee, because the looser wording would mislead:
//
//   LIVE CONFIGURATION CANNOT CHANGE ANY SESSION SECTION. Only a recorded
//   expansion can change the effective scope, and only within that session's
//   own chain.
//
// The session's check policy and bound project policy are stable after start.
// The effective scope may legitimately move, which is the whole point of step
// 10b, so calling the sections "stable" would be wrong.

import {
  type AuthoritySnapshot,
  type EvaluationSnapshot,
  effectiveScopeDigest,
  foldEffectiveScope,
  type ResolvedProjectPolicy,
  type SessionScopeContract,
} from "@viberevert/session-format";

import { loadConfig } from "./config.js";
import { readExpansionChain } from "./expansion-store.js";
import { mergeChecksConfig, type ResolvedChecksConfig } from "./policy-resolve.js";
import { resolveProjectPolicy } from "./project-policy-resolve.js";
import { loadActiveSessionLock, loadSession } from "./session.js";

/**
 * Every applicability label the model can emit, closed.
 *
 * Exported so a test asserts the set matches what the model actually produces,
 * in both directions. A fourth label cannot appear silently, and a label with
 * no producer cannot survive.
 */
export const POLICY_APPLICABILITY = [
  "ad_hoc_checks_and_future_sessions",
  "future_sessions",
  "session",
] as const;
export type PolicyApplicability = (typeof POLICY_APPLICABILITY)[number];

/**
 * Which session, if any, the caller wants.
 *
 * The RESOLVER selects it, not the caller. MCP passing `active` is what keeps
 * session discovery out of `get_policy`: reading the active lock there would be
 * exactly the duplicated logic the single-resolver rule forbids.
 */
export type PolicyIntrospectionSelector =
  | { readonly kind: "none" }
  | { readonly kind: "active" }
  | { readonly kind: "id"; readonly session_id: string };

/**
 * What a session's authority amounts to right now.
 *
 * ## The `unusable` arm keeps what is still trustworthy
 *
 * An invalid expansion chain says NOTHING about the session snapshot.
 * `AuthoritySnapshotSchema` re-verifies both digests on parse, so the bound
 * project policy and the initial declared scope are verified facts whether or
 * not the chain folds. Discarding them because an unrelated artifact is broken
 * would throw away evidence a reader can still act on, and it would stop
 * `policy explain --strict --session` inspecting the bound policy at all.
 *
 * What the arm carries NONE of is `effective_scope`, `effective_scope_digest`
 * and `effective_scope_sequences`. There is no shape in which a current scope
 * can be fabricated over a chain that does not fold.
 *
 * That absence is not doing semantic work, which is why it does not contradict
 * the explicit-unknown rule elsewhere: `status` is the discriminant and carries
 * the whole statement. A client switches on `status`, never on a missing key.
 */
export type SessionAuthorityView =
  | { readonly status: "none" }
  | {
      readonly status: "valid";
      readonly project_policy: ResolvedProjectPolicy | null;
      readonly initial_scope: SessionScopeContract | null;
      readonly effective_scope: SessionScopeContract | null;
      readonly effective_scope_digest?: string;
      /**
       * The sequences of the applications that MOVED the effective scope.
       *
       * Named for what it holds rather than for applications in general: an
       * `ALLOW_ONCE` application is an application and does not move the scope,
       * so `applied_sequences` would have implied waivers were included. The
       * fold's own field is `moved_at_sequences` for the same reason.
       */
      readonly effective_scope_sequences: readonly number[];
    }
  | {
      readonly status: "unusable";
      readonly project_policy: ResolvedProjectPolicy | null;
      readonly initial_scope: SessionScopeContract | null;
      readonly reason: string;
      readonly at_sequence?: number;
    };

export interface PolicyIntrospection {
  readonly live: {
    readonly check_policy: {
      readonly applies_to: "ad_hoc_checks_and_future_sessions";
      readonly value: ResolvedChecksConfig;
    };
    readonly project_policy: {
      readonly applies_to: "future_sessions";
      /** `null` means no `project_policy` was configured. The wrapper stays. */
      readonly value: ResolvedProjectPolicy | null;
    };
  };
  /** `null` means the caller asked for no session, or none is active. */
  readonly session: null | {
    readonly applies_to: "session";
    readonly session_id: string;
    /**
     * The STORED snapshot a session-bound `check` consumes.
     *
     * `null` for a session that records none, which a pre-0.9 session does. A
     * session-bound `check` there reads LIVE configuration, so the renderer
     * must say that rather than presenting the live values as the session's
     * own: labelling a fresh `mergeChecksConfig` as this session's check policy
     * would be false for every session that has a snapshot and misleading for
     * every session that does not.
     */
    readonly check_policy: EvaluationSnapshot | null;
    readonly authority: SessionAuthorityView;
  };
}

export interface PolicyIntrospectionOptions {
  readonly repoRoot: string;
  readonly selector: PolicyIntrospectionSelector;
}

/**
 * Assemble the whole model.
 *
 * ## What each selector resolves to
 *
 *   `none`    -> `session: null`, by request.
 *   `active`  -> the active session, or `session: null` when none is active.
 *   `id`      -> that session, and a REFUSAL when it does not exist.
 *
 * The last two differ deliberately. Returning `null` for an unknown id would
 * make "you asked for something absent" indistinguishable from "nothing is
 * active", and an ambiguous absence is the thing the applicability wrappers
 * exist to prevent. `loadSession`'s existing `SessionNotFoundError` propagates.
 *
 * Live configuration is read for the live sections ONLY. The session sections
 * come from the session record, its stored snapshot and its expansion chain,
 * which is roadmap gate 2 as a property of this function rather than a
 * convention a caller has to remember.
 */
export async function resolvePolicyIntrospection(
  opts: PolicyIntrospectionOptions,
): Promise<PolicyIntrospection> {
  const config = await loadConfig(opts.repoRoot);
  // `mergeChecksConfig` is async because it detects frameworks from the
  // worktree, so the live check policy genuinely depends on the repository
  // state and not only on the file.
  const liveChecks = await mergeChecksConfig(config, opts.repoRoot);
  const live = {
    check_policy: {
      applies_to: "ad_hoc_checks_and_future_sessions" as const,
      value: liveChecks,
    },
    project_policy: {
      applies_to: "future_sessions" as const,
      value:
        config.project_policy === undefined ? null : resolveProjectPolicy(config.project_policy),
    },
  };

  const sessionId = await selectSessionId(opts.repoRoot, opts.selector);
  if (sessionId === null) {
    return { live, session: null };
  }

  // From the session record. `loadSession` parses and verifies, so everything
  // below is a verified fact rather than a hopeful read.
  const state = await loadSession(sessionId, opts.repoRoot);

  return {
    live,
    session: {
      applies_to: "session" as const,
      session_id: sessionId,
      check_policy: state.evaluation_snapshot ?? null,
      authority: await resolveAuthorityView(opts.repoRoot, sessionId, state.authority_snapshot),
    },
  };
}

async function selectSessionId(
  repoRoot: string,
  selector: PolicyIntrospectionSelector,
): Promise<string | null> {
  switch (selector.kind) {
    case "none":
      return null;
    case "id":
      return selector.session_id;
    case "active": {
      const lock = await loadActiveSessionLock(repoRoot);
      return lock === null ? null : lock.session_id;
    }
  }
}

async function resolveAuthorityView(
  repoRoot: string,
  sessionId: string,
  authority: AuthoritySnapshot | undefined,
): Promise<SessionAuthorityView> {
  if (authority === undefined) {
    // The zero-configuration path. One state, one spelling.
    return { status: "none" };
  }

  const project_policy = authority.policy ?? null;
  const initial_scope = authority.scope?.contract ?? null;

  // The scope check comes BEFORE the read, and the order is load-bearing.
  // `readExpansionChain` refuses `NO_DECLARED_SCOPE` on a policy-only session,
  // because a record there could not be folded against anything. Reading first
  // would send every policy-only session down the `unusable` path, which would
  // report a broken chain where there is simply no envelope.
  if (initial_scope === null) {
    return {
      status: "valid",
      project_policy,
      initial_scope: null,
      effective_scope: null,
      effective_scope_sequences: [],
    };
  }

  const chain = await readExpansionChain(repoRoot, sessionId);
  if (chain.kind === "refused") {
    return {
      status: "unusable",
      project_policy,
      initial_scope,
      reason: `${chain.reason} at ${chain.at_path}`,
    };
  }

  const fold = foldEffectiveScope(initial_scope, chain.events);
  if (fold.kind === "invalid") {
    return {
      status: "unusable",
      project_policy,
      initial_scope,
      reason: fold.chain_reason ?? fold.reason,
      ...(fold.at_sequence !== undefined ? { at_sequence: fold.at_sequence } : {}),
    };
  }

  return {
    status: "valid",
    project_policy,
    initial_scope,
    effective_scope: fold.contract,
    effective_scope_digest: effectiveScopeDigest(fold.contract),
    effective_scope_sequences: fold.moved_at_sequences,
  };
}
