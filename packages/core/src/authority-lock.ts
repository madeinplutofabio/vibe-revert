// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The authority-mutation capability: a RUNTIME-branded token that proves the
// session-lifecycle lock is held, and that every append it authorizes ran
// inside it.
//
// M 0.9.0 step 10b.
//
// =============================================================================
// Why a capability and not a comment, an invariant test, or a TypeScript brand
// =============================================================================
//
// `appendExpansionEvent` mutates a session's authority. Running one outside the
// lock would let two writers allocate the same sequence number, so "callers
// must hold the lock" has to be enforced rather than documented. Three weaker
// options were considered and each falls short:
//
//   - A DOC COMMENT is not a boundary.
//   - An AST INVARIANT asserting every call site sits inside a
//     `withExclusiveLock` callback covers only THIS repository. The function is
//     reachable from `@viberevert/core`'s public surface, so an external
//     consumer could still call it unlocked. It remains useful as supplementary
//     coverage and is explicitly not the boundary.
//   - A TYPESCRIPT-ONLY BRAND is forgeable with a cast and disappears entirely
//     at runtime, so a JavaScript consumer is unaffected by it.
//
// So the token is branded by module-private runtime state: a `WeakSet` nothing
// outside this module can reach. A forged object is not in it, and there is no
// exported way to put one there.
//
// =============================================================================
// The detached-append hole, and why tracking operations is the fix
// =============================================================================
//
// Validating a live token on entry is NOT sufficient. This bypass works against
// a check-on-entry design:
//
//     await withAuthorityLock(opts, async (token) => {
//       void appendExpansionEvent(token, candidate);   // never awaited
//     });
//
// The append validates the token synchronously, reaches its first `await`, and
// the callback returns. The lock directory is removed. The append then resumes
// and writes with no lock held at all.
//
// So the token tracks OPERATIONS rather than just existing:
//
//   1. An append REGISTERS SYNCHRONOUSLY, before its first asynchronous step.
//   2. Registered appends run through a token-owned SERIAL QUEUE covering the
//      WHOLE operation, read chain, allocate sequence, verify, publish. That is
//      what makes two concurrently launched appends unable to read the same
//      head or claim the same sequence.
//   3. When the callback returns, REGISTRATION CLOSES. A later attempt is
//      refused rather than silently escaping.
//   4. Every registered operation is DRAINED BEFORE THE FILESYSTEM LOCK IS
//      RELEASED, and only then is the token revoked.
//
// The error path drains too. If only the success path did, a `void` append
// inside a callback that then throws would still escape, which is the same hole
// wearing a different hat. That drain suppresses its own failures so it cannot
// mask the callback's, which is the discipline `withExclusiveLock` already
// states about JavaScript's `finally` semantics.
//
// A detached append that FAILS is surfaced rather than swallowed: the caller
// voided the promise, so nobody is watching it, and a silently lost authority
// append would be worse than the bypass it came from.
//
// =============================================================================
// What this does NOT promise
// =============================================================================
//
// A callback failure does NOT roll back authority events already published by
// registered operations. Publication is a single atomic link per event and
// there is no undo: an event that was published is published. Callers recover
// by reading the chain, which is self-describing, and `viberevert scope show`
// reports exactly what is there. The error-path drain test pins this behavior.
//
// =============================================================================
// Lock order, and the rule that keeps the graph acyclic
// =============================================================================
//
//   `start.lock`            start, end, scope request, scope decide, and the
//                           session-bound `check` report-commit phase
//   `rollback.lock`
//     then `checkpoint-name.lock`   recovery, the only nesting in the repository
//
// No operation holds one from each row. The authority operations acquire
// EXACTLY ONE lock and acquire nothing else while holding it, so they add no
// edge and no cycle is possible. Nesting `withAuthorityLock` inside itself
// refuses immediately rather than deadlocking, because `withExclusiveLock` does
// not block; the rule is still "never nest", because a self-refusal is a
// confusing way to learn that.

