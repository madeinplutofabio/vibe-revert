# Session scope contract

What a session was authorized to change, how that authorization came about, and
how a path is classified against it.

> **Provisional for the 0.9 beta series.** These field names and shapes are
> implemented before VibeRevert's bounded user-discovery finding exists, and
> that finding may revise them. Treat this document as reviewable rather than
> stable until 0.9.0 leaves beta. A revision bumps every affected persisted
> artifact family, each with its own any-version reader and its own
> [migration note](../MIGRATIONS.md), and may move more than one version
> constant at once.

> **Produced since 0.9.0.** `viberevert start` resolves the declared scope and
> project policy and records them in `session.json` as `authority_snapshot`,
> verified by read-back before the session is published. `viberevert check`
> evaluates each change group against that snapshot, and `viberevert scope`
> expands it through the authority chain described below.
>
> A session in a project that declares neither a scope nor a project policy
> still records no authority. That is the zero-configuration path, so an absent
> `authority_snapshot` is a statement about the project rather than about the
> implementation.

## What a scope contract is, and what it is not

It is the **authoritative envelope**: the set of changes a session was permitted
to make, as paths and budgets.

It is **not** a set of decisions. There is no "requires approval" anywhere in
it. A contract states what the limits are; [project
policy](project-policy-contract.md) decides what happens when one is crossed.
Keeping those apart is what lets the same contract be evaluated under a strict
policy in one project and a permissive one in another.

It is **not** derived from the task description. Drift is computed against the
contract, never from interpreting what the agent was asked to do. The task text
is carried alongside so the three-way contrast is available (you asked for X,
you authorized Y, the session also did Z), and it is never an authoritative
input.

## Fields

```json
{
  "paths": {
    "allowed": ["src/**"],
    "denied": ["src/secrets/**"],
    "protected": [".github/workflows/**"]
  },
  "limits": {
    "max_files": 20,
    "max_change_groups": 5,
    "max_deletions": 0,
    "deletion_denied": ["migrations/**"]
  },
}
```

| Field | Required | Meaning |
|---|---|---|
| `paths.allowed` | yes, may be empty | The positive envelope. Empty means none was declared; see below |
| `paths.denied` | yes, may be empty | Explicitly out of scope. Beats `allowed` |
| `paths.protected` | yes, may be empty | Protected. Beats both |
| `limits.max_files` | no | Maximum changed entries. Must be at least 1 |
| `limits.max_change_groups` | no | Maximum distinct change groups |
| `limits.max_deletions` | no | Maximum deletions. **May be 0**, meaning delete nothing |
| `limits.deletion_denied` | no | Paths that may be modified but never deleted |

`limits` is optional, and when present must declare at least
one constraint: an empty object is refused rather than treated as no constraint.

### Why the budget units are these three

`max_files`, `max_change_groups` and `max_deletions` are computed directly from
the session contribution: entry count, distinct change-group count, and entries
whose operation is a deletion. Nothing new is captured to evaluate them.

There is deliberately **no line-count budget**, although the contribution does
record diff hunks. A line budget invites two consumers to disagree about what
counts as a line, and no 0.9.0 capability needs one.

### Why `max_deletions: 0` is legal but `max_files: 0` is not

`max_deletions: 0` is a real constraint: delete nothing. `max_files: 0` would
mean change nothing, which is not a budget, so it is refused as a producer bug.

## An empty contract cannot exist

A contract with no patterns and no limits is
**refused**. "No scope" is expressed by the **absence** of a scope, never by a
contract that declares nothing.

That is one state with one spelling, and it is what keeps the
zero-configuration path coherent: a session with no declared scope has no
authoritative scope to be judged against, rather than an empty one that
everything violates.

## Classification

A path resolves to exactly one of four classes.

| Class | When |
|---|---|
| `protected` | Matches any `protected` pattern. Wins over everything |
| `outside_scope` | Matches any `denied` pattern, or matches no `allowed` pattern while `allowed` is non-empty |
| `within_scope` | Matches an `allowed` pattern, and neither `denied` nor `protected` |
| `unclassified` | Matches nothing, and `allowed` is **empty** |

**Precedence is explicit: protected beats denied beats allowed.** A path
matching both an allowed pattern and a protected declaration is protected, and
the rule that decided is reportable.

### What `allowed: []` means, and why `unclassified` exists

