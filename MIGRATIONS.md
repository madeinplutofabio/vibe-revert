# Migrations

What changes for existing repositories when VibeRevert's persisted formats
evolve, and what you have to do about it.

The short version for 0.8.0: **nothing breaks, nothing needs migrating, and no
command changes behavior unless you pass a new flag.** Every new schema field is
optional and every existing artifact stays valid and readable.

---

## 0.8.0 Surgical Recovery

0.8.0 adds selective rollback: restoring only part of what a session changed,
rather than all of it. That needs a durable record of what the session
contributed, which earlier versions never captured.

### What is added

| Artifact | Path | Written by |
|---|---|---|
| Session contribution | `.viberevert/sessions/<id>/contribution.json` | `viberevert end` |
| Contribution objects | `.viberevert/objects/` | `viberevert end` |
| Evaluation snapshot | embedded in `session.json` | `viberevert start` |
| Selective preview receipt | `.viberevert/sessions/<id>/selective-rollback-dry-run-receipt.json` | `viberevert rollback <selector>` |
| Attempt marker plus receipt | `.viberevert/sessions/<id>/rollbacks/<rb_ULID>/` | `viberevert rollback <selector> --apply` |

`session.json` gains `contribution_path`, `contribution_sha256` and
`evaluation_snapshot`; check reports gain `source_contribution_sha256`, and
findings gain `finding_id` and `affected_paths`. All optional.

### There is no migration step

You do not run anything. There is no `viberevert migrate`, and no upgrade
rewrites an existing file.

- Existing `session.json`, `report.json`, checkpoints and rollback receipts stay
  valid and are read exactly as before.
- The new fields are optional, so a record written by an older version parses
  under 0.8.0 unchanged.
- Whole-session rollback is untouched. Same refusals, same receipts, same paths,
  same exit codes.

### What older sessions can and cannot do

Which capabilities a session has depends on when it started and when it ended,
because the evidence is captured at those two moments and cannot be recreated
afterwards.

| Session | Selective rollback | `--risk` / `--finding` | Verification commands | Whole-session rollback |
|---|---|---|---|---|
| Started and ended under 0.8.0 | yes | yes, after generating or regenerating the report with 0.8.0-beta.2 or later | yes | yes |
| Started before 0.8.0, still active at upgrade, ended under 0.8.0 | yes, path selectors only | no | no | yes |
| Ended before 0.8.0 | no | no | no | **yes, unchanged** |

### Reports written by 0.8.0-beta.0 or 0.8.0-beta.1 need regenerating

`--risk` and `--finding` resolve against a report, and they require that report
to record which contribution produced its findings, as
`source_contribution_sha256`. In `0.8.0-beta.0` and `0.8.0-beta.1` nothing wrote
that field, so every report those versions generated was unbound and both
selectors refused. Re-running `check` on an affected version reproduced the same
unbound report, which made the refusal's own advice impossible to follow.
`0.8.0-beta.2` writes the binding. What this means in practice:

- **Your sessions and contributions are unaffected and remain valid.** The
  defect was in the report, not in the captured evidence.
- **Existing unbound reports remain schema-valid.** The field is optional, so
  nothing is corrupt and nothing fails to parse.
- **No automatic migration runs, and no artifact is rewritten for you.**
- **If you hold a contribution-backed report from beta.0 or beta.1, re-run
  `viberevert check --since <session>`.** The regenerated report carries the
  binding, after which `--risk` and `--finding` work on that session.
- **A session with no evaluation snapshot cannot gain these selectors by
  re-running anything.** Its authoritative session-start configuration was never
  recorded, so there is nothing for a report to be bound to. Use `--only`,
  `--except`, or whole-session rollback, as the table above says.

**An absent binding is not by itself a defect.** Several reports are
legitimately unbound, and always were, because their findings did not come from
a persisted contribution: ad-hoc reports, reports for a session that is still
active, reports for a session with no evaluation snapshot, and reports for an
ended session whose check fell back to a checkpoint-versus-live diff. Only a
contribution-backed report written by beta.0 or beta.1 is affected by this
correction.

**A session ended before 0.8.0 cannot be back-filled.** Its after-state is
physically gone: earlier versions recorded only path sets at `end`, with no
content, digests or index state, and the working tree has moved on since. There
is no honest way to reconstruct what the session contributed, so selective
rollback refuses rather than guessing. Whole-session rollback keeps working on
those sessions exactly as it always has, which is the recovery path they were
designed for.

**A session that was still active when you upgraded is supported.** Its
checkpoint exists and its after-state is still on disk, so its contribution is
captured normally when it ends. It has no evaluation snapshot, because that is
written at `start`, which already happened. The consequences:

- Path selectors, `--only` and `--except`, work.
- `--risk` and `--finding` do not, since they resolve against a report bound to
  a snapshot that does not exist.
- Verification commands do not run for it.
- For the untracked surface, the exclude policy falls back to
  `manifest.untracked.exclude_patterns`, the list persisted in that session's own
  checkpoint at capture time, so path-only recovery has a defined policy source
  rather than an implied one.

### Things worth knowing before you rely on it

**`.viberevert/objects/` grows.** Contribution capture stores changed content
there, content-addressed and deduplicated. Nothing prunes it yet. It is
gitignored along with the rest of `.viberevert/`.

**`viberevert end` does more work than it used to.** It hashes every present
tracked regular file to build the candidate set, and again at the coherence
fence. That is the same order of work `viberevert start` already does. If `end`
feels slower on a large repository, this is why.

**`end` refuses rather than capturing incoherent evidence.** If the working tree
changes while the contribution is being captured, `end` fails with
`EndStateChangedDuringCapture` and the session stays active. Re-run it once the
tree is settled. A partially captured contribution would be worse than none,
because everything downstream trusts its digest.

**A second concurrent `end` is refused immediately** with
`ConcurrentOperationError`, before doing any capture work.

**`verify.commands` now executes.** It was parsed and validated but never run in
the beta. As of 0.8.0 a selective rollback apply runs it, from the snapshot taken
at `viberevert start` rather than from live config. If you have entries in
`verify.commands` that you never expected to run, review them before your first
selective apply. See [docs/config.md](docs/config.md) for exactly where they
execute and where they do not.

**`contribution_sha256` is not comparable across operating systems.** A regular
file's executable bit is a real boolean on POSIX and unreportable on Windows,
where the capture records unknown. The same content captured on two platforms
therefore yields different digests. This is deliberate: the artifact records what
it could actually observe. Do not use the digest as a cross-machine content
identity.

### Downgrading

