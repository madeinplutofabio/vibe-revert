// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The three scope-expansion operations: request, decide, show.
//
// M 0.9.0 step 10b.
//
// =============================================================================
// Where the layers sit, and why
// =============================================================================
//
// `@viberevert/core` owns the FILESYSTEM: the chain reader, the verified
// append, and the lock capability. This module owns the OPERATION: resolving a
// delta into a complete contract, proving the relaxation is permitted,
// verifying and preserving the report a waiver cites, and resolving retry
// state. The commands own only presentation and flag parsing.
//
// That split follows `start-session.ts` calling `startSessionWithIo`, and it is
// why core can keep its rule that callers never supply a path.
//
// =============================================================================
// Everything that mutates takes the authority capability
// =============================================================================
//
// `withAuthorityLock` acquires `start.lock`, the same lock `start` and `end`
// take. Not a second lock: an `end` publishing a contribution while an
// expansion application is being written would interleave on one session's
// authority, which is the same reasoning `end-session.ts` records for sharing
// it with `start`.
//
// `showScope` takes NO lock. It is a read, and a read that refused whenever a
// start or an end was in flight would be worse than useless. It uses a
// stable-read protocol instead: head, read, head again, and a typed
// `authority_changed_during_read` when the two disagree. Equal heads prove no
// intervening APPEND, which is all 0.9 claims; a coherent rewrite is the 1.0
// threat.

import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

import {
  type AuthorityLockToken,
  appendExpansionEvent,
  type ExpansionAppendResult,
  type ExpansionStoreRefusal,
  expansionChainHead,
  getObject,
  loadSession,
  loadVerifiedSessionContribution,
  MAX_EXPANSION_SEQUENCE,
  PublicationFailure,
  type PublicationStage,
  putObject,
  readExpansionChain,
  withAuthorityLock,
} from "@viberevert/core";
import {
  type AllowOnceBinding,
  type AuthorityExpansionEvent,
  type AuthoritySnapshot,
  appliedAuthorityEvents,
  type EffectiveScopeFold,
  type ExpansionEvent,
  effectiveScopeDigest,
  expansionEventDigest,
  foldEffectiveScope,
  type IntendedApplication,
  initialAuthorityDigest,
  isScopePattern,
  permittedRelaxation,
  type RelaxationRefusalReason,
  ReportFileSchema,
  reportAuthorityStaleness,
  reportChangeGroups,
  reportViolationCandidateGroups,
  requiredExpansionCode,
  type SessionContributionFile,
  type SessionScopeContract,
  sameAppliedAuthority,
  waiversForContribution,
} from "@viberevert/session-format";
import { resolveNowForCliTimestamp } from "../runtime-env.js";
import { classifyChangeGroups, type ScopeEvaluationFailure } from "../scope-evaluator.js";

/**
 * What each refusal MUST carry, by code.
 *
 * Evidence is required at the PRODUCER, not defaulted at the renderer. The
 * previous shape was one interface with every field optional, and the renderer
 * compensated with `?? 0` and `?? ""`. Those fallbacks were unreachable, since
 * every producer already supplied what its message reads, and they fabricated
 * when reached: a missing sequence rendered as `sequence 0`, a missing
 * identifier as an empty string inside an otherwise confident sentence.
 * Invented evidence in a refusal is worse than no refusal, so the possibility
 * is removed here rather than guarded downstream.
 *
 * `Record<string, never>` means the message interpolates nothing.
 */
interface RefusalEvidence {
  readonly no_authority: Record<string, never>;
  readonly no_declared_scope: Record<string, never>;
  readonly chain_unreadable: { readonly detail: string; readonly at_path?: string };
  readonly chain_invalid: { readonly detail: string; readonly sequence?: number };
  readonly invalid_pattern: { readonly detail: string; readonly field: string };
  /**
   * An impermissible relaxation, and ONLY that.
   *
   * A failed evaluation is `scope_evaluation_failed`: it establishes nothing
   * about whether the proposal was permitted, so it cannot share this code.
   */
  readonly relaxation_refused: {
    readonly relaxation: RelaxationRefusalReason;
    readonly field?: string;
  };
  readonly scope_evaluation_failed: {
    /** WHICH scope could not be evaluated. Neither answer judges the proposal. */
    readonly evaluation: "base" | "proposed";
    readonly failure: ScopeEvaluationFailure["code"];
  };
  readonly no_delta: Record<string, never>;
  /**
   * The operation needs more chain sequences than remain. NOTHING was attempted.
   *
   * Distinct from `store_refused`, which reports an append the store rejected.
   * Here no append was made, so the honest claim is narrower.
   */
  readonly sequence_capacity_exhausted: {
    readonly required: number;
    readonly remaining: number;
  };
  readonly request_not_found: { readonly detail: string };
  readonly stale_request_base: { readonly detail: string };
  readonly already_decided: { readonly detail: string; readonly sequence: number };
  readonly application_conflict: { readonly detail: string; readonly sequence: number };
  readonly groups_required: Record<string, never>;
  readonly groups_not_permitted: { readonly detail: string };
  readonly report_required: Record<string, never>;
  readonly report_not_permitted: { readonly detail: string };
  readonly report_missing: Record<string, never>;
  /**
   * `source` separates the LIVE report from the PRESERVED object.
   *
   * Re-running `check` writes a new live report. It cannot restore a missing or
   * corrupt content-addressed object, so giving that advice for a
   * preserved-object failure would contradict the preservation guarantee.
   */
  readonly report_unreadable: {
    readonly detail: string;
    readonly source: "live" | "preserved";
  };
  readonly report_superseded: { readonly detail: string };
  readonly report_binding_mismatch: { readonly detail: string };
  readonly report_stale: { readonly detail: string };
  readonly group_not_in_report: { readonly change_group_id: string };
  readonly group_not_faulted: { readonly change_group_id: string };
  readonly group_already_waived: {
    readonly change_group_id: string;
    readonly sequence: number;
  };
  readonly group_not_violating_base: { readonly change_group_id: string };
  readonly group_still_violating_proposal: { readonly change_group_id: string };
  /** Separates "has not ended yet" from "a decision cites evidence the record lacks". */
  readonly contribution_unavailable: { readonly phase: "initial" | "resumption" };
  readonly store_refused: { readonly detail: string; readonly at_path?: string };
  /**
   * A record's publication failed where no earlier record of this operation
   * exists: the request, or either kind of decision.
   *
   * Separate from `store_refused`, which reports a STRUCTURED refusal and can
   * therefore say plainly that nothing was published. A thrown publication
   * failure cannot always say that: `link(2)` may report EEXIST after creating
   * the link, so the record may exist and the caller simply never learned it.
   * Before this existed those three sites let the exception escape, so an
   * operator saw a stack trace and no recovery advice at all for a state where
   * the advice is the entire difference between safe and unsafe.
   *
   * `record` drives that advice, because the retry semantics genuinely differ:
   * a retried decision is self-correcting, and a retried request is not.
   */
  readonly publication_failed: {
    readonly record: "request" | "decision";
    readonly publication: PublicationStatus;
    readonly at_path: string;
    readonly failure: PublicationFailure;
  };
  /**
   * The APPLICATION append failed, after its decision was durably published.
   *
   * Separate from `store_refused` because that code's copy says nothing was
   * published, which is true at the request, deny and decision sites and false
   * here: by the time this fires the decision exists on disk and a retry has
   * something to resume. Reporting this as `store_refused` told an operator
   * their ALLOW had vanished when half of it was recorded.
   *
   * `decision_sequence` is the record that DID land, so the operator can see it
   * and a retry can be understood as resumption rather than a second attempt.
   */
  readonly application_store_refused: {
    readonly decision_sequence: number;
    readonly cause: ApplicationFailureCause;
  };
  readonly authority_changed_during_read: { readonly detail: string };
}