An empty `allowed` list declares **no positive envelope**. It is the shape for
"I am not going to enumerate everything you may touch; here is what you must not
touch." A path matching nothing is then `unclassified`: not declared in scope,
and not declared out of it.

Without that reading, `unclassified` would be a class nothing could produce.
With it, the two modes are distinguishable:

| `allowed` | A path matching nothing is |
|---|---|
| non-empty | `outside_scope`. An envelope was declared and this is outside it |
| empty | `unclassified`. No envelope was declared |

**A denied path and an unclassified path are not the same thing**, and policy
maps each to an outcome separately rather than collapsing them.

### Classification is per change group, never per path alone

The change group is the atomic unit selective recovery can act on, so it is the
unit of judgement. **A group containing any out-of-scope path is out of scope as
a whole**, which matches the group-atomic exclusion rule rollback already
enforces. A rename is evaluated through its full alias set, so a file moved out
of an allowed area cannot escape classification by its new name alone.

The group takes the **most severe** class among its paths, in this order:

| Most severe | | | Least severe |
|---|---|---|---|
| `protected` | `outside_scope` | `unclassified` | `within_scope` |

`unclassified` ranks above `within_scope` because a path that was never
declared must not let the group read as fully declared. Every path keeps its own
class and its own reason codes, so the group's class is a summary and never a
replacement for the per-path evidence.

**A deletion the contract forbids is a violation even inside the envelope.** A
path matching `limits.deletion_denied` that is actually deleted produces
`scope.deletion_denied_path` while remaining `within_scope`, because the path
was allowed and the operation was not.

## Patterns

### Canonical form

A pattern is a **relative POSIX glob**. Forward slashes only, no leading `/`, no
`.` or `..` segments, no empty segments, no NUL.

Four things are refused rather than silently repaired, because each would change
what your own declaration means:

| Refused | Write instead | Why |
|---|---|---|
| `src/` | `src/**` | A trailing slash matches nothing under the matcher below. Rewriting it for you would change your declaration behind your back |
| `!src/**` | a tighter positive pattern | A leading `!` is **literal**, not a negation (see below). Accepting it as a literal path is the one outcome nobody wants |
| `C:/src/**`, `/src/**` | `src/**` | Scope is repository-relative |
| `src\x` | `src/x` | Backslashes are not the canonical separator |

### The glob language, normative

Supported: literal path segments, `*`, `**`, `?`, and `[...]` character classes
that are **closed**. An unterminated `[` is refused, because the matcher would
treat it as a literal `[`, which is never what was meant.

**Parentheses and braces must be written inside a character class**, as `[(]`,
`[)]`, `[{]` and `[}]`.

| Refused | Write instead | Why |
|---|---|---|
| `app/(marketing)/**` | `app/[(]marketing[)]/**` | A bare `(` opens a group, so this matches **nothing** |
| `app/(marketing)/page.tsx` | `app/[(]marketing[)]/page.tsx` | The bare exact form matches itself **and** `app/marketing/page.tsx` |
| `src/{a,b}/**` | `src/a/**` and `src/b/**` | Brace expansion turns one declared pattern into many compiled ones |
| `src/@(a|b)/**` | two patterns | An extended glob. Refusing `(` refuses all of `?(`, `*(`, `+(`, `@(`, `!(` |
| `src/[abc` | `src/[abc]` | An unterminated class becomes a literal `[` |

Both parenthesis rows were measured, not assumed, and the second is the serious
one: in a scope contract, matching `app/marketing/page.tsx` from a declaration
that named `app/(marketing)/page.tsx` treats a path you never declared as within
scope. Over-matching is worse than not matching, which is why a bare `(` is
refused even though that one spelling appears to work.

A bare `|` is **literal** and needs no escape: `a|b` matches `a|b`, not `a`. A
lone `)` is literal too, and is refused anyway so the rule stays symmetric and
nobody comes to depend on the asymmetry.

A wildcard route group is written `app/[(]*[)]/**`.

### Matcher semantics, normative

Matching uses these options, and **nothing else may be assumed**:

```
dot:          true    patterns like `.env*` match dotfiles
nocase:       false    case-sensitive
posixSlashes: true     defense in depth; separators are normalized explicitly
nonegate:     true     a leading `!` is LITERAL, not a re-include
```