Going back to a pre-0.8.0 version leaves the new files on disk, where the older
code ignores them. The older code will, however, reject a `session.json`
containing the new fields, because these schemas reject unknown fields rather
than ignoring them. If you need to downgrade, do it on a repository whose
sessions were all created by the older version, or remove `.viberevert/` and
start fresh.

---

## 0.9.0: the rollback artifacts record WHY a selection was made

Two artifacts moved from schema version `1.0` to `1.1`:

| Artifact | Field | Was | Is |
|---|---|---|---|
| `rollbacks/<rb>/attempt.json` | `selection` | `selectors` | `source` |
| `rollbacks/<rb>/receipt.json` | top level | `selectors` | `selection_source` |

`source` and `selection_source` are the same discriminated value: either
`{ kind: "selectors", selectors: { ... } }`, or `{ kind: "scope_violation" }` when
a policy decision produced the selection rather than a person typing one.

**Nothing to do.** 0.9.0 reads a `1.0` attempt marker or receipt and normalizes
it on the way in. Every `1.0` selection carries selectors by construction, so it
maps onto the `selectors` arm unambiguously; nothing is guessed and nothing is
lost. Existing sessions, contributions and reports are untouched by this change.

**Why the version moved at all.** These schemas reject unknown fields rather than
ignoring them, so a 0.8.x reader handed a 0.9.0 artifact refuses it instead of
misreading it. The bump is what makes that refusal explicit rather than
accidental.

**Downgrading.** A 0.8.x VibeRevert cannot read a `1.1` attempt marker or
receipt. Rollback invocations recorded by 0.9.0 will be reported as unreadable
by the older version. Sessions, contributions and reports stay readable. If you
need to downgrade, do it on a repository whose rollbacks were all performed by
the older version.

**Why the shape changed.** The old `selectors` field was required, and a
selection produced by a scope violation has no selectors at all, so the mandatory
pre-mutation marker could not be written for one. Without this change the 0.9.0
bridge from a detected scope violation into selective recovery could not run,
because the mutation could not legally begin.

### The same bump also gave the apply receipt three outcomes

The `1.1` apply receipt is a union over `outcome`, not a single shape:

| `outcome` | Meaning | Carries |
|---|---|---|
| `succeeded`, `failed` | the transaction ran | the recovery checkpoint id and all three verification records |
| `refused_before_start` | planning produced conflicts; nothing was authorized | neither |
| `noop` | nothing required restoring; a successful invocation | neither |

Each arm is a closed object, so the fields an arm lacks are **rejected** rather
than merely absent: a refusal cannot claim an emergency checkpoint that was never
created, and an executed apply still cannot omit its verification record.

**Why it changed.** A conflicted apply previously left **no receipt at all**,
which contradicted this document's own guarantee that every invocation persists
one. Worse, it surfaced an internal eligible-plan guard as the user-facing
reason, with retry guidance that was wrong for every conflict kind. The two
preflight outcomes now record what happened, in their own invocation directory,
with no attempt marker: for them the marker's absence is the evidence that
nothing was authorized. The history scan recognizes that and treats such an
invocation as complete rather than inconsistent, so a refused apply never blocks
a later one. An executed outcome with no marker, and any `1.0` receipt with no
marker, remain inconsistent as before.

**Nothing to do.** No `1.0` artifact changes meaning, and `1.1` was never
released before this, so no receipt on disk needs migrating.

### Every receipt now states what its conclusions rest on

Both modes gained a required `assessment_basis`:

| Value | Who records it |
|---|---|
| `plan_and_oracle` | every dry run, and every executed apply |
| `plan_only` | `refused_before_start` and `noop` |

A dry run materializes a session-start oracle, and evidence from it can override
a planner verdict, so the same plan can be reported as `missing_evidence` there
and `unsupported_state` by a refused apply. That is not a defect in either: a
refusal opens no oracle, because it already has enough evidence to refuse safely
and opening one would add latency and a failure mode to a decision needing
neither. The field makes the difference explainable instead of leaving a reader
to treat it as a contradiction.

A `1.0` receipt read today is normalized with `plan_and_oracle`, derived rather
than guessed: `1.0` had no invocation that did not open an oracle.

### The per-path vocabulary is named for the phase, not the mode

`DryRunPathOutcome`, `DryRunPathResult` and their schemas are **deprecated
aliases** of `PreflightPathOutcome`, `PreflightPathResult` and theirs. The old
names still work and denote the same objects, so existing code keeps compiling;
they were renamed because a dry run is no longer the only invocation that records
these, and a type called `DryRun*` appearing in an apply receipt teaches the
wrong model.

---

## 0.9.0: reports record which rule produced each finding

The report wrapper moved from schema version `1.0` to `1.1` and gained one
field:

```json
"rule_provenance": [
  { "rule_id": "path-classifier.generic.gh-actions",
    "detector_id": "path-classifier",
    "rule_version": 1 }
]
```

One entry per unique rule id cited by `report.results`, sorted, with no missing
or extra entries.

**Nothing to do.** 0.9.0 reads a `1.0` report and normalizes it on the way in,
with `rule_provenance: null` meaning "this report predates provenance". That is
deliberately distinct from `[]`, which means "this report has no findings". Both
read paths accept legacy reports: `--risk` and `--finding` keep working against
a report you already have, and default report resolution keeps finding it.

**Finding ids are unchanged.** They are derived by hashing the rule id, and the
version is a separate field precisely so an increment cannot move them. Any
`--finding` value you have recorded still resolves.

**Why the version moved.** These schemas reject unknown fields rather than
ignoring them, so a 0.8.x reader handed a 0.9.0 report refuses it instead of
misreading it. The bump makes that refusal explicit rather than accidental.

**Downgrading.** A 0.8.x VibeRevert cannot read a `1.1` report. Re-run
`viberevert check` under the older version to regenerate one, or keep the older
version's reports. Sessions, contributions, manifests and receipts are
unaffected: the checkpoint manifest shares a version constant with the report
BODY, and neither moved.

**One visible output change.** `--json --threshold <level>` filters findings,
and now filters their provenance to match. Without that the rendered document
would cite rules it no longer shows and fail its own schema. The file on disk is
untouched; the threshold remains output-only.

---

## 0.9.0: a deleted file is recorded as deleted

A file the agent removed from the working tree without staging the removal was
recorded in the session contribution as `modified`, not `deleted`, and the
report repeated that. `rm`, `fs.unlink` and `git apply` all produce exactly
that state: the file leaves the worktree while the index still holds the blob
from `HEAD`.

**Why it mattered.** Two declared constraints key on the deleted operation, so
neither could fire against the commonest way an agent deletes a file:

| Constraint | Reason code |
|---|---|
| `limits.deletion_denied` | `scope.deletion_denied_path` |
| `limits.max_deletions` | `scope.deletion_limit_exceeded` |