import { join, resolve } from "node:path";
import type { LockInfo } from "./locks.js";
import { withExclusiveLock } from "./locks.js";
import { START_LOCK_REL } from "./paths.js";

/**
 * Proof that the authority lock is held and that this operation is registered.
 *
 * Opaque by construction: the only field is the repository it is bound to, and
 * everything that makes it valid lives in module-private state. Obtain one from
 * `withAuthorityLock`; constructing a value of this shape yourself produces
 * something `assertAuthorityLockHeld` refuses.
 */
export interface AuthorityLockToken {
  readonly repoRoot: string;
}

interface TokenState {
  readonly repoRoot: string;
  /** Tail of the serial queue. Each registered operation chains onto it. */
  tail: Promise<unknown>;
  registrationOpen: boolean;
  /** Rejections from operations nobody awaited. */
  readonly detachedFailures: unknown[];
  /** How many registered operations have not settled yet. */
  pending: number;
}

/**
 * The brand and the per-token state. Module-private, never exported.
 *
 * A `WeakMap` keyed on the token rather than a property ON the token, so the
 * mark cannot be copied onto another object, a revoked token leaves no trace on
 * the object itself, and the queue state is unreachable from a caller holding
 * the token.
 */
const LIVE = new WeakMap<AuthorityLockToken, TokenState>();

/** Raised when a token is forged, revoked, or bound to another repository. */
export class AuthorityLockNotHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthorityLockNotHeldError";
  }
}

/** Raised when an operation registers after the callback has returned. */
export class AuthorityLockRegistrationClosedError extends Error {
  constructor() {
    super(
      "authority-lock registration is closed: this operation started after the withAuthorityLock callback returned, so it would have run with no lock held",
    );
    this.name = "AuthorityLockRegistrationClosedError";
  }
}

/**
 * Raised when an operation nobody awaited failed inside the lock.
 *
 * The callback itself succeeded, so without this the failure would vanish. Each
 * cause is attached, because a drained batch can hold more than one.
 */
export class DetachedAuthorityAppendFailedError extends Error {
  readonly failures: readonly unknown[];

  constructor(failures: readonly unknown[]) {
    super(
      `${failures.length} authority append(s) started inside withAuthorityLock were never awaited and failed`,
    );
    this.name = "DetachedAuthorityAppendFailedError";
    this.failures = failures;
  }
}

/**
 * Validate a token and enqueue `operation` on its serial queue.
 *
 * Called by every authority mutation. The validation and the enqueue BOTH
 * happen synchronously, which is what makes registration race-free: there is no
 * `await` between proving the lock is held and claiming a place in the queue.
 *
 * @throws AuthorityLockNotHeldError when the token is forged, revoked, or bound
 *   to a different repository.
 * @throws AuthorityLockRegistrationClosedError when the callback has returned.
 */