`nonegate: true` is the one that surprises people, and it is deliberate: for a
scope declaration, an implicit re-include is more dangerous than helpful. If you
need conditional inclusion, write tighter positive patterns.

Separator normalization does not rely on `posixSlashes`, which behaves
differently per platform. It is done explicitly before matching, so a session on
Windows and the same session on Linux classify identically.

### An exact path declaration does not cover a subtree

A pattern naming one path matches that path. It does not acquire recursive
meaning if the thing at that path later becomes a directory.

This matters because an agent can replace a tracked file with a directory. Say
the contract declares:

```yaml
protected:
  - "src/a.ts"
```

and a session replaces `src/a.ts` with a directory holding `src/a.ts/inner.ts`.
The contribution records two change groups, and they classify independently:

| change group | operation | classification |
| --- | --- | --- |
| `src/a.ts` | `type_changed` | `protected` |
| `src/a.ts/inner.ts` | `added` | by the patterns that match it |

The transition itself IS detected. `src/a.ts` stops being a regular file, which
is a change to the protected path, so the group is `protected` and a violation
is reported. What is not implied is that the new descendants inherit that
classification: `src/a.ts/inner.ts` is a different path, and only the patterns
matching it decide.

Declare both forms when you mean the path and anything that could appear under
it:

```yaml
protected:
  - "src/a.ts"
  - "src/a.ts/**"
```

The first protects the named path. The second covers descendants if that path
becomes a directory. The same applies to `paths.denied`.

The alternative, giving an exact declaration recursive semantics silently, was
rejected: a pattern that quietly means more than it says is worse than one that
means exactly what it says, and the two-line form is explicit about intent.

### Cross-platform behavior

Paths are compared in their canonical repository-relative form, so the same
session yields the same classification on Windows and on Unix.

**Unicode is not normalized.** Two visually identical paths in NFC and NFD are
different strings and hash differently. macOS hands out NFD, so this is worth
knowing. The reason it is not normalized is that a normalized digest would not
match the bytes git recorded. See
[ADR 0009](adr/0009-authority-digest-construction.md).

## How a contract becomes authoritative

**An agent cannot authorize a scope.** In 0.9 that is not enforced by a rule or
by a code path: **an agent-proposed scope is not representable at all.**

Two records:

| Record | Authority | Written by |
|---|---|---|
| `ScopeAcceptance` | The conversion event: that the scope was declared through configuration, and when it was bound | VibeRevert |
| Authoritative scope | **Authoritative.** A contract plus its acceptance | VibeRevert |

### The routes 0.9 delivers

| Route | Surface | Acceptance recorded |
|---|---|---|
| Zero configuration | nothing declared | none; the session records no scope |
| User provided | `session_scope` in `.viberevert.yml` | `config_declared` |

**Integration-proposed scope is not in 0.9.** An earlier design had a project
policy rule accept an agent's proposal. That was removed because it was unsound,
and the reason is worth stating plainly, because it is the kind of mistake that
looks like a feature:

> Every project-policy predicate describes a **change**: paths, scope
> classification, change types, risk, protected groups,
> match-all. A proposed **contract** is not a change, so no rule can be
> evaluated against one. The schema could only ever check that the cited rule
> existed in the bound policy and that its decision permitted, never that the
> rule applied. Six of the eight documented example policies end in a
> permissive catch-all, so each of them would have authorized **any**
> agent-authored scope.

Both proposal acceptance kinds are therefore **refused by the schema** rather
than left unproduced. That distinction matters: `core.startSession` is a public
API that accepts an authority snapshot, so a state the schema admits is a state
a caller can reach, regardless of what VibeRevert's own code does.

Restoring the route needs **either** a genuine pre-start human-decision channel,
**or** a proposal-policy vocabulary with specified contract-comparison
semantics. Sound containment between two pattern sets is not currently specified
or implemented: for the supported grammar the patterns describe regular
languages, so containment is decidable in principle, but it requires formal
language semantics and an automata-style inclusion algorithm. String comparison
or sample matching would be unsound. Either route adds new schema arms and a
version bump.

### What `config_declared` claims, and what it does not

It records that the contract arrived **through the project's own configuration
rather than as an agent proposal**. It is **not proof a human authored it**: an
agent with write access can edit `.viberevert.yml` before `start`. The same
limit as the capture channel on session intent, for the same reason, and 1.0's
trust anchor owns the difference.