A third consumer reads the same field, the waiver's hypothetical re-evaluation,
so an `ALLOW_ONCE` also judged such a group against the wrong operation.

Staged deletions were recorded correctly throughout, which is why this survived:
the rarer path was the right one.

**What changed.** The operation is now decided on the worktree axis. Worktree
presence determines file lifecycle; an index-only transition decides it only
when the file is absent on both sides, where the index is the sole axis that can
testify; every other index difference remains the `index_changed` facet. So
`git rm --cached` on a file still on disk is still a modification, not a
deletion.

**Two further results change with it**, both more accurate than before:

- recreating a file that was deleted *before* the session is now `added`
  rather than `modified`;
- an unstaged rename (`mv a b`) is now `deleted` plus `added` rather than
  `modified` plus `added`. It is still not recorded as a rename: rename identity
  requires index evidence, and an unstaged move leaves the index naming the old
  path.

**Change-group ids do not move.** They are derived from the session id and the
path aliases only, and the unstaged-rename pair already sat in two groups.

### An affected contribution keeps working, and is never rewritten

The contribution schema now refuses an entry whose operation contradicts its own
recorded states, in two cases:

- `modified` with worktree presence differing between `before` and `after`;
- `modified` with no file on either side and the index presence differing.

A session that ended **before** this fix, and that deleted a file without
staging it, holds an entry of the first kind. **Nothing to do.** It keeps
working.

**The repair is read-only and happens in memory.** Every disk reader goes
through an any-version reader that corrects the operation from the entry's own
`before` and `after` states, which were always recorded correctly. The bytes on
disk are never touched, so `contribution_sha256` stays the digest of exactly
what is persisted and every authority binding that cites it still verifies.
Change-group ids are unaffected too: they derive from the session id and the
path aliases only.

So `viberevert check` reports the deletion and applies your deletion
constraints to it, and `viberevert rollback` restores the file, on a session
written by `0.8.0-beta.2`.

**The repair is deliberately narrow.** It applies only when all three hold:
the operation is `modified`, worktree presence changed, and the
worktree-absent side still carries an index entry. That third condition is the
released defect's signature: without an index entry the old classifier would
already have said `added` or `deleted`, so such an entry is not this defect and
stays rejected. Nothing else is repaired, and the strict schema that writers
use is unchanged, so no newly written artifact can carry the defect.

---

## 0.9.0: a modification has to say what it modified

The contribution schema now refuses an entry whose operation is `modified` and
whose facet set is empty.

`modified` is the only operation that names no transition of its own, so it is
the only one whose entry has to point at what changed. `added`, `deleted` and
`renamed` each name their own transition and keep accepting an empty facet set.
For `renamed` that is not a concession: a pure rename has structurally identical
states on both sides, and the path transition is the whole of the change.

**Nothing to do for a session written by this version or later.** The rule
refuses nothing the producer can write. Reaching `modified` already requires
unchanged worktree presence and no type change on either axis, and an entry whose
two sides are identical is dropped rather than written, so whatever is left to
differ lands on a facet: an index difference on `index_changed`, a content or
symlink-target difference on `content_changed`, an executable-bit difference on
`mode_changed`.

**A session written by `0.8.0-beta.2` is already handled.** The released
union-presence classifier, described in the section above, decided file lifecycle
from worktree **or** index presence, and mislabelled one whole family as
`modified`: every path whose worktree presence changed while an index entry
persisted on both sides. That covers a worktree-only deletion, a file recreated
after a deletion that predated the session, and the source side of an unstaged
rename, which git reports as a deletion plus an addition. Those entries carry no
facet either, because none of the four facets can describe a file arriving or
leaving.

The compatibility reader normalizes that exact family **before** this rule is
evaluated, so such an entry arrives as `added` or `deleted`, where an empty facet
set is correct, and it keeps working unchanged. The repair is not widened to
cover facetless entries in general: an entry claiming `modified` with no facet
and no worktree-presence change is not that defect, no released producer could
write one, and it is refused rather than guessed at.
## 0.9.0: reports say where their task came from

The report wrapper gained a second required field on `1.1`, `task_provenance`:

```json
"task_provenance": {
  "source": "session_intent",
  "session_intent": { "channel": "cli", "text": "add rate limiting" }
}
```

`source` is one of three values:

| `source` | What it means |
|---|---|
| `session_intent` | The task IS the session's stored intent, verbatim |
| `explicit_check_task` | The task was given at check time with `--task` |
| `none` | The report has no task, and the session stored none |

**Why it is required rather than optional.** A report's `task` field could hold
either of the first two things, and nothing in the artifact told them apart, so
a report presented a `--task` argument as if it were what the session had been
asked to do. An optional field would have let a new writer reproduce that
ambiguity. `docs/project-policy-contract.md` recorded the obligation as owed
before 0.9.0 ships; this closes it.

When a task was given at check time on a session that HAD stored intent, both
are recorded: `source` is `explicit_check_task` and `session_intent` carries the
record anyway, because an override does not rewrite stored intent and a report
that dropped the record would hide what the session was actually asked for.

**Nothing to do.** 0.9.0 reads a `1.0` report and normalizes
`task_provenance` to `null`, meaning "this report predates provenance". That is
deliberately not `{ "source": "none" }`, which would claim no task came from
anywhere on exactly the legacy reports that carry one. Same treatment as
`rule_provenance`, for the same reason.

---

## 0.9.0: an applied authority record states whether it widened the scope

`authority_evaluation_binding.applied_authority_events` gained a third field:

```json
"applied_authority_events": [
  { "sequence": 3, "event_digest": "...", "application": "ALLOW_ONCE" },
  { "sequence": 6, "event_digest": "...", "application": "EXPAND_SESSION_SCOPE" }
]
```

**Why.** The list holds applied expansions AND applied waivers, because both
change what an evaluation is judged against and either can make a report stale.
With only a sequence and a digest, a reader could not tell the two apart, so a
report could not state that the declared scope had been widened at all.

Subtracting the waivers was not an available workaround. A waiver surfaces in a
report only through a group's `waived_by_sequence`, and an `ALLOW_ONCE` covering
change groups that are absent from a given report leaves no trace in that
report. The cited sequences are therefore a lower bound, and
`length - waivers` would have overstated the widening count on real artifacts.

**One rule got stricter with it.** A group's `waived_by_sequence` must now name
an applied `ALLOW_ONCE`, not merely any applied event. The weaker form was all
the schema could express while the list carried no mode, and it accepted a group
citing an `EXPAND_SESSION_SCOPE` sequence as the record that waived it. An
expansion waives nothing, so that citation pointed at the wrong record.