/**
 * What an application failure establishes about publication, per stage.
 *
 * DERIVED from `PublicationStage`, which core owns, so a fifth stage fails
 * `pnpm typecheck` here until someone decides what it proves. There is
 * deliberately no default and no catch-all: an unconsidered stage must not
 * inherit "definite", because the whole reason `publication` exists is that
 * knowing where an operation stopped is not knowing what it accomplished.
 */
const PUBLICATION_CERTAINTY = {
  temp_write: "not_published_by_this_attempt",
  verification_rejected: "not_published_by_this_attempt",
  verification_io: "not_published_by_this_attempt",
  publication: "indeterminate",
} as const satisfies Record<PublicationStage, "not_published_by_this_attempt" | "indeterminate">;

/**
 * A stage paired with what it proves, as one union rather than two fields.
 *
 * Built FROM the table above, so the pairing cannot drift: there is no second
 * place where a stage and a certainty are written down together.
 */
export type PublicationStatus = {
  [S in PublicationStage]: {
    readonly stage: S;
    readonly certainty: (typeof PUBLICATION_CERTAINTY)[S];
  };
}[PublicationStage];

function publicationStatus(stage: PublicationStage): PublicationStatus {
  // The cast is over the PAIRING, which the table fixes, not over the stage.
  return { stage, certainty: PUBLICATION_CERTAINTY[stage] } as PublicationStatus;
}

/**
 * Why an application append failed, keeping the two channels distinct.
 *
 * A structured refusal happens BEFORE any temp is prepared, so it has no
 * publication stage and must not be given a manufactured one. A thrown
 * `PublicationFailure` has a stage and therefore a certainty. `detail` is the
 * underlying cause's message, retained for diagnostics; the renderer owns the
 * explanation and does not paste it into the recovery instruction.
 */
export type ApplicationFailureCause =
  | {
      /**
       * `reason` is the store's OWN enum, not a string.
       *
       * A string would let a ninth store refusal arrive with no recovery
       * advice written for it and no diagnostic anywhere: the renderer switches
       * exhaustively over this union, so a new reason fails `pnpm typecheck`
       * until someone decides what to tell an operator about it.
       */
      readonly kind: "store_refused";
      readonly reason: ExpansionStoreRefusal;
      readonly at_path: string;
    }
  | {
      /**
       * The ORIGINAL exception, retained rather than flattened to a message.
       *
       * Reducing it to `cause.message` discarded the errno, the syscall and the
       * stage's relationship to them, which is most of what a diagnosis needs.
       * The renderer decides what of this is appropriate to show; it is never
       * rendered wholesale, and the stack never reaches a user.
       *
       * This makes a refusal non-serializable, which is acceptable because a
       * refusal returns before any `--json` branch. If that ever changes, this
       * field is what has to be projected rather than stringified.
       */
      readonly kind: "publication_failed";
      readonly publication: PublicationStatus;
      readonly at_path: string;
      readonly failure: PublicationFailure;
    };

export type ScopeOperationRefusalCode = keyof RefusalEvidence;

/**
 * Every refusal code, as a runtime list for exhaustive iteration.
 *
 * Tied to `RefusalEvidence` in BOTH directions below, so a code added to one
 * and not the other fails `pnpm typecheck` rather than failing nothing.
 */
export const SCOPE_OPERATION_REFUSALS = [
  "no_authority",
  "no_declared_scope",
  "chain_unreadable",
  "chain_invalid",
  "invalid_pattern",
  "relaxation_refused",
  "scope_evaluation_failed",
  "no_delta",
  "sequence_capacity_exhausted",
  "request_not_found",
  "stale_request_base",
  "already_decided",
  "application_conflict",
  "groups_required",
  "groups_not_permitted",
  "report_required",
  "report_not_permitted",
  "report_missing",
  "report_unreadable",
  "report_superseded",
  "report_binding_mismatch",
  "report_stale",
  "group_not_in_report",
  "group_not_faulted",
  "group_already_waived",
  "group_not_violating_base",
  "group_still_violating_proposal",
  "contribution_unavailable",
  "store_refused",
  "publication_failed",
  "application_store_refused",
  "authority_changed_during_read",
] as const;

type MustBeNever<T extends never> = T;
type _ListedCodesAreDeclared = MustBeNever<
  Exclude<(typeof SCOPE_OPERATION_REFUSALS)[number], ScopeOperationRefusalCode>
>;
type _DeclaredCodesAreListed = MustBeNever<
  Exclude<ScopeOperationRefusalCode, (typeof SCOPE_OPERATION_REFUSALS)[number]>
>;

/**
 * A refusal: a code, and exactly the evidence that code's message interpolates.
 *
 * A discriminated union rather than one all-optional interface, so `switch
 * (refusal.code)` narrows to the evidence actually present and the renderer has
 * no field to default.
 *
 * The evidence-free arms are built WITHOUT the intersection. `Record<string,
 * never>` is the right PARAMETER type, because it forces `{}` at the producer,
 * but intersecting it with `{ code: C }` forbids every string property
 * including `code`, which makes the arm uninhabitable. The cast in `refuse()`
 * hid that: the compiler accepting the implementation did not prove the union
 * members could be constructed. The positive controls in
 * `scope-refusal-evidence.test.ts` now prove it without a cast.
 */
export type ScopeOperationRefusal = {
  [C in ScopeOperationRefusalCode]: RefusalEvidence[C] extends Record<string, never>
    ? { readonly code: C }
    : { readonly code: C } & RefusalEvidence[C];
}[ScopeOperationRefusalCode];

/**
 * Rejects a UNION, admitting only a single literal code.
 *
 * Without it, `C` inferring as a union makes `RefusalEvidence[C]` a union of
 * evidence shapes, and a literal satisfying one arm is accepted for another: a
 * measured hole, not a theoretical one. The distributive conditional maps every
 * member of a union to `never`, so only a single code survives.
 */
type SingleCode<T, All = T> = T extends unknown ? ([All] extends [T] ? T : never) : never;

/**
 * Chain records each operation still needs, as PRODUCTION values.
 *
 * Exported because a test restating them proves nothing: the first version of
 * the boundary tests carried its own copy, and charging a resumed ALLOW two
 * slots instead of one left every one of them green. A test can only observe a
 * cost it imports.
 *
 * A request needs two, its own record plus a decision it must be able to
 * receive. A denial needs one and applies nothing. An ALLOW needs a decision
 * and an application, so a resumption needs only the application: its decision
 * is already recorded, and demanding two slots it no longer has would strand it
 * permanently.
 */
export const SEQUENCES_FOR_REQUEST = 2;
export const SEQUENCES_FOR_DENY = 1;
export function sequencesForAllow(decisionAlreadyRecorded: boolean): number {
  return decisionAlreadyRecorded ? 1 : 2;
}

/**
 * Whether `required` more records fit after `head`.
 *
 * A CHECK, NOT A RESERVATION. Passing it means the capacity existed when the
 * head was read, under the lock this operation holds. It does not hold that
 * capacity open: a later operation on the SAME session can consume the
 * remaining slot, so a request accepted with two slots left can still become
 * impossible to approve. Reserving would mean writing a placeholder record,
 * which is a chain entry claiming something never decided.
 *
 * `MAX_EXPANSION_SEQUENCE` is imported rather than restated. The store enforces
 * it too, and remains the final backstop: this preflight exists so an ALLOW
 * cannot publish a decision whose application has nowhere to go, not to replace
 * the store's own guard.
 *
 * Pure, so the boundaries are tested as arithmetic instead of by building
 * thousands of records.
 */
export function capacityShortfall(
  headSequence: number | null,
  required: number,
): { readonly required: number; readonly remaining: number } | null {
  const remaining = MAX_EXPANSION_SEQUENCE - (headSequence ?? 0);
  return required > remaining ? { required, remaining } : null;
}

/**
 * The two `refuse()` guarantees, asserted where they live.
 *
 * `refuse` is module-private, so a test file cannot call it with a bad
 * argument. These sit beside it for the same reason the registry ties above do:
 * a compile-time guarantee is only enforceable from inside the compilation that
 * has the symbol. The union-shape half is covered from the test file, which can
 * see `ScopeOperationRefusal`.
 */
