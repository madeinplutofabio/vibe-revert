# Session format

VibeRevert stores everything about a session locally, under `.viberevert/` in
your repository. This page documents the persisted files, their schema versions,
and which parts are a stability surface you can rely on. These artifacts stay on
your machine; the tools and agents you wrap have their own network and storage
behavior. `viberevert init` adds `.viberevert/` to your `.gitignore`.

## Directory layout

```text
.viberevert/
├── active-session.json                    # the active session, if any
├── sessions/<session-id>/
│   ├── session.json                        # session record
│   ├── before-status.txt                   # git status at start (audit)
│   ├── after-status.txt                    # git status at end (audit)
│   ├── after-status.z                      # git status at end, machine form
│   ├── commands.log                        # one line per guarded command
│   ├── contribution.json                   # what the session changed
│   ├── checkpoint/                         # the pre-session checkpoint
│   │   ├── manifest.json
│   │   └── rollback/…                      # patches + tarballs (see below)
│   ├── report.json                         # check report for this session
│   ├── expansions/NNNN.json                # authority-expansion chain, one per record
│   ├── rollback-dry-run-receipt.json       # whole-session preview
│   ├── rollback-receipt.json               # whole-session apply
│   ├── selective-rollback-dry-run-receipt.json   # selective preview
│   └── rollbacks/<rb_ULID>/                # one selective apply invocation
│       ├── attempt.json                    # pre-mutation marker
│       └── receipt.json                    # completed result
├── checkpoints/<checkpoint-id>/            # standalone checkpoints
│   ├── manifest.json
│   └── rollback/…
├── objects/                                # content-addressed contribution objects
└── reports/<report-id>/report.json         # ad-hoc (non-session) reports
```

Files are created only when the corresponding operation occurs; an individual
session directory may contain only a subset.

## Persisted formats (the versioned surface)

Eight kinds of file are JSON validated by a strict schema in
`@viberevert/session-format` — unknown fields are rejected, not ignored. These
are the schema-validated on-disk formats governed by VibeRevert's format-version
and migration discipline:

| File | Path | Schema |
|---|---|---|
| Active-session lock | `.viberevert/active-session.json` | `ActiveSessionLock` |
| Session record | `.viberevert/sessions/<id>/session.json` | `SessionState` |
| Checkpoint manifest | `…/manifest.json` | `Manifest` |
| Check report | `…/report.json` | `ReportFile` (wraps a `SessionReport`) |
| Rollback receipt | `…/rollback-receipt.json`, `…/rollback-dry-run-receipt.json` | `ReceiptFile` |
| Session contribution | `…/contribution.json` | `SessionContributionFile` |
| Rollback attempt marker | `…/rollbacks/<rb_ULID>/attempt.json` | `RollbackAttempt` |
| Selective rollback receipt | `…/rollbacks/<rb_ULID>/receipt.json`, `…/selective-rollback-dry-run-receipt.json` | `SelectiveRollbackReceipt` |
| Authority expansion event | `…/expansions/NNNN.json` | `AuthorityExpansionEvent` |

Some structures are **nested inside** those files and never written on their
own: a `ReportFile` contains a `SessionReport`, which contains `ChangedFile` and
`CheckResult` entries, each `CheckResult` containing `Evidence`; a `ReceiptFile`
contains `RollbackFileResult` and `RollbackFailure` entries; a
`SessionContributionFile` contains `SessionContributionEntry` entries, each
holding two `PathState` values and a `ContentDelta`; `SessionState` embeds an
`EvaluationSnapshot`. Both rollback receipts are documented in full by the
[rollback contract](rollback-contract.md).

### The three 0.8.0 artifacts

**`contribution.json`** is the durable record of what a session changed, written
by `viberevert end`. It carries the session and checkpoint ids, the HEAD SHAs
either side of the session, and one entry per changed path: the path and any
previous path, the operation, its change-group id, the complete `PathState`
before and after, and the content delta. `PathState` has two independent axes,
worktree and index, because one `kind` cannot express an unstaged deletion or a
staged deletion with a worktree file present.

`session.json` records `contribution_path` and `contribution_sha256` over the
exact persisted bytes. Every consumer walks that chain before acting, and the
digest is taken over the raw bytes before parsing, never over a
re-serialization.