export function runUnderAuthorityLock<T>(
  token: AuthorityLockToken,
  repoRoot: string,
  operation: () => Promise<T>,
): Promise<T> {
  const state = LIVE.get(token);
  if (state === undefined) {
    throw new AuthorityLockNotHeldError(
      "authority-lock token is not live: it was not issued by withAuthorityLock, or it has already been revoked",
    );
  }
  if (state.repoRoot !== resolve(repoRoot)) {
    throw new AuthorityLockNotHeldError(
      `authority-lock token is bound to ${state.repoRoot} and cannot authorize an operation on ${resolve(repoRoot)}`,
    );
  }
  if (!state.registrationOpen) {
    throw new AuthorityLockRegistrationClosedError();
  }

  state.pending += 1;
  // Chain onto the tail so the WHOLE operation is serialized, not just its
  // write. `.then(op, op)` rather than `.catch()`: a prior failure must not
  // stop a later queued operation from running, and the tail must never
  // reject, or every subsequent link would inherit that rejection.
  const base = state.tail.then(operation, operation);
  state.tail = base.then(
    () => undefined,
    () => undefined,
  );

  // WHETHER ANYBODY IS WATCHING, which is what separates a failure the caller
  // deliberately handled from one that would vanish.
  //
  // There is no primitive for "this promise has a handler", so the returned
  // value is a thenable that records the first `await`, `.then`, `.catch` or
  // `.finally`. `void append(...)` never calls any of them, so its failure is
  // reported by `withAuthorityLock`; an awaited or caught failure is the
  // caller's, and reporting it again would throw at somebody who already dealt
  // with it.
  //
  // The settle tracking below is attached to `base` directly, so a rejection
  // always has a handler and Node never sees an unhandled one.
  let observed = false;
  base.then(
    () => {
      state.pending -= 1;
    },
    (err: unknown) => {
      state.pending -= 1;
      if (!observed) state.detachedFailures.push(err);
    },
  );

  const tracked: PromiseLike<T> & {
    catch: Promise<T>["catch"];
    finally: Promise<T>["finally"];
  } = {
    // A thenable is the POINT, not an accident. There is no primitive for
    // "this promise has a handler", and `observed` is how a failure the caller
    // handled is told apart from one that would vanish. Being awaited exactly
    // like a promise is the behavior wanted.
    // biome-ignore lint/suspicious/noThenProperty: intentional thenable, see above
    then(onFulfilled, onRejected) {
      observed = true;
      return base.then(onFulfilled, onRejected);
    },
    catch(onRejected) {
      observed = true;
      return base.catch(onRejected);
    },
    finally(onFinally) {
      observed = true;
      return base.finally(onFinally);
    },
  };
  return tracked as Promise<T>;
}

async function drain(state: TokenState): Promise<void> {
  // The tail never rejects, so awaiting it is enough to know every queued
  // operation has settled. Looped because an operation may enqueue another
  // while registration is still open.
  while (state.pending > 0) {
    await state.tail;
  }
}

/**
 * Hold the session-lifecycle lock and run `fn` with an authority capability.
 *
 * `command` and `startedAt` are caller-supplied: core never reads the clock,
 * and the lock metadata is the user-facing diagnostic the D22 refusal prints.
 *
 * Public on purpose. An external consumer may do authority work; what it cannot
 * do is append outside this callback.
 */
export async function withAuthorityLock<T>(
  opts: {
    readonly repoRoot: string;
    readonly command: string;
    readonly startedAt: string;
    readonly pid: number;
    readonly host: string;
  },
  fn: (token: AuthorityLockToken) => Promise<T>,
): Promise<T> {
  const root = resolve(opts.repoRoot);
  const info: LockInfo = {
    pid: opts.pid,
    command: opts.command,
    started_at: opts.startedAt,
    host: opts.host,
  };

  return withExclusiveLock(join(root, START_LOCK_REL), info, async () => {
    const token: AuthorityLockToken = { repoRoot: root };
    const state: TokenState = {
      repoRoot: root,
      tail: Promise.resolve(),
      registrationOpen: true,
      detachedFailures: [],
      pending: 0,
    };
    LIVE.set(token, state);

    let result: T;
    try {
      result = await fn(token);
    } catch (err) {
      // Drain on the FAILURE path too, or a voided append inside a throwing
      // callback escapes exactly as it would with no tracking at all. Failures
      // here are suppressed so they cannot replace the callback's.
      state.registrationOpen = false;
      try {
        await drain(state);
      } catch {
        // The callback's failure is the one the caller needs.
      }
      LIVE.delete(token);
      throw err;
    }

    state.registrationOpen = false;
    await drain(state);
    LIVE.delete(token);

    if (state.detachedFailures.length > 0) {
      throw new DetachedAuthorityAppendFailedError([...state.detachedFailures]);
    }
    return result;
  });
}