type _UnionCodeIsRejected = MustBeNever<SingleCode<"no_authority" | "no_delta">>;
type _EvidenceCannotCarryTheDiscriminator = MustBeNever<
  {
    readonly change_group_id: string;
    readonly code: "already_decided";
  } extends RefusalEvidence["group_not_faulted"] & { readonly code?: never }
    ? "evidence carrying a discriminator was accepted"
    : never
>;

function refuse<C extends ScopeOperationRefusalCode>(
  code: SingleCode<C>,
  // `code?: never` keeps the discriminator out of the evidence. Structural
  // typing lets a VARIABLE carry extra properties where an object literal would
  // be refused, so without this a `code` on the evidence would survive the
  // spread and silently replace the intended one.
  evidence: RefusalEvidence[C] & { readonly code?: never },
): { readonly outcome: "refused"; readonly refusal: ScopeOperationRefusal } {
  // The ONLY cast in this module. `SingleCode` is what makes it sound: `C` is a
  // single literal here, so the constructed object IS that code's arm of the
  // union. The compiler cannot see through the mapped type to prove it, and
  // widening the parameter to the union instead would let a producer pass
  // another code's evidence, which is the defect being closed.
  //
  // `code` is spread LAST so it cannot be overwritten even if one slipped in.
  return { outcome: "refused", refusal: { ...evidence, code } as ScopeOperationRefusal };
}

// =============================================================================
// Shared session context
// =============================================================================

interface SessionAuthorityContext {
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly authority: AuthoritySnapshot;
  readonly contract: SessionScopeContract;
  readonly events: readonly AuthorityExpansionEvent[];
  readonly fold: Extract<EffectiveScopeFold, { kind: "folded" }>;
  readonly ended: boolean;
  readonly contributionSha256: string | undefined;
  readonly contributionPath: string | undefined;
  readonly checkpointId: string;
  readonly endedAt: string | undefined;
}

type LoadOutcome =
  | { readonly outcome: "loaded"; readonly context: SessionAuthorityContext }
  | { readonly outcome: "refused"; readonly refusal: ScopeOperationRefusal };

/**
 * Load a session's authority and fold its chain.
 *
 * Refuses rather than inventing anything when there is no authority to widen:
 * a session with no snapshot, or one whose snapshot declares only a policy,
 * has no envelope, and an expansion widens an envelope.
 */
async function loadSessionAuthority(repoRoot: string, sessionId: string): Promise<LoadOutcome> {
  const state = await loadSession(sessionId, repoRoot);
  const authority = state.authority_snapshot;
  if (authority === undefined) {
    return refuse("no_authority", {});
  }
  const contract = authority.scope?.contract;
  if (contract === undefined) {
    return refuse("no_declared_scope", {});
  }

  const chain = await readExpansionChain(repoRoot, sessionId);
  if (chain.kind === "refused") {
    // The store's own `detail` is a zod or I/O message and is not carried: the
    // reason and the path are what an operator acts on, and the command's copy
    // supplies the sentence.
    return refuse("chain_unreadable", { detail: chain.reason, at_path: chain.at_path });
  }

  const fold = foldEffectiveScope(contract, chain.events);
  if (fold.kind === "invalid") {
    return refuse("chain_invalid", {
      detail: fold.chain_reason ?? fold.reason,
      ...(fold.at_sequence !== undefined ? { sequence: fold.at_sequence } : {}),
    });
  }

  return {
    outcome: "loaded",
    context: {
      repoRoot,
      sessionId,
      authority,
      contract,
      events: chain.events,
      fold,
      ended: state.ended_at !== undefined,
      contributionSha256: state.contribution_sha256,
      contributionPath: state.contribution_path,
      checkpointId: state.checkpoint_id,
      endedAt: state.ended_at,
    },
  };
}

// =============================================================================
// Request
// =============================================================================

/** What the flags express: a DELTA, never a whole contract. */
export interface ScopeDelta {
  readonly allow: readonly string[];
  readonly maxFiles?: number;
  readonly maxChangeGroups?: number;
  readonly maxDeletions?: number;
}

