// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// D22 concurrent-operation refusal copy.
//
// The exclusive-lock PRIMITIVE moved to `@viberevert/core` in M 0.9.0 step 10b,
// because `withAuthorityLock` builds a runtime capability on `start.lock` and
// core owns session-directory mutation. The RENDERING stayed here: it is
// presentation, it is D22-locked copy that several command tests assert
// byte-for-byte, and nothing in core should own a stderr block.

import type { LockInfo } from "@viberevert/core";

/**
 * Render D22's locked concurrent-operation refusal for stderr.
 *
 * Canonical home for this copy. It was previously inlined identically at
 * every command that catches `ConcurrentOperationError`, including a
 * private `concurrentOperationCopy` helper inside `shell-pty.ts` — the same
 * extraction, at the wrong altitude. The refusal describes
 * `ConcurrentOperationError` and `LockInfo`, so it belongs beside them
 * rather than beside whichever command happened to need it first.
 *
 * TWO variants, selected by whether the holder's `lock.json` was readable.
 * Both are byte-for-byte the shipped copy and MUST stay that way: several
 * command tests assert the exact stderr, and the wording is D22-locked.
 * Extracting it is not licence to improve it.
 *
 * `lockPathForMessage` is the path shown to the user, supplied by the
 * caller rather than read off the error, because callers legitimately
 * differ:
 *   - Commands with exactly one lock in play pass their repo-relative
 *     constant (e.g. `START_LOCK_REL`), which is shorter and
 *     platform-neutral — D22 requires forward slashes in this copy.
 *   - `rollback` can contend on either of two locks, so it passes
 *     `err.lockDir` to name the one that actually blocked.
 *
 * As of M 0.8.0 this covers `start.lock` contention arising from an
 * end-session transaction as well as from `start`. No end-specific variant
 * is needed: the holder's own `command` field names the operation, so
 * "command: end-session" already tells the user what is running.
 *
 * @param info Parsed holder metadata, or `null` when unavailable.
 * @param lockPathForMessage Lock path to show in the recovery instruction.
 * @returns The complete stderr block, newline-terminated.
 */
export function formatConcurrentOperationRefusal(
  info: LockInfo | null,
  lockPathForMessage: string,
): string {
  return info !== null
    ? `Another viberevert operation is already running:\n  command:  ${info.command}\n  pid:      ${info.pid}\n  since:    ${info.started_at}\n\nIf you're sure that command isn't running anymore (e.g., crashed),\nremove this stale lock directory manually:\n  ${lockPathForMessage}\n`
    : `Another viberevert operation is already running (lock metadata unavailable).\n\nIf you're sure no other viberevert command is running,\nremove this stale lock directory manually:\n  ${lockPathForMessage}\n`;
}