**`attempt.json`** is the pre-mutation crash-recovery marker for one selective
apply. Its presence without a sibling `receipt.json` means mutation may have
started and did not finalize.

**The selective receipt** records which change groups were selected, what each
selected path did, and what the two integrity passes and the project's own
verification commands found.

**Which rule produced each finding, and which version of it ran**, is recorded on
the report wrapper as `rule_provenance`: one entry per unique rule id cited by
`report.results`, sorted, and discriminated by `kind`.

| `kind` | Describes | Carries |
|---|---|---|
| `detector_rule` | a rule a registered detector owns | `rule_id`, `detector_id`, `rule_version` |
| `derived_summary` | a summary the noise budget synthesized | `rule_id`, `derivation_version`, `member_count`, and `sources`: one nested row per contributing rule, each with its `detector_id`, `rule_version` and `finding_count` |

A summary's rule id (`cluster.low-tail`, `cluster.<category>-tail`,
`cluster.tail`) belongs to no detector, so it cannot be described as one. Its
row names the rules it summarized instead, and the `finding_count` values must
sum exactly to `member_count`. That sum is the completeness evidence: the row
proves it covered every member without persisting every summarized finding.
Summaries are never nested, so a source is never itself a summary.

It lives on the WRAPPER rather than on each finding for a structural reason: the
report body shares its version constant with the checkpoint manifest, so adding
fields to findings would declare every existing manifest stale for a change about
detectors.

`rule_version` is deliberately not part of `rule_id`. Finding ids are derived by
hashing the rule id, so folding a version in would change every finding id on
every increment and break `--finding` values already recorded in receipts.

Three states, all distinct:

| Value | Meaning |
|---|---|
| a non-empty array | provenance recorded |
| `[]` | the report has no findings |
| `null` | the report predates provenance. **Readers only**: a current writer cannot produce it |

The wrapper moved to schema version `1.1` for this field. A current reader
accepts a `1.0` report and normalizes it with `rule_provenance: null`; a `1.0`
reader rejects a `1.1` report rather than misreading it.

**What the session's authority had to say** about the changes it made is
recorded on the report wrapper as `integrity_events`, present only on a
session-bound report whose session was started with a declared scope or policy.

Each event carries its subject, its outcome, its evidence and the pair that
keeps its wording honest:

| Field | Meaning |
|---|---|
| `capability_timing` | `post_write`, the only value a 0.9 surface can deliver: nothing here gates a write before it happens |
| `enforcement_effect` | `detected_after_write`, for the same reason. **A `DENY` never means prevented** |
| `subject` | either the change groups the outcome applies to, each with its paths and their reason codes, or an authority-wide budget violation with the groups that contributed to the count |
| `outcome` | `decided` with the rule that decided, or `unresolved_authority`, `no_matching_rule`, `no_policy_configured`, or `not_decidable_by_rule` |
| `findings` | each raw finding once, with its paths, whether it was eligible for policy, and the groups it reached |

Three states are distinct and all three are load-bearing:

| Value | Meaning |
|---|---|
| a non-empty array | the authority was evaluated and had subjects |
| `[]` | the authority was evaluated and there were no subjects |
| absent | no authority was bound, or no evaluation ran |

A failure is **none of those**. If the evaluation or the decision refuses, no
report is written at all, because both remaining spellings already mean
something a reader depends on.

**The findings are recorded on the event rather than read from the report**, and
that is not duplication. The report persists the **clustered** findings, while
the evaluation reads the **raw** ones, so a finding absorbed into a cluster
summary has no counterpart in `report.results`. Without its own evidence an
event could not say which findings produced it, and a context-only finding
would be silently absent rather than explicitly excluded.

Every event repeats the report's id, contribution digest and timestamp, and the
wrapper refines all three equal to the enclosing report, plus one authority
digest across all events and each change group in at most one event. The copies
exist so an event can be consumed on its own; the refinements are what make a
copy that cannot disagree.

**Why the selection was made** is recorded on both artifacts, as
`selection.source` on the attempt marker and `selection_source` on the receipt.
It is a discriminated value, not a bare selector object:

| `kind` | Meaning | Also carries |
|---|---|---|
| `selectors` | A person asked for these change groups, by `--only`, `--except`, `--risk` or `--finding` | `selectors`, the exact families supplied |
| `scope_violation` | A policy decision produced the selection; no selectors were typed | nothing further |

The `scope_violation` arm carries only its discriminant on purpose. The
authority it was judged against, the decision, and the reason codes belong to
the decision and integrity-event records, and copying them here would duplicate
state across artifacts that then have to be kept consistent, while still not
identifying which decision was responsible. The binding that matters is already
present: `session_id`, `contribution_sha256`, `resolved_change_group_ids` and
this discriminant.

Both artifacts moved to schema version `1.1` for this field. A reader of the
current version accepts a `1.0` artifact and normalizes it, since every `1.0`
selection has selectors and therefore maps unambiguously onto the `selectors`
arm. A `1.0` reader rejects a `1.1` artifact rather than misreading it, because
these schemas refuse unknown fields.

**A note on `contribution_sha256` across platforms.** The digest is not stable
between operating systems, by design. A regular file's executable bit is a real
boolean on POSIX and unreportable on Windows, where the capture records `null`
for unknown. Two captures of identical content on different platforms therefore
produce different contribution bytes and different digests. This is the artifact
being truthful about what it could observe; do not treat the digest as a
content-identity across machines.

Machine-readable JSON Schema exports are provided from `@viberevert/session-format`
for structural validation and tooling. They do not encode every runtime rule,
including some cross-field constraints and identifier semantics.

## Raw capture files (not schema-versioned)

Rollback-capture and audit files are not JSON artifacts and carry no schema or
version. They are operational capture files rather than VibeRevert JSON formats:
patch and status files use Git output formats, archive files use gzip-compressed
tar, and `commands.log` is JSON Lines.

- `rollback/unstaged.patch`, `rollback/staged.patch` — `git diff` patches.
- `rollback/tracked-dirty.tar.gz`, `rollback/untracked.tar.gz` — gzip-compressed tar archives of captured working-tree content.
- `before-status.txt`, `after-status.txt` — `git status --porcelain=v1` text, for audit only.
- `after-status.z` — `git status --porcelain=v1 -z` bytes, used for the rollback dirty-tree comparison.
- `commands.log` — one JSON object per line, per guarded command.
- `failed-active-session-lock.json`: present only after a failed session start, and **quarantined bytes rather than a format**. See below.

Internal advisory locks under `.viberevert/.locks/` are an implementation detail,
not a persisted format.

### `failed-active-session-lock.json`

If `viberevert start` writes `active-session.json` and then cannot verify what
it wrote, and the file on disk cannot be identified as belonging to this
session, those exact bytes are moved into the session directory under this name
and the start is reported as failed.

It carries **no `schema_version`, has no schema, and is never parsed by
anything.** It exists so the failed bytes survive for diagnosis while
`active-session.json` is unblocked, which lets the next `viberevert start`
proceed. The session directory it sits in has already been verified and is
never deleted; it appears in `viberevert sessions` as `crash_interrupted`.

## Schema versions

Each versioned file embeds a `schema_version`. There are **eight independent
version constants**, and they do **not** advance together: a change to one does
not force a bump in the others.

| Format axis | Version constant | Current version |
|---|---|---:|
| Session state and active-session lock | `SESSION_STATE_SCHEMA_VERSION` | `1.1` |
| Checkpoint manifest and report body | `SCHEMA_VERSION` | `1.0` |
| Report-file wrapper | `REPORT_FILE_SCHEMA_VERSION` | `1.1` |
| Rollback receipt | `RECEIPT_FILE_SCHEMA_VERSION` | `1.0` |
| Session contribution | `CONTRIBUTION_FILE_SCHEMA_VERSION` | `1.0` |
| Rollback attempt marker | `ROLLBACK_ATTEMPT_SCHEMA_VERSION` | `1.1` |
| Selective rollback receipt | `SELECTIVE_ROLLBACK_RECEIPT_SCHEMA_VERSION` | `1.1` |
| Authority expansion event | `AUTHORITY_EXPANSION_SCHEMA_VERSION` | `1.0` |

**All eight axes now have producers.** The authority expansion event gained
one in 0.9.0: `viberevert scope request` and `viberevert scope decide` write it,
one record per file, under `.viberevert/sessions/<id>/expansions/`:

```text
.viberevert/sessions/<sess_ULID>/expansions/0001.json   request
.viberevert/sessions/<sess_ULID>/expansions/0002.json   decision
.viberevert/sessions/<sess_ULID>/expansions/0003.json   application
```

Four-digit zero padding, so lexical order is sequence order. A filename that
does not match `NNNN.json` is **ignored** by the reader, which is what makes a
leftover `*.tmp.<hex>` sibling inert after an interrupted publication. The
directory comes into existence with the first record rather than at `init`, the
same treatment `objects/` gets.

A record is refused, not repaired, when it is not a regular file, when the
sequence in its name is not the one inside it, when it names another session,
when it binds to a different session-start authority, or when it does not parse.
The last two are checked on **every read** rather than only at write time.

It is **three records**, a request, a decision and an application. A decision is
captured through the CLI and records its channel rather than a person, and a
project policy cannot decide an expansion at all: see
[the scope contract](scope-contract.md#expanding-scope-mid-session). An
`ALLOW_ONCE` application names the contribution and the exact change groups it
waives, so it is a post-session waiver rather than a mid-session one.

A decision carries the **complete** intended application, binding included,
rather than just its mode. That is what lets a crash between the decision and
its application resume from the decision record alone, without rereading a
`report.json` that a later `check` may already have overwritten.

> A previous revision of this section said "the last three axes are declared,
> not yet produced". That was true when the 0.8.0 schemas landed and stopped
> being true when 0.8.0 shipped their producers: the session contribution is
> written by `viberevert end`, and the rollback attempt marker and both receipts
> are written by `viberevert rollback`. Corrected here.

### The session-start authority carries no constant of its own

0.9.0 adds an authority snapshot to the session record: the scope a session was
authorized to change and the project policy it is judged against. It is
**nested inside `session.json`**, as a sibling of the evaluation snapshot, so it
rides `SESSION_STATE_SCHEMA_VERSION` and adds no separate axis.

**That one constant moves TWO artifacts.** `active-session.json` is a strict
subset of the same base schema, so the move from `1.0` to `1.1` applies to the
lock as well. Both have an any-version reader, because a session started under
0.8 and still active when you upgrade has a `1.0` lock on disk and must stay
readable.

The field is optional, and its absence is a supported state rather than a
defect: the zero-configuration path records no authority at all. A session that
predates 0.9 and a `1.1` session with no authority behave identically, which is
why the reader lifts the version and adds nothing else.

The authority expansion event does get its own axis, because it is a standalone
artifact that no older reader has ever seen, which is why it starts at `1.0`
with no any-version reader.

### Session intent replaced the bare `task` field

`session.json` records what the session was asked to do as a structured
`intent`, not the flat `task` string it carried through 0.8:

```json
"intent": { "channel": "cli", "text": "fix the auth flow" }
```

`channel` is the **capture channel**: `cli`, `integration` (with an
`integration_id`, for example `mcp`), or `legacy_unattributed`.

**It is a channel, not an actor.** An agent can invoke
`viberevert start --task`, so `cli` says how the text arrived and nothing about
who supplied it. **It is also caller-declared and unverified**: a program
calling `@viberevert/core` directly can label the channel however it likes, so
treat it as context, never as provenance or authority.

`legacy_unattributed` appears only on a record **lifted from 1.0**, where the
channel was never recorded. A fresh session cannot declare it. The lift uses it
rather than guessing `cli`, because 0.8's MCP `start_session` tool wrote `task`
too, so a 1.0 record genuinely cannot say which route it came through.

**Intent is context, never authority.** It lives beside `authority_snapshot`,
never inside it, and the authority digest does not cover it, so changing the
intent text cannot change what a session is judged against.

Two surfaces still spell it `task`, and both are display projections of
`intent.text`: `active-session.json`, for the "a session is already active"
refusal, and the task field on a report. The `--task` flag and the MCP `task`
input are unchanged.

**A report says which of the two produced its task.** `report.task` can be the
stored intent text or a `check --task` argument, and the report records that in
a required `task_provenance`:

```json
"task_provenance": {
  "source": "session_intent",
  "session_intent": { "channel": "cli", "text": "fix the auth flow" }
}
```

`source` is `session_intent`, `explicit_check_task` or `none`. When a task was
given at check time on a session that had stored intent, both are recorded:
`source` is `explicit_check_task` and the stored record travels anyway, because
an override does not rewrite stored intent. See
[the project-policy contract](project-policy-contract.md#report-task-provenance).

### A report's reason codes are bounded by WHERE they are stored

A report stores reason codes in two positions, and each admits only the codes
that can describe what it is about:

| Position | Admits | Count |
|---|---|---:|
| one path's evidence | codes that describe a single path | 6 |
| an integrity event | those, plus the event-level codes | 11 |

So a path cannot carry `scope.budget_files_exceeded`, because a budget counts
changes and is not a property of one alias, and neither position accepts an
`expansion.*` code, because an expansion outcome belongs to a decision record in
the authority-expansion family.

An **empty** code list stays valid in both positions. It means no scope was
bound, or that a policy-only evaluation classified nothing, which is a different
statement from the narrowed domain.

A path's **classification** is deliberately not stored. It is a total function of
that path's codes, and `scope.deletion_denied_path` is excluded from it: a
deletion denial and a position in the envelope are orthogonal facts, so an
in-scope deletion of a path the scope forbids deleting classifies **inside the
scope** and is **still a scope violation**. Those are two statements, and a
report makes both.

### An applied authority record says whether it widened the scope

`authority_evaluation_binding.applied_authority_events` holds every applied
expansion **and waiver**, because both change what an evaluation is judged
against. Each entry carries its mode:

```json
{ "sequence": 6, "event_digest": "...", "application": "EXPAND_SESSION_SCOPE" }
```

Without the mode a reader could not tell a widening from a waiver, so a report
could not state that the declared scope had been widened. Subtracting the
waivers is not a substitute: a waiver appears in a report only through a group's
`waived_by_sequence`, and an `ALLOW_ONCE` covering change groups absent from a
given report leaves no trace in it, so the cited sequences are a lower bound.

A group's `waived_by_sequence` must name an applied **`ALLOW_ONCE`**. An
expansion waives nothing, so a group citing an `EXPAND_SESSION_SCOPE` sequence
would be pointing at the wrong record.

### The 0.9.0 scope and policy vocabulary is PROVISIONAL during the beta series

The scope contract, the project-policy rule vocabulary and the reason-code names
are implemented and shipped in `0.9.0-beta.N` **before** the bounded discovery
finding exists. That finding may revise them. Treat these names and shapes as
provisional until 0.9.0 leaves beta, and do not build a long-lived external
consumer on them yet.

What a revision costs, stated so it is predictable: it bumps **every affected
persisted artifact family**, each with its own any-version reader and its own
`MIGRATIONS.md` note. One vocabulary reaches more than one artifact, so a
revision may move **more than one constant** at once.

A `report.json` therefore carries **two** `schema_version` fields: the outer
`ReportFile` (`REPORT_FILE_SCHEMA_VERSION`) and the inner report
(`SCHEMA_VERSION`). The active-session lock is a subset of the session record and
shares `SESSION_STATE_SCHEMA_VERSION`.

Schema versions are independent of the npm package and CLI versions. A new
VibeRevert release does not necessarily change an on-disk format, and a
format-version change is a separate, migration-gated event.

## Stability and compatibility

Stable:

- The **export surface** of `@viberevert/session-format` — its schemas, types,
  and helpers. Internal module layout may change without a major bump as long as
  that surface holds.
- The **version-bump discipline**: while a format is pre-1.0 it may change with
  documented migration notes; after 1.0 a breaking change requires a major
  version bump. Every version change ships with a migration note and updated
  schemas.

Not implied:

- A field existing today is **not** necessarily a permanent field-level
  guarantee. New **optional** fields can be added within an unchanged
  `schema_version` (older files stay valid — the machine-readable end-of-session
  snapshot path was added this way). A breaking change to an existing field is
  what triggers a version bump.
- Because the schemas are strict, a file never silently carries unknown fields;
  reading one with unexpected keys fails loudly rather than ignoring them.

Treat the persisted files as a validated, versioned format with a clear change
discipline — not as a frozen, field-by-field public API.