export interface RequestExpansionOptions {
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly delta: ScopeDelta;
  readonly reason?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export type RequestExpansionOutcome =
  | {
      readonly outcome: "requested";
      readonly sequence: number;
      readonly digest: string;
      readonly proposed: SessionScopeContract;
      readonly baseDigest: string;
      readonly cleanup: "complete" | "incomplete";
      readonly tempPath: string;
    }
  | { readonly outcome: "refused"; readonly refusal: ScopeOperationRefusal };

/**
 * Resolve a delta against a base contract into the complete proposed contract.
 *
 * The record carries a WHOLE contract, not a patch, so this is where a
 * convenience delta becomes the thing that gets persisted. The relaxation check
 * then runs over the result regardless: the check is the authority and this
 * resolution is convenience, so a programmatic caller that builds a contract
 * directly is held to the same rule.
 */
export function applyScopeDelta(
  base: SessionScopeContract,
  delta: ScopeDelta,
): SessionScopeContract {
  const allowed = [...new Set([...base.paths.allowed, ...delta.allow])].sort();
  const limits = base.limits;
  const nextLimits = {
    ...((delta.maxFiles ?? limits?.max_files) !== undefined
      ? { max_files: delta.maxFiles ?? limits?.max_files }
      : {}),
    ...((delta.maxChangeGroups ?? limits?.max_change_groups) !== undefined
      ? { max_change_groups: delta.maxChangeGroups ?? limits?.max_change_groups }
      : {}),
    ...((delta.maxDeletions ?? limits?.max_deletions) !== undefined
      ? { max_deletions: delta.maxDeletions ?? limits?.max_deletions }
      : {}),
    ...(limits?.deletion_denied !== undefined ? { deletion_denied: limits.deletion_denied } : {}),
  };
  return {
    paths: { allowed, denied: [...base.paths.denied], protected: [...base.paths.protected] },
    ...(Object.keys(nextLimits).length > 0 ? { limits: nextLimits } : {}),
  } as SessionScopeContract;
}

export async function requestExpansion(
  opts: RequestExpansionOptions,
): Promise<RequestExpansionOutcome> {
  for (const pattern of opts.delta.allow) {
    if (!isScopePattern(pattern)) {
      return refuse("invalid_pattern", { detail: pattern, field: "paths.allowed" });
    }
  }

  const loaded = await loadSessionAuthority(opts.repoRoot, opts.sessionId);
  if (loaded.outcome === "refused") return loaded;
  const ctx = loaded.context;

  const proposed = applyScopeDelta(ctx.fold.contract, opts.delta);
  const verdict = permittedRelaxation(ctx.fold.contract, proposed);
  if (verdict.kind === "refused") {
    return verdict.reason === "NO_OP"
      ? refuse("no_delta", {})
      : refuse("relaxation_refused", {
          relaxation: verdict.reason,
          ...(verdict.field !== undefined ? { field: verdict.field } : {}),
        });
  }

  const requestedAt = resolveNowForCliTimestamp(opts.env);
  const event: ExpansionEvent = {
    kind: "request",
    source: { kind: "cli" },
    requested_at: requestedAt,
    base_effective_scope_digest: ctx.fold.digest,
    proposed_scope: proposed,
    ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
  };

  return withAuthorityLock(
    {
      repoRoot: opts.repoRoot,
      command: `viberevert scope request --session ${opts.sessionId}`,
      startedAt: requestedAt,
      pid: process.pid,
      host: hostname(),
    },
    async (token) => {
      // The head is read HERE, inside the lock, and not taken from the `ctx`
      // loaded before it. Two concurrent requests reading the same pre-lock
      // count could both pass a check only one of them fits.
      //
      // A request costs TWO: its own record, and a decision it must be able to
      // receive. A request that can never be decided is a chain entry with no
      // reachable outcome.
      //
      // A read the store refuses FAILS CLOSED, with the store's own reason. It
      // must not fall through to the append: the append performs its OWN read,
      // and a transient failure that cleared in between would let a record
      // publish with no capacity check ever having succeeded. The store's cap
      // is the final backstop, not a substitute for a preflight that ran.
      const beforeAppend = await readExpansionChain(opts.repoRoot, opts.sessionId);
      if (beforeAppend.kind === "refused") {
        return refuse("chain_unreadable", {
          detail: beforeAppend.reason,
          at_path: beforeAppend.at_path,
        });
      }
      const shortfall = capacityShortfall(
        expansionChainHead(beforeAppend.events)?.sequence ?? null,
        SEQUENCES_FOR_REQUEST,
      );
      if (shortfall !== null) return refuse("sequence_capacity_exhausted", shortfall);

      let appended: ExpansionAppendResult;
      try {
        appended = await appendExpansionEvent(token, {
          repoRoot: opts.repoRoot,
          sessionId: opts.sessionId,
          event,
        });
      } catch (err) {
        if (!(err instanceof PublicationFailure)) throw err;
        return refuse("publication_failed", {
          record: "request",
          publication: publicationStatus(err.stage),
          at_path: err.targetPath,
          failure: err,
        });
      }
      if (appended.kind === "refused") {
        return refuse("store_refused", {
          detail: appended.reason,
          at_path: appended.at_path,
        });
      }
      return {
        outcome: "requested" as const,
        sequence: appended.event.sequence,
        digest: appended.digest,
        proposed,
        baseDigest: ctx.fold.digest,
        cleanup: appended.cleanup,
        tempPath: appended.tempPath,
      };
    },
  );
}

// =============================================================================
// Decide
// =============================================================================

export interface DecideExpansionOptions {
  readonly repoRoot: string;
  readonly sessionId: string;
  /** The request digest. REQUIRED: `scope show` is how a lost one is found. */
  readonly requestDigest: string;
  readonly allow: boolean;
  /** Required for an ALLOW_ONCE, refused otherwise. */
  readonly reportId?: string;
  /** Required for an ALLOW_ONCE, refused otherwise. */
  readonly groupIds?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export type DecideExpansionOutcome =
  | {
      readonly outcome: "decided";
      readonly decision: "ALLOW" | "DENY";
      readonly decisionSequence: number;
      /** Absent on a DENY, which is never applied. */
      readonly applicationSequence?: number;
      /** True when a prior decision was reused and only the application ran. */
      readonly resumed: boolean;
      readonly cleanup: "complete" | "incomplete";
    }
  | { readonly outcome: "already_applied"; readonly applicationSequence: number }
  | { readonly outcome: "refused"; readonly refusal: ScopeOperationRefusal };

/** The report path a session-bound `check` writes. One file, overwritten. */
function sessionReportPath(repoRoot: string, sessionId: string): string {
  return join(repoRoot, ".viberevert", "sessions", sessionId, "report.json");
}

interface VerifiedWaiverEvidence {
  readonly binding: AllowOnceBinding;
}

type WaiverOutcome =
  | { readonly ok: true; readonly evidence: VerifiedWaiverEvidence }
  | { readonly ok: false; readonly refusal: ScopeOperationRefusal };

/** The verification half, which produces no binding of its own. */
type WaiverVerifyOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: ScopeOperationRefusal };

/**
 * Verify the report a waiver cites, preserve its exact bytes, and build the
 * complete binding.
 *
 * ## One buffer, start to finish
 *
 * `report.json` is read ONCE into a `Buffer`. That buffer is parsed, every
 * check runs against it, and those same bytes go to `putObject`. There is no
 * second read, so there is no window in which the artifact that was verified
 * and the artifact that was preserved can differ.
 *
 * ## Why `--report` is required
 *
 * A session-bound report lives at one path that every later `check` overwrites.
 * Reading whatever is there would silently authorize a NEWER report than the
 * operator reviewed. Comparing the file's own `report_id` against the supplied
 * one turns that into `report_superseded`, a loud refusal.
 *
 * ## Why the bytes are preserved
 *
 * `report_id` alone cannot survive the next `check`. `getObject` rehashes on
 * every read, so once the bytes are in the store the approval evidence is
 * re-verifiable permanently rather than at write time only. The digest is a
 * LIVE REFERENCE; see `object-store.ts`.
 */
async function verifyAndPreserveWaiverReport(args: {
  readonly ctx: SessionAuthorityContext;
  readonly reportId: string;
  readonly groupIds: readonly string[];
  readonly proposed: SessionScopeContract;
  readonly baseDigest: string;
  readonly contribution: SessionContributionFile;
  readonly contributionSha256: string;
}): Promise<WaiverOutcome> {
  let bytes: Buffer;
  try {
    bytes = await readFile(sessionReportPath(args.ctx.repoRoot, args.ctx.sessionId));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: false, refusal: refuse("report_missing", {}).refusal }
      : {
          ok: false,
          refusal: refuse("report_unreadable", { detail: (err as Error).message, source: "live" })
            .refusal,
        };
  }

  const verified = await verifyWaiverReportBytes({ ...args, bytes, source: "live" });
  if (!verified.ok) return verified;

  // Preserve the EXACT verified bytes before anything is published. A crash
  // between here and the decision leaves an orphan object, which is harmless:
  // content-addressed, idempotent, and the retry stores identical bytes.
  const sourceReportSha256 = await putObject(args.ctx.repoRoot, bytes);

  return {
    ok: true,
    evidence: {
      binding: {
        report_id: args.reportId,
        source_report_sha256: sourceReportSha256,
        source_contribution_sha256: args.contributionSha256,
        change_group_ids: [...new Set(args.groupIds)].sort(),
      },
    },
  };
}

/**
 * Every waiver check, against bytes the caller already holds.
 *
 * Split out so RESUMPTION re-runs the same checks against the PRESERVED object
 * rather than trusting the decision record. A resumed application is
 * reconstruction, not blind trust: `getObject` rehashes on every read, the
 * bytes are re-parsed, and everything that does not concern the live file is
 * checked again. Only the live-file steps are skipped, because the live file is
 * no longer the evidence.
 */
