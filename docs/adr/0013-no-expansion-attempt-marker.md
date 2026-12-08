# ADR 0013: Authority append needs no attempt marker

- **Status:** Accepted
- **Date:** 2026-12-09
- **Milestone:** 0.9.0 step 10b
- **Supersedes:** the 0.9.0 plan's section 3.9, which required one
- **Related:** ADR 0002 (state-based rollback), ADR 0012 (authority capability)

## Context

The 0.9.0 plan required an expansion-attempt marker as a new artifact with its
own schema-version constant, by analogy with the rollback attempt marker.

That analogy is where the requirement came from, so it is worth stating exactly
why the rollback marker exists. A selective rollback mutates the worktree, and
worktree mutation **cannot be made atomic**. A crash between the first file
write and the receipt leaves the filesystem changed with no record that anything
was attempted. The marker is written first precisely so that state is
attributable instead of invisible.

## The decision

**No marker.** Authority append has no equivalent window.

Publication is a single `link(2)` that happens only after the candidate has been
written to an unpublished sibling, read back, compared byte for byte, re-parsed,
and re-validated against the existing chain. So there are exactly two states:

- **not published:** nothing at the destination, possibly an inert temporary
  name that the reader ignores by filename;
- **published and verified.**

There is no third state for a marker to describe. Writing one would mark a
condition that cannot occur, which is the pattern this milestone has already
removed four times: a `risk_categories` input spelling, the proposal acceptance
arms, the dependency authority axis, and policy-decided expansion. Each was
vocabulary with no producer.

## What still discharges principle 5's recovery half

Verification without recovery is only half of "no mutating operation reports
success without completing post-operation verification". Both halves hold:

| Condition | Behavior |
|---|---|
| A decision published, its application not | A **valid partial state**. The fold ignores a decision nothing references, so the effective scope has not moved. Re-running completes it from the decision record alone |
| A record that fails read-back verification | Nothing is published. The failure names the unpublished path |
| A published record plus a surviving temporary name | Reported as **published with incomplete cleanup**. Not a publication failure: the record is published, and reporting otherwise would make a caller retry and claim the next sequence for a duplicate |
| An incoherent chain | Every authority mutation refuses, with the typed reason, the sequence and the directory. `viberevert scope show` reports the same state. Nothing is repaired and nothing is deleted |

A coherent same-user rewrite of the whole chain remains outside 0.9's claim, as
`expansion-chain.ts` and `docs/scope-contract.md` already record. A marker would
not have changed that either.

## Consequences

The eighth schema-version constant the plan anticipated does not exist. The
`session-format-docs` invariant is unaffected, because it matches the constants
that are there.

Had authority mutation ever acquired a non-atomic step, this ADR would need
revisiting. The property it rests on is narrow and named: one atomic no-replace
publication per record, performed after full verification.