**Nothing to do.** Both fields are inside the unreleased `1.1` report wrapper,
and no published version wrote the two-field form.

---

## 0.9.0: two reason-code positions narrowed to what they can explain

A report stores reason codes in two places, and both accepted the whole
13-code registry. They now accept only the codes whose carrier matches:

| Position | Admits | Count |
|---|---|---:|
| `PathEvidence.reason_codes` | codes that describe one path | 6 |
| `IntegrityEvent.reason_codes` | those, plus the event-level ones | 11 |

So a path can no longer carry `scope.budget_files_exceeded` (a budget is not a
property of one alias) or `expansion.cli_allowed` (an expansion outcome belongs
to a decision record in another artifact family).

Empty lists stay valid in both positions. Emptiness means "no bound scope" or
"a policy-only evaluation", which is a different statement from a narrowed
domain, and narrowing the domain must not narrow the cardinality.

**Nothing to do** unless you WROTE a report programmatically and put a code in
a position it did not belong in. No VibeRevert version ever produced one: the
evaluator emits exactly the six path codes per alias and keeps the three budget
codes on budget events.

---

## 0.9.0: the session record carries the authority it was started with

`session.json` moved from schema version `1.0` to `1.1` and gained one optional
field, `authority_snapshot`: the scope a session was authorized to change and
the project policy it is judged against, recorded once at `viberevert start`.

**One version constant, two artifacts.** `active-session.json` is a strict
subset of the same schema, so it moved to `1.1` as well.

**Nothing to do.** 0.9.0 reads a `1.0` session and a `1.0` lock and lifts them
on the way in. A session you started under 0.8 and are still working in when you
upgrade keeps working, and `viberevert sessions` lists your older sessions
exactly as before.

**Ending a session started before 0.9 rewrites its record at `1.1`.** The data
is unchanged; only the version label moves. This is a consequence of keeping
writers strict: the end-of-session write rebuilds the whole record and validates
it against the current schema, and a version-tolerant writer would be the wrong
fix.

**Downgrading.** A 0.8.x VibeRevert cannot read a `1.1` session or lock. If you
need to go back, do it before starting new sessions under 0.9.0. Checkpoints,
contributions, reports and rollback receipts are unaffected by this bump.

### The same `1.1` also carries structured session intent

`session.json` records what the session was asked to do as a structured
`intent` rather than the flat `task` string, and both changes share the one
version bump:

```json
"intent": { "channel": "cli", "text": "fix the auth flow" }
```

`channel` is `cli`, `integration` (with an `integration_id` such as `mcp`), or
`legacy_unattributed`. It describes **how the text arrived**, not who supplied
it: an agent can invoke `viberevert start --task`. It is **caller-declared and
unverified**, so it is context rather than provenance.

**Nothing to do.** A `1.0` session's `task` is lifted to
`{ "channel": "legacy_unattributed", "text": <your task, unchanged> }`. The
channel is `legacy_unattributed` rather than `cli` because 0.8's MCP
`start_session` tool wrote `task` as well, so the record cannot say which route
it came through, and guessing would invent attribution. Your text is carried
through exactly, with no trimming or normalization.

**`--task` and the MCP `task` input are unchanged.** So is the task shown by
`viberevert sessions`, `viberevert end` and the "a session is already active"
refusal: those read the intent text.

**One tightening on new input.** A task containing a NUL character is now
refused at the CLI and at the MCP tool boundary. Existing records containing one
remain readable, because the 0.8 schema accepted them.

**Two version constants did NOT move together, deliberately.** This bump is on
the session axis. A revision inside an unreleased version is allowed because
`1.1` has never shipped: the latest released VibeRevert is `0.8.0-beta.2`, which
writes `1.0`. **Once `0.9.0-beta.N` ships, `1.1` is frozen** and any further
change to it needs `1.2`.

### Programmatic API changes, for consumers of the published packages

No CLI flag and no MCP wire input changed, but two exported function signatures
did. If you call the packages directly:

| Package | Was | Now |
|---|---|---|
| `@viberevert/core` | `startSession({ task: "..." })` | `startSession({ intent: { channel: "cli", text: "..." } })` |
| `@viberevert/cli-commands` | `startSessionOperation({ task: "..." })` | `startSessionOperation({ intent: cliCapturedIntent("...") })` |

Both take a **fresh** intent, so `legacy_unattributed` is rejected: that channel
exists only on lifted records. `cliCapturedIntent` is exported from
`@viberevert/cli-commands` for the CLI channel; build the integration form
directly as `{ channel: "integration", integration_id: "...", text: "..." }`.

The structure stops at the operation layer rather than one level deeper, because
that is where the CLI and the MCP tool diverge: a bare string would force the
channel to be guessed inside core, which is exactly the invented attribution the
lift avoids.

**Verification at start, and what a failure leaves behind.** `viberevert start`
now writes the session record, reads it back, and compares the exact bytes
before the session becomes visible. Two outcomes are worth knowing:

- **If the session record fails verification, nothing is published.** No session
  is created and none is active. Re-run `viberevert start`.
- **If the active-session marker fails verification, the session record is
  already written and verified, and is never deleted.** It appears in
  `viberevert sessions` as `crash_interrupted`. The marker is cleared so you can
  start again; if it could not be read at all, its exact bytes are preserved
  beside the session as `failed-active-session-lock.json` for diagnosis. The
  command tells you which happened and what to do next.

---

## 0.9.0: the scope and project-policy vocabulary arrives, declared only

0.9.0 adds the schemas for the session scope contract, project policy, the
reason-code registry and scope expansion. One new format axis appears,
`AUTHORITY_EXPANSION_SCHEMA_VERSION`, at `1.0`.

**Nothing to do, and nothing to migrate.** No command writes or reads any of it
yet. No existing artifact changed, no existing version constant moved, and a
session, report, contribution or receipt you already have is unaffected. The
schemas ship ahead of their producers so the formats are reviewable before
anything depends on them, which is the same sequence 0.8.0 used for the rollback
receipts.

**The session-start authority has no version axis of its own.** When a later
0.9.0 increment starts writing it, it lands nested inside `session.json` beside
the evaluation snapshot, and `SESSION_STATE_SCHEMA_VERSION` moves to `1.1` at
that point with its own entry here. It has not moved yet.

### This vocabulary is PROVISIONAL for the 0.9 beta series

The scope-contract fields, the policy rule vocabulary and the reason-code names
are implemented before the bounded user-discovery finding exists, and that
finding may revise them. If you build on these names during the beta series, a
revision may cost you a migration.

What a revision costs is bounded and predictable: it bumps **every affected
persisted artifact family**, each with its own any-version reader and its own
entry in this file. One vocabulary reaches more than one artifact, so a single
revision may move **more than one version constant** at once.