> **Renamed from `user_declared`** in 0.9 development. The caveat above was
> always documented, which is exactly why the name had to go: persisted machine
> vocabulary should not need a paragraph to undo its ordinary meaning. The
> authority-bearing session shape has not shipped, so nothing on disk carries
> the old spelling.

`authorized_at` is **the time this configuration was bound for the session**,
not the time anything was authored. It comes from the starting operation's
single clock read, so it is exactly equal to the session's `started_at`, and
there is no configuration key for it, because a configuration-supplied
timestamp could backdate the binding.

### The programmatic trust boundary

`core.startSession({ authoritySnapshot })` is a **trusted-host injection route**
and remains one: it persists what it is handed and verifies only that what it
wrote is what it was given. Configuration is the only **CLI** route; it is not
the only possible package-level route. A programmatic caller must never pass an
agent-controlled snapshot. What the narrowing bounds is the damage: no acceptance
arm exists that would let an injected snapshot cite a policy rule as its
authorization.

## The dependency axis was REMOVED (M 0.9.0)

A scope contract once carried `dependencies.additions` and
`dependencies.addition_allowlist`, and project policy carried a matching
`adds_dependency` predicate. **All three are gone**, and the reason is worth
stating because the fields read as useful:

> The evidence they needed does not exist in machine-readable form. A package
> name survives only inside a finding's evidence `detail` string, as display
> prose, **and that list is capped**, with the remainder summarized as a count.
> An allowlist needs the COMPLETE set of added packages, so no amount of
> parsing could have made it sound.

Shipping them would have repeated a defect `0.8.0-beta.2` already shipped:
fields that are declarable, documented, and unable to fire. They were deleted
rather than marked permanently not-evaluable.

**The dependency DETECTOR is unaffected** and still reports dependency changes.
Its findings can still reach policy through the generic risk predicates, which
is a weaker but honest statement. What a policy can also do today is match the
manifest by PATH, which is an ordinary path predicate; see
`packages/core/test/fixtures/policies/03-dependency-manifests.yml`.

Restoring the axis requires complete structured evidence, either a new finding
field or a contribution facet, plus the artifact version bumps that implies.

## Expanding scope mid-session

Expansion is a **recorded operation evaluated through the normal policy
decision model**, not a grant. Requesting it is not authorization.

It is persisted as three separate chained records: a **request**, a
**decision**, and an **application**. They are separate so that a request
nobody has answered yet is representable, which is the state that matters most.

**A decision is captured through the CLI, and only the CLI.** The source is
recorded as `cli`, which names the channel rather than a person: nothing
authenticates whoever ran the command, so the record does not claim human
authorship. A **project policy cannot decide an expansion**, and that is a
soundness limit rather than an omission. Every predicate in the
[policy vocabulary](project-policy-contract.md) describes a **change**; a
request proposes a **contract**; and deciding whether a proposed pattern falls
inside a rule's pattern needs glob containment, which this product deliberately
does not implement. See [ADR 0011](adr/0011-no-policy-decided-expansion.md).

**A pending request fails closed.** An application must reference a decision,
so a request nobody answered cannot move anything. That is why no automatic
denial is needed, and it is why a blanket automatic approval was rejected: with
nothing constraining what a request may propose, it would have authorized
whatever contract the requester wrote.

A request carries the **complete proposed contract** plus the effective scope it
was computed against, not a list of paths. Two reasons: a path list cannot
express a budget relaxation, and the recorded base is what makes a
stale request detectable after another expansion has landed.

An application is either:

| Application | Effect |
|---|---|
| `ALLOW_ONCE` | Waives exactly the change groups it names, in the contribution it names. The effective scope is unchanged |
| `EXPAND_SESSION_SCOPE` | Moves the effective scope for the rest of the session |

**`ALLOW_ONCE` names what it permits**, as a contribution digest plus the exact
change groups. Saying only that it leaves the effective scope unchanged would
describe what it does not do and never say which changes were waived.

Those identities exist only in a contribution, which `viberevert end` writes, so
`ALLOW_ONCE` is a **post-session waiver**: the agent left the declared scope, the
evaluation named exactly which groups did it, and this waives those groups once
without widening the envelope for anything else. A request made mid-session has
no groups to name and can only be applied as `EXPAND_SESSION_SCOPE`.