async function verifyWaiverReportBytes(args: {
  readonly ctx: SessionAuthorityContext;
  readonly reportId: string;
  readonly groupIds: readonly string[];
  readonly proposed: SessionScopeContract;
  readonly baseDigest: string;
  readonly contribution: SessionContributionFile;
  readonly contributionSha256: string;
  readonly bytes: Buffer;
  /**
   * WHERE these bytes came from.
   *
   * Shared by fresh verification and by resumption, so its parse and schema
   * failures must not inherit live-report advice while reading a preserved
   * object: re-running `check` writes a new live report and cannot repair a
   * content-addressed one.
   */
  readonly source: "live" | "preserved";
}): Promise<WaiverVerifyOutcome> {
  const { ctx, reportId, groupIds, proposed, baseDigest, bytes } = args;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    return {
      ok: false,
      refusal: refuse("report_unreadable", { detail: (err as Error).message, source: args.source })
        .refusal,
    };
  }
  const parsed = ReportFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      refusal: refuse("report_unreadable", { detail: parsed.error.message, source: args.source })
        .refusal,
    };
  }
  const report = parsed.data;

  // 2. The operator's citation, against the file that is actually there.
  if (report.report_id !== reportId) {
    return {
      ok: false,
      refusal: refuse("report_superseded", {
        detail: `the report at this session is ${report.report_id}, not ${reportId}`,
      }).refusal,
    };
  }

  const binding = report.authority_evaluation_binding;
  if (binding === undefined) {
    return {
      ok: false,
      refusal: refuse("report_binding_mismatch", {
        detail: "the report records no authority evaluation",
      }).refusal,
    };
  }

  // 3, 4, 5: contribution, session-start authority, and the base this request
  // was computed against. Three distinct claims, not one restated.
  if (report.source_contribution_sha256 !== args.contributionSha256) {
    return {
      ok: false,
      refusal: refuse("report_binding_mismatch", {
        detail: "the report describes a different contribution",
      }).refusal,
    };
  }
  // Derived from the SNAPSHOT rather than read off the first chain record, so
  // the check does not depend on the chain being non-empty and cannot inherit a
  // value a record supplied.
  const expectedAuthority = initialAuthorityDigest(ctx.sessionId, ctx.authority);
  if (binding.initial_authority_digest !== expectedAuthority) {
    return {
      ok: false,
      refusal: refuse("report_binding_mismatch", {
        detail: "the report was judged against a different session-start authority",
      }).refusal,
    };
  }
  if (binding.governing_scope_digest !== baseDigest) {
    return {
      ok: false,
      refusal: refuse("report_binding_mismatch", {
        detail:
          "the report was judged against a different effective scope than this request was computed from",
      }).refusal,
    };
  }

  // 6, 7: the report's own account of applied authority, and whether anything
  // has landed since. Requests and denials never make a report stale.
  const actualApplied = appliedAuthorityEvents(ctx.events);
  const recorded = binding.applied_authority_events;
  // M 0.9.0 step 12 routed this through the shared comparison instead of a
  // second inline copy. The copy compared two of the record's three fields, and
  // adding `application` to the record would have left it silently weaker than
  // the staleness check it sits next to.
  if (!sameAppliedAuthority(recorded, actualApplied)) {
    return {
      ok: false,
      refusal: refuse("report_binding_mismatch", {
        detail: "the report's applied-authority list does not match the chain",
      }).refusal,
    };
  }
  const staleness = reportAuthorityStaleness(report, ctx.events);
  if (staleness.kind !== "current") {
    return {
      ok: false,
      refusal: refuse("report_stale", {
        detail:
          staleness.kind === "no_authority"
            ? "the report records no authority evaluation"
            : `${String(staleness.added.length)} applied authority event(s) landed after it was written`,
      }).refusal,
    };
  }

  // 8, 9: every named group is in the report, and the report faulted it.
  const named = reportChangeGroups(report);
  const faulted = reportViolationCandidateGroups(report);
  for (const groupId of groupIds) {
    if (!named.has(groupId)) {
      return {
        ok: false,
        refusal: refuse("group_not_in_report", { change_group_id: groupId }).refusal,
      };
    }
    if (!faulted.has(groupId)) {
      return {
        ok: false,
        refusal: refuse("group_not_faulted", { change_group_id: groupId }).refusal,
      };
    }
  }

  // 10: no group an earlier waiver already covers. A second waiver over one
  // group would be a second record claiming the same thing.
  for (const prior of waiversForContribution(ctx.events, args.contributionSha256)) {
    for (const groupId of groupIds) {
      if (prior.binding.change_group_ids.includes(groupId)) {
        return {
          ok: false,
          refusal: refuse("group_already_waived", {
            change_group_id: groupId,
            sequence: prior.sequence,
          }).refusal,
        };
      }
    }
  }

  // 11: the proposal has FORCE. Every named group must violate the base and
  // stop violating the proposal, so a waiver cannot be broader than the scope
  // that was asked for, and `proposed_scope` is not decoration on an
  // ALLOW_ONCE.
  const underBase = classifyChangeGroups(ctx.fold.contract, args.contribution);
  if (!underBase.ok) {
    return {
      ok: false,
      refusal: refuse("scope_evaluation_failed", {
        evaluation: "base",
        failure: underBase.failure.code,
      }).refusal,
    };
  }
  const underProposal = classifyChangeGroups(proposed, args.contribution);
  if (!underProposal.ok) {
    return {
      ok: false,
      refusal: refuse("scope_evaluation_failed", {
        evaluation: "proposed",
        failure: underProposal.failure.code,
      }).refusal,
    };
  }
  for (const groupId of groupIds) {
    if (underBase.candidacy.get(groupId) !== true) {
      return {
        ok: false,
        refusal: refuse("group_not_violating_base", { change_group_id: groupId }).refusal,
      };
    }
    if (underProposal.candidacy.get(groupId) === true) {
      return {
        ok: false,
        refusal: refuse("group_still_violating_proposal", { change_group_id: groupId }).refusal,
      };
    }
  }

  // Every check passed. The BINDING is built by whichever caller holds the
  // bytes, because only the fresh path stores them and only it knows the digest.
  return { ok: true };
}

function sameBinding(a: AllowOnceBinding, b: AllowOnceBinding): boolean {
  return (
    a.report_id === b.report_id &&
    a.source_report_sha256 === b.source_report_sha256 &&
    a.source_contribution_sha256 === b.source_contribution_sha256 &&
    a.change_group_ids.length === b.change_group_ids.length &&
    a.change_group_ids.every((id, i) => id === b.change_group_ids[i])
  );
}

function sameIntended(a: IntendedApplication, b: IntendedApplication): boolean {
  if (a.application !== b.application) return false;
  if (a.application !== "ALLOW_ONCE" || b.application !== "ALLOW_ONCE") return true;
  return sameBinding(a.allow_once, b.allow_once);
}

/**
 * Decide a request, and apply it when permitted.
 *
 * ## Deciding and applying are separate RECORDS, written in one hold
 *
 * Locked decision 5 keeps the decision and the application distinct, which is
 * about records rather than invocations. Both are published inside one lock,
 * each fully verified before its own publication.
 *
 * A crash between the two leaves a decision with no application. That is a
 * VALID PARTIAL STATE, not a poisoned one: the fold ignores a decision nothing
 * references. Re-running resumes it, and because the decision carries the
 * COMPLETE intended application, the resumed run rebuilds the application from
 * the decision plus the preserved object. It never re-reads the mutable
 * `report.json` and never asks the operator for the groups again.
 *
 * ## The application mode is fixed at decision time
 *
 * An active session decides `EXPAND_SESSION_SCOPE`; an ended one decides
 * `ALLOW_ONCE`. That is read ONCE, under the lock, and recorded. Deriving it at
 * application time would be unsafe across exactly the crash above: a decision
 * taken while active, a crash, a `viberevert end`, and the retry would derive
 * `ALLOW_ONCE` for a decision that said otherwise.
 *
 * The consequence, stated so it cannot be mistaken for a general route: a
 * previously recorded active-session decision MAY complete after the session
 * ends, solely as retry recovery. A new post-end decision cannot choose
 * `EXPAND_SESSION_SCOPE`.
 */
export async function decideExpansion(
  opts: DecideExpansionOptions,
): Promise<DecideExpansionOutcome> {
  // Loaded WITHOUT the lock, only to refuse early on a session that has no
  // authority to widen. `decideLocked` re-reads under the lock and reasons
  // about that state, never this one.
  const loaded = await loadSessionAuthority(opts.repoRoot, opts.sessionId);
  if (loaded.outcome === "refused") return loaded;

  const startedAt = resolveNowForCliTimestamp(opts.env);
  return withAuthorityLock(
    {
      repoRoot: opts.repoRoot,
      command: `viberevert scope decide --session ${opts.sessionId}`,
      startedAt,
      pid: process.pid,
      host: hostname(),
    },
    (token) => decideLocked(token, opts, startedAt),
  );
}

/**
 * Re-verify a recorded waiver against its PRESERVED report object.
 *
 * Runs on resumption. Checks 1 to 3 of the fresh path are skipped because they
 * concern the live `report.json`, which is no longer the evidence; everything
 * else is re-run, including the staleness comparison against the chain as it
 * stands now.
 */