Once 0.9.0 leaves beta the vocabulary stops being provisional. Until then, treat
it as reviewable rather than stable.

---

## 0.9.0: project policy becomes declarable, under a NEW key

0.9.0 adds `project_policy` to `.viberevert.yml`. You can declare protected-path
groups and rules with predicates, priorities and decisions, and VibeRevert
validates, resolves and explains them.

**Nothing to do.** The key is optional, every existing config keeps loading
byte-for-byte unchanged, and a project that declares no policy behaves exactly as
before. No persisted artifact and no version constant moved.

**Nothing evaluates a policy yet.** A policy you declare today is checked for
correctness and is explainable; it does not change any command's outcome. The
evaluator arrives in a later 0.9.0 increment.

The full key reference is in [docs/config.md](docs/config.md#project-policy), the
normative rules in
[docs/project-policy-contract.md](docs/project-policy-contract.md), and the
reasoning in
[ADR 0010](docs/adr/0010-project-policy-input-and-limits.md).

### `policies` is now deprecated, and was NEVER enforced

If your `.viberevert.yml` has a `policies:` list, most likely written by
`viberevert init`, it looks like this:

```yaml
policies:
  - basic/web-app
  - basic/secrets
```

**Those entries have never done anything, in any release.** The key was parsed
and validated and then ignored. The earlier documentation said it had "no runtime
effect in this beta", which reads as "not yet"; that was misleading, and the
correction is the point of this entry. If you believed a policy pack was in
force, it was not.

**Your config still loads.** `policies` stays accepted for all of 0.9 and was
deliberately NOT retyped into the new rule surface, because doing so would have
made every profile-initialized config fail to load on upgrade.

What changes:

- `viberevert init` no longer writes the key, for any profile.
- `doctor`, `start`, `run`, `shell`, `shell --pty` and `check` print a warning on
  **stderr** carrying the code `CONFIG_DEPRECATED_POLICIES` while the key is
  present and non-empty. Exit codes and stdout are unchanged, so no script and no
  machine-readable output is affected.

**What to do:** delete the `policies:` block. If you want the rules it implied,
declare them under `project_policy`; the eight worked examples in
`packages/core/test/fixtures/policies/` cover the common shapes, including
secrets, migrations, dependency additions and Next.js route groups.

**When it will be removed:** not during 0.9. Removal needs an explicitly breaking
release or an automatic config migration that rewrites the file, because configs
already on disk keep the key indefinitely.

### Patterns: parentheses and braces now need a character class

If you write glob patterns anywhere in `project_policy`, two forms are refused
that you might expect to work:

```yaml
# refused
paths: [ "app/(marketing)/**" ]
# write this instead
paths: [ "app/[(]marketing[)]/**" ]
```

A bare `(` opens a group rather than matching a literal parenthesis, so
`app/(marketing)/**` matches **nothing**, and the version without a glob,
`app/(marketing)/page.tsx`, matches **both** itself and `app/marketing/page.tsx`.
The second is the dangerous one: it would treat a path you never declared as
within scope. Both were measured, which is why the bare form is refused rather
than accepted and quietly misread.

Brace expansion (`{a,b}`) and extended globs (`@(a|b)` and friends) are refused
too. Enumerate the patterns instead.

This affects only the new `project_policy` key. `rollback.exclude`,
`commands.guard` and every other existing pattern surface are untouched.

### Declared limits

A policy may declare at most 200 rules, 50 protected-path groups, 100 patterns in
any one list and 2000 patterns in total; one pattern may be at most 256
characters, 32 path segments and 4 occurrences of `**`. Exceeding any of these is
a config validation error naming the limit.

### `verify.commands` documentation changed shape (no behavior change)

`docs/config.md` previously documented `verify.commands` as one row. It now
documents `verify.commands[].command` and `verify.commands[].args` separately.
**The schema did not change and no config needs editing**; the documentation
invariant simply now descends into object arrays, which it did not before.

---

## 0.9.0: a session can be given a scope, and the proposal vocabulary is withdrawn

0.9.0 adds `session_scope` to `.viberevert.yml`. It declares what a session is
authorized to change, and `viberevert start` binds it into the session record.

**Nothing to do.** The key is optional, every existing config keeps loading
unchanged, and a project that declares no scope behaves exactly as before. No
persisted artifact and no version constant moved.

**Nothing evaluates it yet.** A scope you declare today is validated, bound and
frozen into the session record; it does not change any command's outcome. The
evaluator arrives in a later 0.9.0 increment.

The key reference is in [docs/config.md](docs/config.md#session-scope) and the
normative rules in [docs/scope-contract.md](docs/scope-contract.md).

### What gets recorded, and what the record claims

A session that declares a scope, a policy, or both now carries an
`authority_snapshot` inside its `session.json`:

| `session_scope` | `project_policy` | Recorded |
|---|---|---|
| absent | absent | no `authority_snapshot` field at all |
| present | absent | the scope and its digest |
| absent | present | the policy and its digest |
| present | present | all four |

A snapshot carrying neither is impossible, so **"no authority" is the absence of
the field**, never an empty object, and that absence is permanently supported
rather than transitional.

An **empty `paths.allowed`** is not the same as omitting the scope: it declares
that no positive envelope was given, so a path matching nothing is
`unclassified` rather than `outside_scope`.

The acceptance records `config_declared`, which claims only that the contract
arrived **through your project's own configuration rather than as an agent
proposal**. It is **not proof a human authored it**: an agent with write access
can edit `.viberevert.yml` before `start`. `authorized_at` is the time the
configuration was **bound for the session**, taken from the start operation's
single clock read, so it equals the session's `started_at` exactly.

### The record resists configuration drift

Once a session starts, editing or deleting `session_scope` changes nothing about
that session. The authority is read from the session record, never reread from
live configuration, and it survives `viberevert end` unchanged. An agent that
widens its own envelope mid-session does not widen the envelope its session is
judged against.

What 0.9 does **not** claim: protection against coherent rewriting of the
session record itself. `session.json` has no self-digest, so a process with
write access to the session directory can edit the authority and have it
re-validate. 1.0 owns that.

### Agent-proposed scope was removed, and will not return in 0.9

An earlier 0.9 schema carried `ScopeProposal` plus two acceptance kinds,
`user_accepted_proposal` and `policy_accepted_proposal`. **All three are
deleted.** If you read the 0.9 schemas before 2026-12-01 and built against them,
this is the only breaking change in this entry, and it affects **schema readers
only**: no release ever wrote any of it, so there is nothing on disk to migrate.

The reason, stated plainly because it looks like a feature: every project-policy
predicate describes a **change**, so no rule can be evaluated against a proposed
**contract**. The schema could only check that a cited rule existed and
permitted, never that it applied. Six of the eight documented example policies
end in a permissive catch-all, so each would have authorized any agent-authored
scope.

Both arms are now **refused by the schema** rather than left unproduced, because
`core.startSession` is a public API that accepts an authority snapshot: a state
the schema admits is a state a caller can reach.

Restoring the route needs either a genuine pre-start human-decision channel, or
a proposal-policy vocabulary with specified contract-comparison semantics. Either
one adds new schema arms **with a version bump**.

### Two programmatic notes

`core.startSession({ authoritySnapshot })` is a **trusted-host injection route**:
it persists what it is handed. Configuration is the only CLI route, not the only
package-level route, so a programmatic caller must never pass an agent-controlled
snapshot.

`ScopeProposalSourceSchema` was renamed to `ExpansionRequestSourceSchema` and
moved to the expansion module, which is its only consumer. Exports removed from
`@viberevert/session-format`: `ScopeProposalSchema`, `ScopeProposalSourceSchema`,
`SCOPE_PROPOSAL_KEYS`, `SCOPE_PROPOSAL_DOMAIN`, `SCOPE_PROPOSAL_COVERAGE`,
`scopeProposalDigest`, `scopeProposalParts` and `rulePermitsAcceptance`.

---

## 0.9.0: the dependency authority axis is removed

If you read the 0.9 schemas before 2026-12-02, three declarable fields are gone:

- `session_scope.dependencies.additions`
- `session_scope.dependencies.addition_allowlist`
- `project_policy.rules[].when.adds_dependency`

with the `dependency.addition_allowed` and `dependency.addition_denied` reason
codes and the `DependencyConstraintsSchema` export.

**Nothing to do, and nothing to migrate.** No release ever wrote any of it: live
`latest` and `beta` are both `0.8.0-beta.2`, which has no authority snapshot at
all. `SESSION_STATE_SCHEMA_VERSION` stays at the unreleased `1.1`.

**Developer-only break, recorded like the earlier 1.1 shape changes.** An
unreleased `1.1` session snapshot built from `main` that carries a `dependencies`
block or an `adds_dependency` predicate **no longer parses**. Delete the session
directory or rebuild it; there is no public migration because there is no public
artifact.

### Why they were removed rather than left unevaluated

The evidence they needed does not exist in machine-readable form. A package name
survives only inside a finding's evidence `detail` string, as display prose, and
**that list is capped**, with the remainder summarized as `+N more added`. An
allowlist needs the **complete** set of added packages, so parsing the prose
could not have made it sound either.

Keeping them would have repeated a defect `0.8.0-beta.2` shipped: fields that
are declarable, documented, and unable to fire. They were deleted rather than
marked permanently not-evaluable, the same ruling applied to the scope-proposal
acceptance arms.

### What still works, and what a policy can do instead

**The dependency detector is unchanged** and still reports dependency changes.
Its findings reach policy through the generic risk predicates, which says less
but says it truthfully.

A policy can also match the manifest by **path**, which is an ordinary path
predicate and needs no new evidence:

```yaml
project_policy:
  rules:
    - id: review-manifest-changes
      when:
        paths:
          - package.json
          - packages/*/package.json
      decision: WARN
```

A worked version is committed at
`packages/core/test/fixtures/policies/03-dependency-manifests.yml`.

**Restoring the axis** requires complete structured evidence, either a new
finding field or a contribution facet, carrying the applicable artifact version
bumps. Until that exists the axis stays out.

### Digest vectors all moved, and the control is structural

`scopeContractParts` emitted both `dependencies.*` parts **unconditionally**, as
`null` when absent, and `projectPolicyParts` emitted one `adds_dependency` part
per rule. So the scope-contract, effective-scope, project-policy,
initial-authority and expansion-event digests **all changed**, with no unchanged
control digest to compare against. The substitute control is asserted in
`authority-digest.test.ts`: `scopeContractParts` went from 9 parts to 7,
`projectPolicyParts` from 30 to 28 over two rules, and no remaining part names a
dependency. This affects no persisted artifact, because none exists.

---

## 0.9.0: a scope expansion is decided through the CLI, and is three records

If you read the 0.9 expansion vocabulary before 2026-12-08, four things changed.
The artifact family is **unreleased**, so nothing on disk is affected:
`AUTHORITY_EXPANSION_SCHEMA_VERSION` stays at `1.0`, live `latest` and `beta`
are both `0.8.0-beta.2`, and no release has ever written one of these records.

| Was | Now |
|---|---|
| Four records: request, decision, approval, application | **Three**: request, decision, application |
| A decision source of `policy_rule` or `user` | **`cli` only**, naming the channel that captured it |
| `REQUIRE_APPROVAL` and `WARN` as expansion decisions | Forbidden: neither has a producer |
| `ALLOW_ONCE` specified only as leaving the scope unchanged | Carries the contribution and the exact change groups it waives |

Removed with them: the `expansion.policy_allowed`, `expansion.policy_denied` and
`expansion.approval_required` reason codes, `reasonCodesForApproval`, the
`approval_digest` field, and six of the nineteen chain refusal reasons. The two
surviving codes are renamed `expansion.cli_allowed` and
`expansion.cli_denied`: they name the channel rather than a person, and they say
allowed and denied rather than approved and refused, because approval
terminology belonged to the record being removed.

**Developer-only break.** An unreleased `1.0` expansion record built from `main`
that carries an approval, a `policy_rule` source, or an `ALLOW_ONCE` without its
binding no longer parses. There is no public migration because there is no
public artifact.

### Why a policy cannot decide an expansion

Every predicate in the policy vocabulary describes a **change**; a request
proposes a **contract**. Deciding whether a proposed pattern falls inside a
rule's pattern needs glob containment, which is decidable in principle for this
grammar and deliberately not implemented, so checking that a cited rule exists
and permits is necessary and not sufficient. The full reasoning, including the
three things that would restore it, is in
[ADR 0011](docs/adr/0011-no-policy-decided-expansion.md).

**`REQUIRE_APPROVAL` still works for ordinary change evaluation.** Only the
automatic approval of a scope expansion is deferred.

### What you can still do

Request an expansion, leave it pending, approve or deny an exact request, apply
it once against named change groups, expand the session scope, and read a
deterministic audit chain. A pending request **fails closed**: an application
must reference a decision, so a request nobody answered cannot move anything.

### The scope acceptance is `config_declared`, renamed from `user_declared`

The session record's `authority_snapshot.scope.acceptance.kind` is
`config_declared`. The old name claimed something the record cannot establish,
that a human authored the contract, and its own documentation always said so.
Persisted machine vocabulary should not need a caveat to undo its ordinary
meaning, and the authority-bearing `1.1` session shape has not shipped, so this
was the last cheap point to correct it.

**Developer-only.** An unreleased `1.1` session built from `main` whose
acceptance reads `user_declared` no longer parses. Delete the session directory
or start a new session. The initial-authority digest moves with it, because
`acceptance.kind` is covered: the construction is unchanged at five parts, which
the test pins separately from the bytes so a renamed VALUE cannot be mistaken
for a changed construction.

### Programmatic API change, for consumers of `@viberevert/session-format`

`foldEffectiveScope(initial, events)` is new: the effective scope, derived from
the application-frozen initial contract plus the accepted
`EXPAND_SESSION_SCOPE` applications. It is the only way to answer what a session
may change now, because the effective scope is **never stored**. It enforces
three rules on every read rather than only at write time: a request's recorded
base must be the scope that was in force when it applied, and each application's
recorded result must be what it actually produced.

---

## 0.9.0: a report records what the session's authority said

The report wrapper gained one optional field, `integrity_events`: what the
authority a session was started with had to say about the changes it made. It
is present only on a session-bound report whose session declared a scope or a
policy.

```json
"integrity_events": [
  { "report_id": "sess_...", "source_contribution_sha256": "...",
    "initial_authority_digest": "...", "evaluated_at": "2026-01-01T00:00:00Z",
    "capability_timing": "post_write",
    "enforcement_effect": "detected_after_write",
    "reason_codes": ["policy.rule_matched", "scope.path_outside_declared_scope"],
    "subject": { "kind": "change_groups", "groups": [ ... ] },
    "outcome": { "kind": "decided", "decision": "REQUIRE_APPROVAL",
                 "rule": { "rule_id": "project.outside", ... } },
    "findings": [ ... ] }
]
```

**Nothing to do, and no behavior changed.** No exit code moves, no human output
changes, and nothing is refused that was not refused before. 0.9 owns the
policy semantics and 0.10 owns enforcement integration, so a recorded `DENY`
carries `enforcement_effect: detected_after_write` and the command proceeds
exactly as it did.

**Developer-only break, recorded like the earlier 1.1 shape changes.**
`REPORT_FILE_SCHEMA_VERSION` stays at the unreleased `1.1`: live `latest` and
`beta` are both `0.8.0-beta.2`, which writes `1.0` and has no authority at all.
An unreleased `1.1` report built from `main` is unaffected, because the field is
optional and absent means what it has always meant.

### Three states, and a failure is none of them

| Value | Meaning |
|---|---|
| a non-empty array | the authority was evaluated and had subjects |
| `[]` | the authority was evaluated and there were no subjects |
| absent | no authority was bound, or no evaluation ran |

If the evaluation or the recording refuses, **no report is written** and
`viberevert check` exits 1 with the typed reason. Encoding a failure as `[]` or
as absence would overwrite a meaning a reader depends on. Exit 1 rather than 2,
because 2 is the risk gate's and this is not a policy outcome.

### Why the findings are repeated on the event

The report persists the **clustered** findings; the evaluation reads the **raw**
ones. A finding absorbed into a cluster summary therefore has no counterpart in
`report.results`, so an event that cited only the report could not say which
findings produced it, and a context-only finding would be silently absent
rather than explicitly excluded. Each event carries each finding once, with its
paths, its eligibility and the groups it reached.

---

## 0.9.0: one finding per rule and path, and three messages changed

A report now carries **at most one finding per rule id and affected-path set**.
Several occurrences of one rule in one file are one finding whose evidence lists
each occurrence, capped at ten entries plus a `+N more occurrences summarized`
line.

**This fixes a crash, and the crash was live.** Finding identity is
`(report_id, rule_id, affected_paths)`, and the report format has refined those
ids unique since `0.8.0-beta.0`. Three detectors could emit several findings
sharing one identity, so the report failed its own validation and
`viberevert check` exited with a stack trace:

| Input | Was |
|---|---|
| two different secrets in one file | 2 x `secrets.regex` |
| `postinstall` and `prepare` in one manifest | 2 x `dependencies.install-script` |
| two `drop_table` lines in one migration | 2 x `migration.danger-term.*` |

**Nothing to do, and no finding id moves.** A file with one occurrence is
unchanged, and no report containing the duplicate shape was ever written, so no
`--finding` value you have recorded can be affected: the reports that would have
carried those ids never validated.

**Three messages are less specific, and the detail moved rather than going
away.** The occurrence-specific part of a message had to go, because one
identity cannot carry two texts:

| Rule | Was | Now |
|---|---|---|
| `secrets.regex` | `Possible <pattern> at <file>:<line>` | `Possible secret in <file>` |
| `dependencies.install-script` | `Install/lifecycle script '<key>' added to <file>:<line>` | `Install or lifecycle script added to <file>` |
| `migration.danger-term.*` | `<description> detected at <file>:<line>` | `<description> detected in <file>` |

The pattern label, the script key, the line and the column are all in the
finding's evidence, which every renderer prints directly beneath the message.
Rule ids, categories, levels and confidences are unchanged, and so is the report
schema version.

---

## 0.9.0: a clustered report's provenance names a derived summary

If you read the 0.9 report wrapper before 2026-12-02, a `rule_provenance` entry
has a `kind` now, and one of the two arms is new:

```json
"rule_provenance": [
  { "kind": "detector_rule",
    "rule_id": "secrets.regex",
    "detector_id": "secrets.regex",
    "rule_version": 1 },
  { "kind": "derived_summary",
    "rule_id": "cluster.low-tail",
    "derivation_version": 1,
    "member_count": 11,
    "sources": [
      { "rule_id": "dependencies.new-dependencies",
        "detector_id": "dependencies",
        "rule_version": 1,
        "finding_count": 11 }
    ] }
]
```

**Nothing to do, and nothing to migrate.** No release ever wrote the flat shape:
live `latest` and `beta` are both `0.8.0-beta.2`, which writes a `1.0` report
with no provenance at all. `REPORT_FILE_SCHEMA_VERSION` stays at the unreleased
`1.1`.

**Developer-only break, recorded like the earlier 1.1 shape changes.** An
unreleased `1.1` report built from `main` whose entries have no `kind` **no
longer parses**. Re-run `viberevert check` to regenerate it; there is no public
migration because there is no public artifact.

### Why the flat shape could not stay

A report over the noise budget cites rule ids that belong to no detector. The
budget summarizes findings into `cluster.low-tail`, `cluster.<category>-tail`
and `cluster.tail`, and the low cap is a schema REFINE, so above 20 low findings
a summary is **mandatory**. Resolving its detector threw, which meant the report
could not be written at all. Two alternatives were rejected: registering a fake
`cluster` detector, which would put a non-detector in the detector registry, and
emitting one row per source, which the one-row-per-rule-id coverage rule forbids.

So a summary gets one row that names its sources as nested rows, each attributed
to a real detector and rule version, with `finding_count` values that must sum
exactly to `member_count`. That sum is the completeness evidence: the row proves
it covered every member without persisting every summarized finding.

### Fewer individual low findings stay visible, by design

The old pipeline reclaimed a slot by letting the low cap absorb a category
summary. That was a defect, because the absorbed summary's members were then
counted twice, and it is fixed by RESERVING a slot for each summary that will
exist. A report sitting exactly at the caps therefore keeps one or two fewer
individual low findings than before, and the summary accounts for them.

**What a summary does not preserve**, stated plainly: the detailed presentation
of an absorbed finding, its own title, message and evidence. What it does
preserve is the complete path set, the counts, and the rule provenance above.

### Programmatic API change, for consumers of `@viberevert/checks`

`runChecks` no longer returns a single `results` array. It returns two
type-distinct streams plus the bindings between them:

| Was | Now |
|---|---|
| `result.results` | `result.report_results.findings`, the clustered stream for persisted and human output |
| (none) | `result.raw_results.findings`, the pre-clustering stream, which is the only stream authoritative evaluation reads |
| (none) | `result.derivations`, one record per summary, bound to its sources |

The streams are separate TYPES rather than two arrays of the same type, so
handing the clustered stream to something that must read raw findings is a
compile error rather than a policy outcome that depends on whether a report
crossed a noise threshold. `clusterFindings` returns the same shape.

---

## 0.9.0: a scope can actually be expanded, and the expansion governs the next check

0.9.0's earlier revisions defined the expansion records and shipped no producer.
Three commands now write them, and a later `viberevert check` reads them.

```powershell
viberevert scope show --session sess_...
```

```powershell
viberevert scope request --session sess_... --allow 'docs/**'
```

```powershell
viberevert scope decide --session sess_... --request <digest> --allow
```

See [docs/commands.md](docs/commands.md#scope-expansion) for the full surface
and [docs/scope-contract.md](docs/scope-contract.md#expanding-scope-mid-session)
for what a request may propose.

**Nothing to do on an existing repository.** Expansion is opt-in per session and
only reachable on a session that declared a scope; a session with no declared
scope refuses, and the zero-configuration path is untouched.

### What changed in the persisted shapes

All of it sits inside versions that were already unreleased, so no constant
moves and no older reader is affected.

| Artifact | Change |
|---|---|
| Authority expansion event | A decision carries the **complete** intended application, binding included, not just its mode. The request source lost its free-text `id`, keeping only the `cli` channel. An `ALLOW_ONCE` binding gained `source_report_sha256` |
| Report wrapper | Gained `authority_evaluation_binding`, and an integrity event gained `governing_scope_digest`. A group gained `waived_by_sequence` |

**Three authority digest vectors moved**, because their covered parts changed:
the request (12 parts to 11), the decision (11 to 16) and the application (13 to
14). An authority digest is an identity rather than a cache, so these are pinned
by fixed vectors and the part counts are asserted separately, which is what
makes a move attributable rather than merely visible.

**`AUTHORITY_EXPANSION_SCHEMA_VERSION` stays at the unreleased `1.0`** and
`REPORT_FILE_SCHEMA_VERSION` at the unreleased `1.1`. Live `latest` and `beta`
are both `0.8.0-beta.2`, which writes neither.

### A report can now be stale, and says so

A report records the applied expansions and waivers that governed it, as
`{ sequence, event_digest }` pairs rather than sequence numbers: a sequence
identifies a position, and a position cannot tell a reader that the record in it
was replaced. A request or a denial never makes a report stale, because neither
changes what an evaluation is judged against. An applied expansion or waiver
does, and `viberevert scope show` reports it.

The binding is present **iff** `integrity_events` is, which is what keeps the
zero-subject report complete: `integrity_events: []` means the authority was
evaluated and had no subjects, and without a wrapper-level binding that report
could not say what it was evaluated against.

### One behavior change to `viberevert check`

A session-bound `check` that carries an authority binding now takes the
session-lifecycle lock for its **report-commit phase**: it re-reads the chain
head and writes `report.json` while holding it, so the report is published
atomically relative to authority mutation. The evaluation itself still runs
outside the lock.

The consequence, stated plainly: such a `check` can now exit non-zero with the
existing concurrent-operation refusal while a `start`, an `end` or a
`scope decide` holds the lock. Ad-hoc runs and sessions with no bound authority
take no lock at all.

An incoherent expansion chain also refuses: **no new report is written and no
existing report is changed**. Historical evidence is never deleted to signal a
present fault.

### A stale request is refused rather than published

Two requests built against the same effective scope cannot both apply: the
second went stale the moment the first moved the envelope. `scope decide`
refuses it with a sentence, and the store refuses it structurally by folding the
candidate chain before publishing anything, so a record that would make the
chain unreadable never reaches the filesystem.

### The preserved report object

A waiver names the report that identified its groups, and that report's exact
verified bytes are stored in `.viberevert/objects/` before the application is
published. `allow_once.source_report_sha256` is a **live object reference**:
anything that later collects or exports objects must treat it as a root. There
is no collector today.

---

## 0.9.0: the expansion store derives its authority instead of accepting one

**Public signature change in `@viberevert/core`, and 0.9 is unreleased**, so
there is nothing to migrate and no shipped version is affected.

```
readExpansionChain(repoRoot, sessionId)                      // was (…, authority)
appendExpansionEvent(token, { repoRoot, sessionId, event })  // was { …, authority }
```

Both entry points now load the session and derive the binding from its stored
`authority_snapshot`. The parameter was removed rather than validated: keeping
it and asserting agreement would have left the weaker signature in the public
API and raised the question of what to do when the two disagree.

**What it fixes.** With a caller-supplied snapshot, the read-time
`FOREIGN_AUTHORITY` refusal compared each record against whatever the caller
passed, so a record belonging to no session could validate cleanly, and an
append stamped the caller's digest onto the record. Every internal caller passed
the correct value, which is why nothing was broken and why no test caught it:
every fixture was self-consistent.

**Two new typed refusals**, returned by reads as well as appends: no bound
authority, and no declared scope. A caller that knows a session has no envelope
does not read its chain; one that reads anyway now gets a refusal instead of an
empty answer it could mistake for a validated one.

---

## Format-version reference

Each persisted artifact carries its own independent schema version, so one
format can evolve without forcing a migration of the others. The current
versions are listed in
[docs/session-format.md](docs/session-format.md#schema-versions).
