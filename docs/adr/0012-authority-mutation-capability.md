# ADR 0012: The authority-mutation capability is a runtime brand, not a type or a test

- **Status:** Accepted
- **Date:** 2026-12-09
- **Milestone:** 0.9.0 step 10b
- **Supersedes:** nothing
- **Related:** ADR 0006 (session contribution and object store), `docs/scope-contract.md`

## Context

An expansion append mutates a session's authority. Two appends that each read
the same chain head would allocate the same sequence number, so "callers must
hold the session-lifecycle lock" is a correctness requirement rather than a
convention.

The lock primitive lived in `@viberevert/cli-commands`. The writer has to live
in `@viberevert/core`, which owns session-directory mutation and the rule that
callers never supply a path. Keeping the writer unexported from core's barrel
was considered and is not reachable: the caller that holds the lock is in
another package, so package-private and lock-held are mutually exclusive across
that boundary.

## The options, and why three of them fall short

**A doc comment** is not a boundary.

**An AST invariant** asserting that every call site sits lexically inside a
`withExclusiveLock` callback covers only this repository. The writer is reachable
from core's public surface, so an external consumer can still call it unlocked.

**A TypeScript-only brand** is forgeable with a cast and does not exist at
runtime, so a JavaScript consumer is unaffected by it.

**A runtime token validated on entry** is still not enough, and this is the case
that decided the design:

```js
await withAuthorityLock(opts, async (token) => {
  void appendExpansionEvent(token, candidate);   // never awaited
});
```

The append validates the live token synchronously, reaches its first `await`,
and the callback returns. The lock directory is removed. The append then resumes
and writes with no lock held at all. Checking liveness on entry proves only that
the lock was held when the operation **started**.

## Decision

A capability owned by core, branded by module-private runtime state, that tracks
operations rather than merely existing.

- The lock primitive moves to `@viberevert/core`. Rendering stays in
  `@viberevert/cli-commands`, because a stderr block is presentation.
- `withAuthorityLock(opts, fn)` acquires the session-lifecycle lock and mints a
  token inside the protected flow. The brand is a module-private `WeakMap`, so a
  forged object is not in it and nothing exported can put one there.
- The token carries the resolved repository root and is checked against the
  caller's.
- An append **registers synchronously**, before its first asynchronous step, and
  runs through a token-owned **serial queue** covering the whole operation: read
  chain, allocate sequence, verify, publish.
- When the callback returns, registration **closes**. A later attempt is refused
  rather than silently escaping.
- Every registered operation is **drained before the filesystem lock is
  released**, and only then is the token revoked.
- The error path drains too, with its own failures suppressed so they cannot
  replace the callback's.
- A failure in an operation nobody awaited is reported rather than lost.

`withAuthorityLock` is public on purpose. An external consumer may do authority
work; what it cannot do is append outside the callback.

## Consequences

**The AST invariant stays, as supplementary coverage.** It is explicitly not the
boundary, and the comment in `authority-lock.ts` says so.

**"Nobody is watching" has to be detectable**, or a failure the caller
deliberately handled would be reported twice and a failure nobody handled would
vanish. There is no primitive for "this promise has a handler", so the returned
value is a thenable that records the first `await`, `.then`, `.catch` or
`.finally`. This is the one piece of cleverness in the module and it is confined
to ten lines.

**A callback failure does not roll back authority events already published.**
Publication is a single atomic link per record and there is no undo: a published
record is published. Callers recover by reading the chain, which is
self-describing, and `viberevert scope show` reports exactly what is there. The
error-path drain test pins this behavior.

**`START_LOCK_REL` moved to core's `paths.ts`** and is re-exported from
`operations/start-session.ts` under the same name, so the locked barrel surface
and its existing importers did not move. The name is unchanged on purpose: it is
the same lock, and renaming it would suggest a second one exists.