**The effective scope is derived, never stored.** It is recomputed from the
application-frozen initial scope plus the accepted `EXPAND_SESSION_SCOPE`
applications. A stored effective scope would be a second freely rewritable
authority, which is the failure this design exists to prevent.

Three rules are enforced on **every read**, not only when a record is written,
so a record that slipped past a writer is still refused:

| Rule | Why |
|---|---|
| A request's recorded base must be the effective scope that was actually in force when it applied | Two requests built against the same base cannot both apply: the second one went stale the moment the first moved the envelope, and applying both would silently discard the first expansion |
| `EXPAND_SESSION_SCOPE` must record the digest of the verified proposed scope | The record states its own result, so a disagreement is detectable rather than assumed |
| `ALLOW_ONCE` must record the digest of the scope it did not move | Makes "the envelope is unchanged" a checked property rather than a comment |

**Timestamps are descriptive. Sequence numbers and record digests establish
order.** A chain whose clock moved backward between two records is still valid;
a clock correction must not become an authority failure.

### What a request may propose

Only a widening, and only one a syntactic comparison can prove:

| Change | Verdict |
|---|---|
| A pattern added to `paths.allowed` | Permitted |
| A numeric budget raised, or lifted entirely | Permitted |
| A pattern removed from `paths.allowed` | Refused |
| Any change to `paths.denied`, `paths.protected` or `limits.deletion_denied` | Refused |
| A numeric budget lowered | Refused |
| A numeric budget the base does not declare | Refused: declaring one is a tightening |
| A proposal identical to the base | Refused: an expansion must expand something |

**A newly added pattern is never claimed to be non-redundant.** Adding
`src/a/**` beside an existing `src/**` is accepted. Proving the addition is
meaningful needs glob containment, which this product deliberately does not
implement, and an added pattern cannot narrow anything, so accepting it is the
sound position rather than a concession.

**The three negative declarations cannot be relaxed by any expansion**, and the
consequence is a capability boundary rather than an oversight:

> A `scope.path_denied`, `scope.path_protected` or `scope.deletion_denied_path`
> violation can be neither expanded nor waived. Protected means protected.

A negative declaration is a statement about what must not happen. Changing one
is re-declaring the contract, which is configuration, and a session-scoped
record is not where that belongs. A second consequence follows from the same
rule: a budget violation identifies no guilty change group, so it can only be
relaxed by raising the budget, and only while the session is active. **A
post-session budget violation has no route at all.**

### What an `ALLOW_ONCE` waives, and what it does not

> `ALLOW_ONCE` waives the scope-violation recovery candidate for the named
> groups. It does not alter their classification and does not override an
> independently matched project-policy decision.

The waived group keeps its path reason codes, a reader can still see that the
authority faulted it, and a policy rule matching the retained classification
still produces its decision. The only thing that changes is whether
scope-driven recovery treats the group as a candidate, and the record that
cleared it is named on the group so a cleared candidate is never unexplained.

The proposal on an `ALLOW_ONCE` request carries force rather than decoration:
every named group must violate the effective scope **and** stop violating the
proposed scope. A waiver therefore cannot be broader than the widening that was
asked for, and a group the proposal does not cover cannot be waived through it.

### The approval evidence is preserved, because the report is not

A waiver names the report that identified its groups. A session's report lives
at one path that every later `viberevert check` overwrites, so an id alone could
not survive. Two things follow:

- the operator must name the report explicitly, and citing one that is no longer the file on disk is a **loud refusal** rather than a silent acceptance of a newer evaluation;
- the exact verified bytes are stored in the content-addressed object store before the application is published, and the waiver records that digest. `getObject` rehashes on every read, so the evidence stays verifiable permanently.

The digest is a **live object reference**: anything that later collects or
exports objects must treat it as a root.

### Retry after an interruption

A decision records the **complete** intended application, binding included, not
just its mode. Two things depend on that:

- the mode is fixed at decision time and never re-derived, so a decision taken while a session was active cannot be completed as a waiver after it ends;
- a crash between the decision and its application resumes from the decision record plus the preserved report object, without rereading the mutable report and without asking the operator for the groups again.

Resumption is re-verified, not trusted. The preserved object is fetched by
digest, which rehashes it, re-parsed, and every check that does not concern the
live `report.json` runs again. A resumed waiver whose evidence has gone missing
is refused rather than applied.