async function reverifyPreservedWaiver(
  ctx: SessionAuthorityContext,
  binding: AllowOnceBinding,
  /** The proposed contract of the request this decision answered. */
  proposed: SessionScopeContract,
): Promise<{ readonly outcome: "verified" } | ReturnType<typeof refuse>> {
  if (
    ctx.contributionPath === undefined ||
    ctx.contributionSha256 === undefined ||
    ctx.endedAt === undefined
  ) {
    return refuse("contribution_unavailable", { phase: "resumption" });
  }

  let bytes: Buffer;
  try {
    bytes = await getObject(ctx.repoRoot, binding.source_report_sha256);
  } catch (err) {
    // ObjectNotFoundError or ObjectCorruptionError. Either way the evidence the
    // decision cited is not there, and applying it would waive groups against a
    // report nobody can read.
    return refuse("report_unreadable", {
      detail: `the preserved report object ${binding.source_report_sha256} is unusable: ${(err as Error).message}`,
      source: "preserved",
    });
  }

  const contribution = await loadVerifiedSessionContribution(ctx.repoRoot, {
    path: ctx.contributionPath,
    sha256: ctx.contributionSha256,
    expected: {
      sessionId: ctx.sessionId,
      checkpointId: ctx.checkpointId,
      endedAt: ctx.endedAt,
    },
  });

  const verified = await verifyWaiverReportBytes({
    ctx,
    reportId: binding.report_id,
    groupIds: binding.change_group_ids,
    proposed,
    baseDigest: ctx.fold.digest,
    contribution,
    contributionSha256: ctx.contributionSha256,
    bytes,
    source: "preserved",
  });
  if (!verified.ok) return { outcome: "refused", refusal: verified.refusal };
  return { outcome: "verified" };
}

async function decideLocked(
  token: AuthorityLockToken,
  opts: DecideExpansionOptions,
  decidedAt: string,
): Promise<DecideExpansionOutcome> {
  // Re-read under the lock. The context above was loaded without it, so the
  // chain may have moved; everything below must reason about the state the lock
  // protects, not the state that was observed before taking it.
  const fresh = await loadSessionAuthority(opts.repoRoot, opts.sessionId);
  if (fresh.outcome === "refused") return fresh;
  const live = fresh.context;

  const requestEntry = live.events.find(
    (event) => expansionEventDigest(event) === opts.requestDigest,
  );
  if (requestEntry === undefined || requestEntry.event.kind !== "request") {
    return refuse("request_not_found", { detail: opts.requestDigest });
  }
  const request = requestEntry.event;

  // Existing decision and application for THIS request, which is what makes a
  // retry resolvable rather than a guess.
  const existingDecision = live.events.find(
    (event) => event.event.kind === "decision" && event.event.request_digest === opts.requestDigest,
  );
  const existingDecisionDigest =
    existingDecision === undefined ? undefined : expansionEventDigest(existingDecision);
  const existingApplication =
    existingDecisionDigest === undefined
      ? undefined
      : live.events.find(
          (event) =>
            event.event.kind === "application" &&
            event.event.decision_digest === existingDecisionDigest,
        );

  const wanted: "ALLOW" | "DENY" = opts.allow ? "ALLOW" : "DENY";

  // A DENY writes only a decision, so there is nothing to resume and nothing to
  // apply.
  if (!opts.allow) {
    if (opts.reportId !== undefined || (opts.groupIds ?? []).length > 0) {
      return refuse("report_not_permitted", {
        detail: "a denial applies nothing, so it takes neither a report nor a group",
      });
    }
    if (existingDecision !== undefined) {
      const existing = existingDecision.event;
      return existing.kind === "decision" && existing.decision === "DENY"
        ? {
            outcome: "decided",
            decision: "DENY",
            decisionSequence: existingDecision.sequence,
            resumed: true,
            cleanup: "complete",
          }
        : refuse("already_decided", {
            detail: existing.kind === "decision" ? existing.decision : existing.kind,
            sequence: existingDecision.sequence,
          });
    }
    // A DENY writes one record and applies nothing, so it needs one slot. Placed
    // AFTER `already_decided`, so a decision that already exists stays an
    // answer about the decision rather than becoming a capacity refusal.
    const denyShortfall = capacityShortfall(
      expansionChainHead(live.events)?.sequence ?? null,
      SEQUENCES_FOR_DENY,
    );
    if (denyShortfall !== null) return refuse("sequence_capacity_exhausted", denyShortfall);

    let denial: ExpansionAppendResult;
    try {
      denial = await appendExpansionEvent(token, {
        repoRoot: opts.repoRoot,
        sessionId: opts.sessionId,
        event: {
          kind: "decision",
          request_digest: opts.requestDigest,
          decided_at: decidedAt,
          decision: "DENY",
          reason_codes: [requiredExpansionCodeOrThrow("DENY")],
          source: { kind: "cli" },
        },
      });
    } catch (err) {
      if (!(err instanceof PublicationFailure)) throw err;
      // A DENY is ONE record, so an indeterminate outcome here is the whole
      // operation. A retry is safe either way, which the copy says rather than
      // leaving an operator to guess whether a final denial took effect.
      return refuse("publication_failed", {
        record: "decision",
        publication: publicationStatus(err.stage),
        at_path: err.targetPath,
        failure: err,
      });
    }
    if (denial.kind === "refused") {
      return refuse("store_refused", { detail: denial.reason, at_path: denial.at_path });
    }
    return {
      outcome: "decided",
      decision: "DENY",
      decisionSequence: denial.event.sequence,
      resumed: false,
      cleanup: denial.cleanup,
    };
  }

  // ---- ALLOW: build the COMPLETE intended application --------------------
  let intended: IntendedApplication;
  if (existingDecision !== undefined && existingDecision.event.kind === "decision") {
    const existing = existingDecision.event;
    if (existing.decision !== wanted) {
      return refuse("already_decided", {
        detail: existing.decision,
        sequence: existingDecision.sequence,
      });
    }
    if (existing.intended_application === undefined) {
      // Unreachable through the schema, which couples ALLOW to the field.
      return refuse("already_decided", {
        detail: "the recorded decision carries no intended application",
        sequence: existingDecision.sequence,
      });
    }
    // RESUMPTION. The recorded intended application is the authority, so the
    // mutable report is never consulted and the mode cannot be re-derived.
    intended = existing.intended_application;

    // Re-verified, not trusted. `getObject` rehashes on every read, so the
    // preserved bytes are proven to be the ones the digest names, and every
    // check that does not concern the live file runs again. A resumed waiver is
    // reconstruction; blind trust in a record would be the thing this whole
    // chain exists to avoid.
    if (intended.application === "ALLOW_ONCE") {
      const recheck = await reverifyPreservedWaiver(
        live,
        intended.allow_once,
        request.proposed_scope,
      );
      if (recheck.outcome === "refused") return recheck;
    }
  } else {
    const built = await buildIntendedApplication(opts, live);
    if (built.outcome === "refused") return built;
    intended = built.intended;
  }

  if (existingApplication !== undefined && existingApplication.event.kind === "application") {
    const applied = existingApplication.event;
    const appliedIntended: IntendedApplication =
      applied.application === "ALLOW_ONCE" && applied.allow_once !== undefined
        ? { application: "ALLOW_ONCE", allow_once: applied.allow_once }
        : { application: "EXPAND_SESSION_SCOPE" };
    // Equality across the WHOLE operation. A completed application with
    // different binding data is a conflict, not idempotent success.
    return sameIntended(appliedIntended, intended)
      ? { outcome: "already_applied", applicationSequence: existingApplication.sequence }
      : refuse("application_conflict", {
          detail: "an application exists for this decision with different binding data",
          sequence: existingApplication.sequence,
        });
  }

  // STALENESS, checked HERE and not earlier.
  //
  // It governs PUBLISHING an application, so it must run after the already-
  // decided and already-applied answers. A completed EXPAND_SESSION_SCOPE moved
  // the envelope, which is exactly why its own request's base no longer matches
  // the current fold; checking first would have reported a repeat of a finished
  // operation as stale. Resumption is unaffected: the application is what moves
  // the scope, so a decision with no application has not moved anything.
  //
  // Two requests built against one base cannot both apply: the second went
  // stale the moment the first moved the envelope, and publishing it would make
  // the chain unfoldable on EVERY later read. The store refuses the same thing
  // structurally, for every caller; this is the sentence an operator gets.
  if (request.base_effective_scope_digest !== live.fold.digest) {
    return refuse("stale_request_base", {
      detail: `the request was computed against ${request.base_effective_scope_digest}, and the effective scope is now ${live.fold.digest}`,
    });
  }

  // An ALLOW publishes a decision AND an application, so a fresh one needs two
  // slots and a resumption needs one: its decision is already recorded.
  //
  // Placed after `already_applied` and `already_decided` above, which is what
  // keeps retry precedence: a completed operation stays an idempotent success
  // at sequence 9999 rather than turning into a refusal, and a recorded but
  // unapplied decision is never told it needs two slots it no longer has.
  //
  // Without this an ALLOW at head 9998 published its decision at 9999 and then
  // failed forever on the application, leaving a decision that can never be
  // applied and no retry that can help.
  const allowShortfall = capacityShortfall(
    expansionChainHead(live.events)?.sequence ?? null,
    sequencesForAllow(existingDecision !== undefined),
  );
  if (allowShortfall !== null) return refuse("sequence_capacity_exhausted", allowShortfall);

  let decisionSequence: number;
  let decisionDigest: string;
  let cleanup: "complete" | "incomplete" = "complete";
  if (existingDecision === undefined) {
    let written: ExpansionAppendResult;
    try {
      written = await appendExpansionEvent(token, {
        repoRoot: opts.repoRoot,
        sessionId: opts.sessionId,
        event: {
          kind: "decision",
          request_digest: opts.requestDigest,
          decided_at: decidedAt,
          decision: "ALLOW",
          reason_codes: [requiredExpansionCodeOrThrow("ALLOW")],
          source: { kind: "cli" },
          intended_application: intended,
        },
      });
    } catch (err) {
      if (!(err instanceof PublicationFailure)) throw err;
      // The FIRST of two records. If it did land, the retry resumes from it and
      // publishes only the application, so re-running is safe here too.
      return refuse("publication_failed", {
        record: "decision",
        publication: publicationStatus(err.stage),
        at_path: err.targetPath,
        failure: err,
      });
    }
    if (written.kind === "refused") {
      return refuse("store_refused", { detail: written.reason, at_path: written.at_path });
    }
    decisionSequence = written.event.sequence;
    decisionDigest = written.digest;
    if (written.cleanup === "incomplete") cleanup = "incomplete";
  } else {
    decisionSequence = existingDecision.sequence;
    decisionDigest = expansionEventDigest(existingDecision);
  }

  // The resulting effective scope, which the fold verifies on every later read.
  const resulting =
    intended.application === "EXPAND_SESSION_SCOPE"
      ? effectiveScopeDigest(request.proposed_scope)
      : live.fold.digest;

  // The decision is DURABLE from here on, so neither failure channel below may
  // claim nothing was published. A structured refusal and a thrown
  // `PublicationFailure` are both real outcomes of this append and both become
  // `application_store_refused`; anything else is a defect and keeps
  // propagating, because a bug dressed as a refusal would be handed to an
  // operator as a recoverable situation with advice that cannot help.
  let application: ExpansionAppendResult;
  try {
    application = await appendExpansionEvent(token, {
      repoRoot: opts.repoRoot,
      sessionId: opts.sessionId,
      event: {
        kind: "application",
        decision_digest: decisionDigest,
        applied_at: decidedAt,
        application: intended.application,
        ...(intended.application === "ALLOW_ONCE" ? { allow_once: intended.allow_once } : {}),
        resulting_effective_scope_digest: resulting,
      },
    });
  } catch (err) {
    if (!(err instanceof PublicationFailure)) throw err;
    return refuse("application_store_refused", {
      decision_sequence: decisionSequence,
      cause: {
        kind: "publication_failed",
        publication: publicationStatus(err.stage),
        at_path: err.targetPath,
        failure: err,
      },
    });
  }
  if (application.kind === "refused") {
    // No stage: a structured refusal is decided before any temp is prepared, so
    // inventing one would report a publication attempt that never happened.
    return refuse("application_store_refused", {
      decision_sequence: decisionSequence,
      cause: {
        kind: "store_refused",
        reason: application.reason,
        at_path: application.at_path,
      },
    });
  }
  if (application.cleanup === "incomplete") cleanup = "incomplete";

  return {
    outcome: "decided",
    decision: "ALLOW",
    decisionSequence,
    applicationSequence: application.event.sequence,
    resumed: existingDecision !== undefined,
    cleanup,
  };
}

