# ADR 0015: A waiver's approval evidence is preserved by content, not by id

- **Status:** Accepted
- **Date:** 2026-12-09
- **Milestone:** 0.9.0 step 10b
- **Supersedes:** nothing
- **Related:** ADR 0006 (session contribution and object store), ADR 0014 (complete intended application)

## Context

An `ALLOW_ONCE` waiver names the change groups it waives and the report that
identified them. The report reference was `report_id` alone.

**A session-bound report lives at exactly one path**,
`.viberevert/sessions/<id>/report.json`, and **every later `viberevert check`
overwrites it**. So an id-only reference points at a file that is known to be
replaced, and two separate problems follow from that.

First, a writer that read whatever file was there would silently authorize a
**newer** evaluation than the operator reviewed. Second, a reader months later
could not re-verify the waiver at all, because the bytes it described are gone.

## Decision

Two changes, and they are not alternatives:

**The operator names the report explicitly.** `--report <report_id>` is
required, and the writer compares it against the `report_id` inside the file on
disk. A mismatch is `report_superseded`, a loud refusal that tells the operator
to re-run `check`, review the result, and cite that report. Silent acceptance of
a newer report is the failure this removes.

**The exact verified bytes are preserved.** `report.json` is read **once** into
a buffer; that buffer is parsed, every check runs against it, and those same
bytes go to `putObject` before the application is published. The waiver records
the returned digest as `source_report_sha256`.

Reading once is deliberate. Validating one read and preserving a second would
leave a window in which the artifact that was verified and the artifact that was
preserved differ, which is the whole defect being fixed, reintroduced at a
smaller scale.

## Why the object store and not a new artifact

`putObject` is content-addressed, idempotent, verifies on read, and never
overwrites a digest path whose bytes disagree with it. It is already the storage
abstraction the session contribution uses, so this needs **no new artifact
family and no new schema-version constant**, and it satisfies the rule that
authority records use the 0.8 storage abstraction rather than ad hoc filesystem
access.

## Consequences

**The evidence chain is re-verifiable offline and permanently:** application,
then `source_report_sha256`, then the object store, then the report with its
integrity events, then `initial_authority_digest`. `getObject` rehashes on every
read, so a damaged object is an error rather than a silent substitution.

**`report_id` remains in the binding**, and its role is narrower than it looks.
The matching key a later consumer uses is the contribution digest plus the group
ids, both immutable after `viberevert end`. The id and the preserved digest are
the **evidence a human reviews**, verified once at write time and re-verifiable
by content thereafter.

**The digest is a live object reference.** There is no pruner, collector or
exporter in the repository today; when one arrives it must treat this as a root.
Recorded in `object-store.ts`'s header and in `docs/scope-contract.md`, which is
where the next author will look.

**An orphan object is possible and harmless.** A crash between `putObject` and
the decision's publication leaves a stored object nothing references. It is
content-addressed and idempotent, so the retry stores identical bytes.