A decision with no application is a **valid partial state**: the fold ignores a
decision nothing references, so the effective scope simply has not moved.
Re-running the same decision completes it. A repeat of a fully completed
decision reports that it is already applied, and a repeat of a recorded DENY
reports the denial already recorded, both exiting 0; only the OPPOSITE verdict
is refused as already decided. A completed application with different binding
data is a conflict, not idempotent success.

Presence is not proof. A record existing at the path a publication targeted does
not establish that the publication succeeded or that the record is usable: it
may be malformed, belong to another operation, or fail chain validation, and
every one of those reads as a chain fault rather than as an applied decision.
Where publication is uncertain, the authority state is what settles it.

The one exception this creates is stated so it cannot become a general route:

> Application mode is fixed at decision time. A previously recorded
> active-session decision may complete after the session ends solely as retry
> recovery. A new post-end decision cannot choose `EXPAND_SESSION_SCOPE`.

### Storage, publication and the lock

Records live one per file under `.viberevert/sessions/<id>/expansions/`, named
`NNNN.json` with four digits so lexical order is sequence order. A filename that
does not match is ignored, which is what makes a leftover temporary name inert.

A candidate is validated BEFORE anything is written, and the validation is two
checks rather than one. Coherence covers sequences, predecessors, references and
the decision couplings. The FOLD covers the rest, and it is not optional: two
requests built against the same base are each individually coherent, so
publishing the second one's application would make the chain unfoldable on every
later read. A command refuses a stale request with a sentence; the store refuses
it structurally, for every caller.

Publication is write, verify, then link:

1. the bytes go to an unpublished sibling;
2. they are read back, compared exactly, re-parsed, and the candidate chain is re-validated;
3. `link(2)` publishes, which **fails if the destination exists** rather than replacing it;
4. the temporary name is removed.

A crash before step 3 publishes nothing. A crash after it leaves a valid
published record plus an inert temporary name. A failure at step 4 is reported
as **published with incomplete cleanup**, never as a publication failure: the
record is published, and calling it otherwise would make a caller retry and
claim the next sequence for a duplicate.

There is deliberately **no expansion-attempt marker**. The rollback attempt
marker exists because worktree mutation cannot be made atomic; authority append
can, so a marker would mark a state that cannot exist. See
[ADR 0013](adr/0013-no-expansion-attempt-marker.md).

### The binding is derived, never supplied

The authority a record binds to is **loaded from the session record**, by the
store, on every read and every append. No caller supplies it.

That distinction is the difference between a check and an assertion. A
caller-supplied snapshot would make `FOREIGN_AUTHORITY` read as "this record
binds to the session's session-start authority" while actually meaning "this
record binds to whatever you said the authority was", and on the write side it
would stamp the caller's digest onto the record, producing a chain that is
internally consistent and bound to nothing on disk.

Two refusals follow from it, on reads as much as on writes:

| Refusal | Why |
|---|---|
| no bound authority | with no stored snapshot there is no digest to compare, so the binding cannot be checked at all. An empty answer would imply records on disk had been validated |
| no declared scope | every request carries a base digest and a proposed contract, so a record on a session with no envelope is incoherent by construction |

A caller that knows there is no envelope does not read the chain. One that reads
anyway gets a typed refusal rather than a misleading empty answer.

Every append takes the **session-lifecycle lock**, the same one `start` and
`end` take. A separate lock would let an `end` and an expansion application
interleave on one session's authority. A session-bound `check` that carries an
authority binding takes it too, for the report-commit phase only, so the report
is published atomically relative to authority mutation.

## What this protects against, and what it does not

**Configuration drift is prevented.** An agent that rewrites `.viberevert.yml`
mid-session cannot change the authority its own session is judged against,
because the decision reads the session-start record rather than live
configuration. This is the same guarantee the
[evaluation snapshot](adr/0007-session-start-evaluation-snapshot.md) gives for
check configuration.

**Coherent same-user rewriting is not prevented.** The session record has no
self-digest, and a process with write access to the session directory can edit
the authority record and recompute its digests so it re-validates. VibeRevert
1.0.0 owns that threat, and a self-digest alone would not be sufficient for it.

The wording used throughout follows from that boundary, and it is chosen rather
than loose: the initial scope is **application-frozen**, not immutable, and the
authority record is **recorded at session start and not reread from live
configuration**, not beyond the agent's influence.