/**
 * The one expansion-outcome code a CLI decision requires.
 *
 * DERIVED from the decision cell, never accepted from the request or from
 * configuration, which is how obligation 6 is discharged by construction: there
 * is no input path a code could arrive from. The throw is unreachable, because
 * both CLI arms have a required code.
 */
function requiredExpansionCodeOrThrow(decision: "ALLOW" | "DENY") {
  const code = requiredExpansionCode("cli", decision);
  if (code === null) {
    throw new Error(`no expansion reason code for a cli ${decision} decision`);
  }
  return code;
}

type IntendedOutcome =
  | { readonly outcome: "built"; readonly intended: IntendedApplication }
  | { readonly outcome: "refused"; readonly refusal: ScopeOperationRefusal };

/**
 * Derive the application mode from session state, ONCE, under the lock.
 *
 * Active session: `EXPAND_SESSION_SCOPE`, which moves the envelope for the rest
 * of the session. No groups exist yet, because change groups live only in a
 * contribution and that is written at `end`.
 *
 * Ended session: `ALLOW_ONCE`, which names groups and therefore needs both the
 * report that identified them and the contribution they belong to.
 */
async function buildIntendedApplication(
  opts: DecideExpansionOptions,
  ctx: SessionAuthorityContext,
): Promise<IntendedOutcome> {
  const requestEntry = ctx.events.find(
    (event) => expansionEventDigest(event) === opts.requestDigest,
  );
  const request = requestEntry?.event;
  if (request === undefined || request.kind !== "request") {
    return refuse("request_not_found", { detail: opts.requestDigest });
  }

  if (!ctx.ended) {
    if (opts.reportId !== undefined) {
      return refuse("report_not_permitted", {
        detail: "an active session expands its scope and waives no groups",
      });
    }
    if ((opts.groupIds ?? []).length > 0) {
      return refuse("groups_not_permitted", {
        detail: "an active session has no contribution, so it has no change groups to waive",
      });
    }
    return { outcome: "built", intended: { application: "EXPAND_SESSION_SCOPE" } };
  }

  if (opts.reportId === undefined) {
    return refuse("report_required", {});
  }
  const groupIds = opts.groupIds ?? [];
  if (groupIds.length === 0) {
    return refuse("groups_required", {});
  }
  if (
    ctx.contributionPath === undefined ||
    ctx.contributionSha256 === undefined ||
    ctx.endedAt === undefined
  ) {
    return refuse("contribution_unavailable", { phase: "initial" });
  }

  const contribution = await loadVerifiedSessionContribution(ctx.repoRoot, {
    path: ctx.contributionPath,
    sha256: ctx.contributionSha256,
    expected: {
      sessionId: ctx.sessionId,
      checkpointId: ctx.checkpointId,
      endedAt: ctx.endedAt,
    },
  });

  const verified = await verifyAndPreserveWaiverReport({
    ctx,
    reportId: opts.reportId,
    groupIds,
    proposed: request.proposed_scope,
    baseDigest: ctx.fold.digest,
    contribution,
    contributionSha256: ctx.contributionSha256,
  });
  if (!verified.ok) return { outcome: "refused", refusal: verified.refusal };

  return {
    outcome: "built",
    intended: { application: "ALLOW_ONCE", allow_once: verified.evidence.binding },
  };
}

// =============================================================================
// Show
// =============================================================================

export interface PendingRequestView {
  readonly sequence: number;
  readonly digest: string;
  readonly base_effective_scope_digest: string;
  readonly requested_at: string;
  readonly reason?: string;
}

export interface AwaitingApplicationView {
  readonly decision_sequence: number;
  readonly decision_digest: string;
  readonly request_digest: string;
  readonly intended_application: IntendedApplication;
}

