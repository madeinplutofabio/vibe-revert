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

> **Declared, not yet produced.** The schemas ship in
> `@viberevert/session-format`, and `session.json` now has the
> `authority_snapshot` field that will hold an accepted contract. **Nothing
> populates it yet:** no command resolves a scope or a project policy, so every
> session VibeRevert writes today records no authority, which is the
> zero-configuration path described below. The field and its verification land
> first so that the guarantees around them are live before the first producer
> arrives rather than with it.

## What a scope contract is, and what it is not

It is the **authoritative envelope**: the set of changes a session was permitted
to make, as paths, budgets and dependency constraints.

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
  "dependencies": {
    "additions": "denied",
    "addition_allowlist": ["left-pad"]
  }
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
| `dependencies.additions` | required if `dependencies` is present | `allowed` or `denied` |
| `dependencies.addition_allowlist` | no | Packages permitted even when additions are denied. Only valid with `denied` |

`limits` and `dependencies` are optional, and when present must declare at least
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

A contract with no patterns, no limits and no dependency constraints is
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

### Cross-platform behavior

Paths are compared in their canonical repository-relative form, so the same
session yields the same classification on Windows and on Unix.

**Unicode is not normalized.** Two visually identical paths in NFC and NFD are
different strings and hash differently. macOS hands out NFD, so this is worth
knowing. The reason it is not normalized is that a normalized digest would not
match the bytes git recorded. See
[ADR 0009](adr/0009-authority-digest-construction.md).

## How a contract becomes authoritative

**An agent may propose a scope. Only an explicit user decision or project policy
can authorize one.** That is enforced by the data model, not by a rule somebody
has to remember.

Three records, with different authority:

| Record | Authority | Written by |
|---|---|---|
| `ScopeProposal` | **None.** Carries the proposed contract and who proposed it | An agent or an integration |
| `ScopeAcceptance` | The conversion event: who or what authorized it, and when | VibeRevert |
| Authoritative scope | **Authoritative.** A contract plus its acceptance | VibeRevert |

A proposal has **no acceptance field**, so a proposal value cannot be used where
an authoritative scope is required. There is no code path from one to the other
that skips the acceptance, because the acceptance is the field that makes the
value well-formed.

### The three establishment routes

| Acceptance kind | Meaning |
|---|---|
| `user_declared` | The user declared the scope directly |
| `user_accepted_proposal` | The user accepted a proposal, which is referenced by digest |
| `policy_accepted_proposal` | A project-policy rule accepted a proposal, and that rule is named |

A fourth route exists and needs no record: **zero configuration**, which
produces no contract at all.

A `policy_accepted_proposal` is only valid when the **bound policy actually
contains the named rule** and that rule's decision is `ALLOW` or `WARN`. A
`DENY` rule authorizes nothing by definition, and a `REQUIRE_APPROVAL` rule means
a human made the call, which is recorded as `user_accepted_proposal` instead.

### The proposal source is descriptive, not authenticated

A proposal records a source such as `{ "kind": "agent", "id": "claude" }`.
**Nothing verifies it.** It exists so a human reading session history can see
where a proposal came from, and it confers no authority whatsoever.

## Expanding scope mid-session

Expansion is a **recorded operation evaluated through the normal policy
decision model**, not a grant. Requesting it is not authorization.

It is persisted as four separate chained records: a **request**, a **decision**,
an **approval** where one was required, and an **application**. They are separate
so that a decision awaiting a human answer is representable, and so that an
approval's absence is never ambiguous between "not required" and "not yet
given".

A request carries the **complete proposed contract** plus the effective scope it
was computed against, not a list of paths. Two reasons: a path list cannot
express a budget or dependency relaxation, and the recorded base is what makes a
stale request detectable after another expansion has landed.

An application is either:

| Application | Effect |
|---|---|
| `ALLOW_ONCE` | Authorizes that one bound request. Later effective scope is unchanged |
| `EXPAND_SESSION_SCOPE` | Moves the effective scope for the rest of the session |

**The effective scope is derived, never stored.** It is recomputed from the
application-frozen initial scope plus the accepted `EXPAND_SESSION_SCOPE`
applications. A stored effective scope would be a second freely rewritable
authority, which is the failure this design exists to prevent.

**Timestamps are descriptive. Sequence numbers and record digests establish
order.** A chain whose clock moved backward between two records is still valid;
a clock correction must not become an authority failure.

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
