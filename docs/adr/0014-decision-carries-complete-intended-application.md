# ADR 0014: A decision records the complete intended application

- **Status:** Accepted
- **Date:** 2026-12-09
- **Milestone:** 0.9.0 step 10b
- **Supersedes:** nothing
- **Related:** ADR 0011 (no policy-decided expansion), `docs/scope-contract.md`

## Context

An expansion applies either once, waiving named change groups in a completed
contribution, or to the session's effective scope. The two are different
operations with different records, and which one applies was going to be derived
from session state at application time: active means expand the scope, ended
means waive groups.

## The sequence that broke it

1. A decision is taken while the session is **active**, so the intended
   application is `EXPAND_SESSION_SCOPE`.
2. The process crashes before the application is published.
3. `viberevert end` runs.
4. The retry re-derives the mode from session state and gets `ALLOW_ONCE`.

The lock does not help: a crash releases it. Only a recorded value survives.

Recording the **mode** alone is half a fix. An `ALLOW_ONCE` binding names a
report and an exact group set, and if those lived only on the application record
then a crash after the decision would leave the retry rebuilding them from the
mutable `report.json`, which a later `viberevert check` may already have
overwritten, or asking the operator to remember the groups again.

## Decision

The decision record carries the **complete** intended application:

```json
"intended_application": {
  "application": "ALLOW_ONCE",
  "allow_once": {
    "report_id": "sess_...",
    "source_report_sha256": "...",
    "source_contribution_sha256": "...",
    "change_group_ids": ["cg_..."]
  }
}
```

Present if and only if the decision is `ALLOW`, enforced by the record schema: a
`DENY` is never applied, so an intended application on one would describe
something that cannot happen.

The publication order inside one lock hold is: verify the report, preserve its
exact bytes, build the binding from the digest that returned, publish the
decision, publish the application.

`expansion-chain.ts` enforces that an application equals its decision's intended
application, **binding included**, as `INTENDED_APPLICATION_MISMATCH`. A
mode-only check would have missed a resumed waiver that widened its own group
set.

## Consequences

**Retry is reconstruction, not re-derivation.** A resumed application is built
from the decision record plus the preserved report object. It never rereads
`report.json`, and a test overwrites that file with garbage before resuming to
prove it.

**Resumption is still verified.** The preserved object is re-read by digest,
which rehashes, re-parsed, and every check that does not concern the live file
runs again. Resumption is not blind trust in a record.

**One exception is created, and it is stated rather than discovered:**

> Application mode is fixed at decision time. A previously recorded
> active-session decision may complete after the session ends solely as retry
> recovery. A new post-end decision cannot choose `EXPAND_SESSION_SCOPE`.

Without that sentence the recovery path would read as a general post-hoc route
to widening a budget after a session has ended, which is exactly what the
active-only budget rule exists to prevent.

**The decision digest grew by five parts**, from 11 to 16. The whole intended
application is covered, because a binding that could be edited without moving
the digest would be a waiver anyone could widen between a crash and a resume.