export interface AppliedExpansionView {
  readonly sequence: number;
  readonly resulting_effective_scope_digest: string;
}

export interface WaiverView {
  readonly sequence: number;
  readonly report_id: string;
  readonly source_report_sha256: string;
  readonly source_contribution_sha256: string;
  readonly change_group_ids: readonly string[];
}

export type PersistedReportStatus =
  | { readonly kind: "none" }
  | { readonly kind: "unreadable"; readonly detail: string }
  | { readonly kind: "no_authority"; readonly report_id: string }
  | { readonly kind: "current"; readonly report_id: string }
  | { readonly kind: "stale"; readonly report_id: string; readonly added: number }
  | { readonly kind: "unusable"; readonly detail: string };

export interface ScopeShowView {
  readonly session_id: string;
  readonly ended: boolean;
  readonly chain_valid: boolean;
  readonly chain_detail?: string;
  readonly chain_at_sequence?: number;
  readonly effective_scope_digest?: string;
  readonly moved_at_sequences: readonly number[];
  readonly pending_requests: readonly PendingRequestView[];
  readonly awaiting_application: readonly AwaitingApplicationView[];
  readonly applied_expansions: readonly AppliedExpansionView[];
  readonly waivers: readonly WaiverView[];
  readonly report: PersistedReportStatus;
}

export type ScopeShowOutcome =
  | { readonly outcome: "shown"; readonly view: ScopeShowView }
  | { readonly outcome: "refused"; readonly refusal: ScopeOperationRefusal };

/**
 * Report the authority state of one session, read-only.
 *
 * This is why `--request` can stay REQUIRED on `scope decide`: a lost request
 * digest is recoverable here instead of being recovered by weakening the
 * identifier into something inferred.
 *
 * ## The stable-read protocol
 *
 * No lock. Instead: head, then read everything, then head again. A difference
 * means the view would mix two authority states, so it returns
 * `authority_changed_during_read` and asks the caller to retry rather than
 * printing something that was never simultaneously true.
 *
 * Equal heads prove no intervening APPEND, because the chain is append-only at
 * the application level. They do not prove no intervening rewrite: that is the
 * 1.0 threat, recorded as outside 0.9's claim in `expansion-chain.ts`.
 *
 * ## An invalid chain does not delete anything
 *
 * A chain that does not fold is reported, with the reason and the sequence, and
 * any existing `report.json` is left exactly as it is and marked `unusable`.
 * Destroying historical evidence to signal a present fault would remove the
 * record a reader needs to understand the fault.
 */
export async function showScope(opts: {
  readonly repoRoot: string;
  readonly sessionId: string;
}): Promise<ScopeShowOutcome> {
  const state = await loadSession(opts.sessionId, opts.repoRoot);
  const authority = state.authority_snapshot;
  if (authority === undefined) return refuse("no_authority", {});
  const contract = authority.scope?.contract;
  if (contract === undefined) return refuse("no_declared_scope", {});

  const first = await readExpansionChain(opts.repoRoot, opts.sessionId);
  if (first.kind === "refused") {
    return refuse("chain_unreadable", { detail: first.reason, at_path: first.at_path });
  }
  const headBefore = expansionChainHead(first.events);

  const fold = foldEffectiveScope(contract, first.events);
  const reportStatus = await classifyPersistedReport(
    opts.repoRoot,
    opts.sessionId,
    first.events,
    fold,
  );

  const second = await readExpansionChain(opts.repoRoot, opts.sessionId);
  if (second.kind === "refused") {
    return refuse("chain_unreadable", { detail: second.reason, at_path: second.at_path });
  }
  const headAfter = expansionChainHead(second.events);
  const stable =
    headBefore === null
      ? headAfter === null
      : headAfter !== null &&
        headAfter.sequence === headBefore.sequence &&
        headAfter.digest === headBefore.digest;
  if (!stable) {
    return refuse("authority_changed_during_read", {
      detail: `the chain head moved from sequence ${String(headBefore?.sequence ?? 0)} to ${String(headAfter?.sequence ?? 0)} while this view was being assembled`,
    });
  }

  const events = first.events;
  const decidedRequests = new Set(
    events.flatMap((event) =>
      event.event.kind === "decision" ? [event.event.request_digest] : [],
    ),
  );
  const appliedDecisions = new Set(
    events.flatMap((event) =>
      event.event.kind === "application" ? [event.event.decision_digest] : [],
    ),
  );

  const pending: PendingRequestView[] = [];
  const awaiting: AwaitingApplicationView[] = [];
  const applied: AppliedExpansionView[] = [];
  for (const event of events) {
    const digest = expansionEventDigest(event);
    const payload = event.event;
    if (payload.kind === "request" && !decidedRequests.has(digest)) {
      pending.push({
        sequence: event.sequence,
        digest,
        base_effective_scope_digest: payload.base_effective_scope_digest,
        requested_at: payload.requested_at,
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
      });
      continue;
    }
    if (
      payload.kind === "decision" &&
      payload.decision === "ALLOW" &&
      payload.intended_application !== undefined &&
      !appliedDecisions.has(digest)
    ) {
      awaiting.push({
        decision_sequence: event.sequence,
        decision_digest: digest,
        request_digest: payload.request_digest,
        intended_application: payload.intended_application,
      });
      continue;
    }
    if (payload.kind === "application" && payload.application === "EXPAND_SESSION_SCOPE") {
      applied.push({
        sequence: event.sequence,
        resulting_effective_scope_digest: payload.resulting_effective_scope_digest,
      });
    }
  }
  const waivers: WaiverView[] =
    state.contribution_sha256 === undefined
      ? []
      : waiversForContribution(events, state.contribution_sha256).map((waiver) => ({
          sequence: waiver.sequence,
          report_id: waiver.binding.report_id,
          source_report_sha256: waiver.binding.source_report_sha256,
          source_contribution_sha256: waiver.binding.source_contribution_sha256,
          change_group_ids: waiver.binding.change_group_ids,
        }));

  return {
    outcome: "shown",
    view: {
      session_id: opts.sessionId,
      ended: state.ended_at !== undefined,
      chain_valid: fold.kind === "folded",
      ...(fold.kind === "invalid"
        ? {
            chain_detail: fold.chain_reason ?? fold.reason,
            ...(fold.at_sequence !== undefined ? { chain_at_sequence: fold.at_sequence } : {}),
          }
        : {}),
      ...(fold.kind === "folded" ? { effective_scope_digest: fold.digest } : {}),
      moved_at_sequences: fold.kind === "folded" ? fold.moved_at_sequences : [],
      pending_requests: pending,
      awaiting_application: awaiting,
      applied_expansions: applied,
      waivers,
      report: reportStatus,
    },
  };
}

async function classifyPersistedReport(
  repoRoot: string,
  sessionId: string,
  events: readonly AuthorityExpansionEvent[],
  fold: EffectiveScopeFold,
): Promise<PersistedReportStatus> {
  let bytes: Buffer;
  try {
    bytes = await readFile(sessionReportPath(repoRoot, sessionId));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "none" }
      : { kind: "unreadable", detail: (err as Error).message };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    return { kind: "unreadable", detail: (err as Error).message };
  }
  const parsed = ReportFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { kind: "unreadable", detail: parsed.error.message };
  }
  const report = parsed.data;

  if (fold.kind === "invalid") {
    // The report is NOT deleted and NOT rewritten. It is historical evidence,
    // and the present fault is in the chain.
    return {
      kind: "unusable",
      detail: `the authority chain does not fold (${fold.chain_reason ?? fold.reason}), so nothing can be judged against it`,
    };
  }

  const staleness = reportAuthorityStaleness(report, events);
  if (staleness.kind === "no_authority") {
    return { kind: "no_authority", report_id: report.report_id };
  }
  return staleness.kind === "current"
    ? { kind: "current", report_id: report.report_id }
    : { kind: "stale", report_id: report.report_id, added: staleness.added.length };
}
