# Project policy contract

How a project declares what should happen when a session crosses its
[scope contract](scope-contract.md), and what a decision records.

> **Provisional for the 0.9 beta series.** These field names, the rule
> vocabulary and the reason-code names are implemented before VibeRevert's
> bounded user-discovery finding exists, and that finding may revise them. Treat
> this document as reviewable rather than stable until 0.9.0 leaves beta. A
> revision bumps every affected persisted artifact family, each with its own
> any-version reader and its own [migration note](../MIGRATIONS.md), and may
> move more than one version constant at once.

> **Produced since 0.9.0.** The resolved-policy schema ships in
> `@viberevert/session-format`, and the configuration it is parsed from is the
> `project_policy` key of `.viberevert.yml`. The separate `policies` key is the
> unrelated legacy preset list and is not this surface.
>
> `viberevert start` resolves the policy and records it in the session's
> `authority_snapshot`; `viberevert check` evaluates change groups against it and
> reports the rule that decided each one.

## Project policy is not check policy

VibeRevert already has a thing called policy: the resolved check toggles and
risk thresholds in `.viberevert.yml`, surfaced to agents by the `get_policy` MCP
tool. That is **check policy**, and it is configuration resolution.

**Project policy** is the subject of this document: declarative rules that map
what a session actually did to one of four outcomes. The two are different
mechanisms with different lifetimes, and the names are kept apart deliberately.

## The decision model

Four outcomes, and they are locked:

| Decision | Meaning |
|---|---|
| `ALLOW` | Permitted |
| `WARN` | Permitted, and reported |
| `REQUIRE_APPROVAL` | Needs an explicit human answer before it may apply |
| `DENY` | Violates policy |

### A decision and its effect are separate facts

This is the part most likely to be misread, so it is structural rather than
advisory. Every decision is recorded alongside an **enforcement effect**:

```
decision:           DENY
enforcement_effect: detected_after_write
```

**`DENY` never means "blocked".** No 0.9.0 surface gates a write before it
happens. The two effects 0.9.0 can deliver are:

| Effect | Meaning |
|---|---|
| `detected_after_write` | The change already happened and the violation was recorded |
| `refused_at_next_boundary` | The configured refusal fired at the next VibeRevert-controlled boundary, such as a non-zero exit that fails a commit or a CI job. The prior write still happened; what was refused is progress past the boundary |

There is no effect value that claims prevention, and a test asserts that no
effect name and no reason-code name contains one. A member describing pre-write
enforcement arrives with the surface that can deliver it, which is 0.10.0.

## Rules

A resolved policy is a list of protected path groups and a non-empty list of
rules. Each rule is a predicate, a decision, and resolver-assigned provenance.

```json
{
  "protected_path_groups": [
    { "group_id": "ci", "patterns": [".github/workflows/**"] }
  ],
  "rules": [
    {
      "predicate": { "protected_groups": ["ci"] },
      "decision": "DENY",
      "provenance": {
        "rule_id": "ci.protect",
        "origin": "local_project",
        "layer": "project",
        "priority": 0
      }
    }
  ]
}
```

### Predicates

A predicate narrows on one or more of:

| Key | Matches on |
|---|---|
| `paths` | Scope patterns, using the matcher defined in the [scope contract](scope-contract.md#matcher-semantics-normative) |
| `scope_classification` | `within_scope`, `outside_scope`, `protected`, `unclassified` |
| `change_types` | `added`, `modified`, `deleted`, `renamed`, `type_changed` |
| `risk_categories` | Finding categories from the risk taxonomy |
| `risk_at_or_above` | A risk level, inclusive |
| `protected_groups` | Named groups declared in the same policy |
| `match_all` | Everything. Exclusive with every other key |

Three rules about predicates, each closing a specific hole:

- **A predicate must narrow on something.** An empty predicate is refused.
- **`match_all: true` is the only way to match everything**, and it cannot be
  combined with any other key. A catch-all rule is genuinely useful; matching
  everything because a key was forgotten is not. There is no `match_all: false`,
  which would be a third state meaning nothing.
- **An optional list may not be empty.** `{ "paths": [] }` would satisfy the
  must-narrow rule while matching nothing, so it would read as a deliberate rule
  and behave as no rule at all.

`change_types` uses the session contribution's own operation vocabulary, so a
rule cannot name a change type the format is incapable of producing.

### Protected path groups

A group is a named, reusable set of protected patterns, referenced by rules
through `protected_groups`. A predicate referencing a group the policy does not
declare is **refused**, not ignored.

Protected patterns therefore exist in two places, and that is not duplication. A
scope contract is self-contained because it is bound and digested at session
start; a policy group is a project-level name reused across sessions.

### Precedence is deterministic

Rules are ordered by `priority` ascending, and ties are broken by `rule_id`
ascending. `rule_id` is unique within a policy, so the order is **total**: the
winning rule never depends on file order or on map iteration.

**The winning rule is reportable.** `provenance.rule_id` is stable rule identity
and must survive across versions, so a decision recorded today can still name
its rule tomorrow.

### Origin and layer are assigned by the resolver, never by you

```
origin: local_project
layer:  project
```

Both are single-valued in 0.9.0, and that is the honest shape of a product with
no policy inheritance rather than a placeholder. **Configuration cannot set
either**: the rule schema is strict, so a rule object carrying `origin` is
rejected like any unknown key, and the resolver attaches the value on the way
out.

They are two axes rather than one because inheritance later varies them
independently: an organization layer and a project layer can both have a remote
origin, and one project layer can merge rules from several origins. Widening a
resolver-owned enum later is backward compatible precisely because no user input
ever populated it.

## Reason codes

Every decision records **one or more** machine-readable reason codes. Plural,
because one change group can violate several constraints at once, and a record
able to hold only one would discard evidence VibeRevert already has.

| Namespace | Codes |
|---|---|
| `scope` | `path_within_declared_scope`, `path_outside_declared_scope`, `path_denied`, `path_protected`, `path_unclassified`, `budget_files_exceeded`, `budget_change_groups_exceeded`, `deletion_limit_exceeded`, `deletion_denied_path` |
| `policy` | `rule_matched`, `not_evaluable_without_scope` |
| `expansion` | `user_approved`, `user_refused`, `policy_allowed`, `policy_denied`, `approval_required` |

The registry is **closed**. A code is a machine contract that consumers switch
on, so an open string would make every typo a new code. Free wording belongs in
a rule description, which is not part of any digest and carries no stability
guarantee.

### A rule cannot name its own reason code

Rules have **no** `reason_code` field, and this is a correctness property rather
than a simplification. If configuration could name the code, a rule matching on
`change_types` could claim `scope.path_protected`, putting **false machine
evidence** into a decision record that downstream tooling would trust.

Codes are emitted by the evaluator from what it actually evaluated. Which rule
won is already answered by `provenance.rule_id`.

### Coverage is checked, and it is not one-to-one

Every scope-contract constraint field is classified as either **directly
evaluated**, with the codes it can produce, or a **modifier** of another field's
evaluation, naming its target. The modifier table is currently EMPTY, because
the only entry was `dependencies.addition_allowlist` changing what
`dependencies.additions` concluded, and that axis was removed. A modifier
produces no verdict of
its own.

That classification is tested in both directions against the constraint fields
the schemas themselves derive, and the registry is partitioned into
constraint-derived codes and the rest, so neither direction has an escape hatch.
A new constraint field fails the build until it is classified.

## A rule decides about CHANGES, never about a scope request

Every predicate above describes a change: paths, scope classification, change
types, risk, protected groups, match-all. **None of them
describes a proposed scope contract**, and that is a boundary rather than a gap
to fill later.

0.9's step 7 removed an acceptance route that violated it. A project-policy rule
was going to be able to accept an agent-proposed scope, with the schema checking
that the cited rule existed in the bound policy and that its decision was
`ALLOW` or `WARN`. Those two checks are necessary and **not sufficient**: they
never establish that the rule was evaluated against the proposal, and no
predicate in this vocabulary can be. Six of the eight example policies in
`packages/core/test/fixtures/policies/` end in a permissive catch-all written
about changes, so each of them would have authorized **any** agent-authored
scope.

Two consequences are recorded here rather than left to be rediscovered:

**Initial scope.** Both proposal acceptance arms are refused by the schema, not
merely unproduced, because `core.startSession` is a public API that accepts an
authority snapshot. The only acceptance that exists is `config_declared`. See
[the scope contract](scope-contract.md#how-a-contract-becomes-authoritative).

**Expansion decisions: the arm was REMOVED, in M 0.9.0 step 10a.** The
expansion vocabulary's decision source had a `policy_rule` arm carrying a rule
provenance, and it inherited exactly the same problem: a rule written about
changes cannot soundly decide a scope request. The rule stated here was that it
must be resolved or removed before any expansion producer was built, and
removal is what happened.

An expansion decision is now captured through the CLI and nothing else, with
the source recorded as `cli` because nothing authenticates whoever ran the
command. Three things went with the arm, each for the same reason, no producer:
the approval record, `REQUIRE_APPROVAL` as an expansion decision, and the
`expansion.policy_allowed`, `expansion.policy_denied` and
`expansion.approval_required` reason codes.

A **configured default** was considered as a replacement and rejected on a
stronger objection than unsoundness. Its only unique capabilities would have
been automatic denial, which is redundant because an unanswered request cannot
be applied, and automatic approval, which with nothing constraining what a
request may propose would have authorized whatever contract the requester
wrote.

`REQUIRE_APPROVAL` is **unaffected for ordinary change evaluation**. Only the
automatic approval of a scope expansion is deferred, and the three sources that
could restore it are named in
[ADR 0011](adr/0011-no-policy-decided-expansion.md).

## The three evaluation modes

What runs depends on what was declared, and the middle case is the one worth
reading.

| Declared | Behavior |
|---|---|
| No scope, no policy | Existing checks run unchanged. **No scope decision is invented.** This is the zero-configuration path and it keeps working |
| No scope, policy present | Only rules whose predicates do not require a scope are evaluated. Scope-dependent predicates are reported as **not evaluable** |
| Scope present | Full change-group scope and policy evaluation |

**A predicate that cannot be evaluated reports `policy.not_evaluable_without_scope`
and is never read as satisfied.** The middle mode is a real evaluator run against
a reduced predicate set, not a bypass, so a rule that cannot be evaluated has to
say so rather than silently pass.

`scope_classification` is the only scope-dependent field, so it is the only one
that can be unevaluable. Fields combine as three-valued AND: a rule with one
definitively failed field is `not_matched` even when another field is unknown,
because the failed field settles it, and a rule whose other fields all matched
is `not_evaluable` while one field is unknown rather than matched.

## Guarantees about parsing

- Unknown keys are **rejected**, not ignored.
- A predicate referencing an undeclared protected group is rejected.
- Rules must be sorted by `rule_id` with no duplicates, and groups by
  `group_id`.
- A resolved policy must have **at least one rule**. A zero-rule policy behaves
  identically to no policy, so it is not representable twice.
- A malformed policy **fails closed** rather than permitting.

## Introspection

Two commands answer two different questions, and conflating them would answer
neither.

### `viberevert policy explain`

What applies, labelled by what it applies to. Live configuration gives the
current check policy, which governs ad-hoc checks now and any later session, and
the current project policy, which governs any later session. With `--session` it
also shows that session's own sections.

**Live configuration cannot change any session section.** Only a recorded
expansion can change a session's effective scope, and only within that session's
own chain. The sections are therefore **config-isolated** rather than frozen,
and the distinction matters: the effective scope is expected to move when an
expansion is applied.

A session's check policy is the snapshot stored at `start`, which is what a
session-bound `check` consumes. A session that records none says so, and the
live values are never presented as that session's own.

A session's **initial declared scope** and its **current effective scope** are
shown separately, because an applied expansion moves the second and never the
first. Asking "what may this session change now" is the second question.

An expansion chain that does not fold makes only the effective scope unusable.
The bound project policy and the initial declaration are still verified facts,
because the session record's digests are re-verified on parse, so both are still
shown. The command exits non-zero and changes nothing.

### Strict introspection, and what it does not claim

`--strict` rejects a project-policy section containing:

- a **conflicting** rule, two rules with the same predicate and different decisions;
- an **unreachable** rule, one placed after a catch-all that matches everything before it.

A **redundant** rule, the same predicate with the same decision, is reported as
a note and passes. Temporary shadowing and kill-switch configurations are
legitimate, and failing them would make the gate hostile to real use.

**The parser itself stays lenient.** `--strict` is an opt-in introspection gate,
not a change to what `.viberevert.yml` accepts, and it applies per section so a
clean live policy and a conflicting bound one are distinguishable.

### `viberevert policy test`

What the **current** policy would decide about a hypothetical change. It answers
for a session started now, never for an existing one.

It runs the same rule evaluator that decides real sessions, so it cannot drift
into a second approximation. The scope classification and any protected-group
membership are **derived** from your configuration and the given paths; no flag
can assert them. `--path` is repeatable because a real change group holds every
alias of a renamed file, and the worst alias governs.

Risk has **three** states, and the middle one needs saying out loud:

| Input | Meaning |
|---|---|
| `--risk` omitted | **unknown**. Risk predicates report `not_evaluable` |
| `--risk none` | the eligible finding stream is **known and empty**, a definite answer |
| `--risk high` | at or above that level |

Omission is not emptiness. A rule reported as definitively not matching because
the operator was silent would answer a question they did not ask.

The result names the **first matched rule** and its decision. When a
higher-precedence rule could not be evaluated, the output says that **no
governing rule is proven** rather than presenting the first match as a winner,
which is the same discipline the evaluator itself follows.

## Explicit-only relaxation

No amount of use makes policy more permissive. There is no learning, no
automatic weakening, and no side effect of an approved expansion on future
sessions: after a session in which expansions were requested, approved and
applied, the resolved policy for the next session is byte-identical to before.

## Intent must not become authority, and one route is still open

Session intent (what the session was asked to do) is **context and display
material**. Drift is computed against the [scope contract](scope-contract.md),
never from interpreting the intent text. That is enforced structurally today:
intent is not part of the authority snapshot and the authority digest does not
cover it.

**One transitive route is not yet closed, and it is recorded rather than
glossed.** The task-text-drift detector reads the intent text and emits
findings. A policy predicate that consumes findings could therefore reach a
decision influenced by intent, and refusing one category name would not close
it, because `risk_at_or_above` reaches the same findings without naming a
category.

**The structural fix, DELIVERED by the evaluator:**

1. Every finding rule is classified `authoritative_policy_eligible` or
   `context_only`. The table is keyed by DETECTOR, because eligibility is a
   property of what a detector observes and every rule it emits reads the same
   inputs, and coverage is asserted over the whole rule registry in both
   directions. A new path rule inherits its detector's classification; a new
   DETECTOR fails the build until someone rules on it.
2. Task-text-drift rules are `context_only`. The ruling is semantic: the
   detector is attributable and well formed, and it is excluded anyway, because
   its findings are a function of the intent text.
3. **Every detector that reads the intent text may emit only `context_only`
   rules.** The set of intent-reading detectors is DISCOVERED from the
   TypeScript AST and compared against an exact allowlist, so a future
   intent-reading detector fails the build instead of becoming eligible by
   omission. A comment naming the field does not count as a read, which a text
   search could not distinguish.
4. Every finding-consuming predicate receives only eligible findings.
   `risk_categories` and `risk_at_or_above` read a per-group risk summary built
   from eligible findings alone.
5. A report containing only task-text-drift findings cannot change any
   decision, including under a generic `risk_at_or_above` rule. Asserted
   directly: a group whose only finding is a critical drift finding has no risk
   level and no categories, so even `risk_at_or_above: low` reports
   `not_matched`.
6. Context-only findings are **named as excluded** rather than silently absent:
   each group's evaluation records the context-only rule ids attributed to it.
   Rendering that to a person is step 12's work; the data it needs exists now.

Nothing evaluates project policy on any command path yet, so there is no live
exposure either way.

## Report task provenance

A report's task field can hold **either** the stored session intent **or** an
explicit `check --task` argument. The report must not present both as "what the
session intended".

**Closed in 0.9.0.** The report wrapper carries a required `task_provenance`
field naming which of the two produced `report.task`, and carrying the stored
`session_intent` record alongside it when the session had one. So the three
things a reader has to tell apart are now all stated: the **stored session
intent**, the **evaluation task inherited** from it, and an **explicit
check-time task**.

| `task_provenance.source` | `report.task` is |
|---|---|
| `session_intent` | the stored intent, verbatim |
| `explicit_check_task` | a task given at check time |
| `none` | absent, and the session stored none |

The field is **required**, not optional, because an optional one would let a new
writer reproduce exactly the ambiguity it removes. On a legacy `1.0` report the
normalized read model exposes it as `null`, meaning "this report predates
provenance", which is deliberately not `none`: a `1.0` report may well carry a
task, and `none` would claim no task came from anywhere.

**A report's task field alone is still never authoritative session intent.** It
is authoritative only together with `task_provenance.source ===
"session_intent"`, which the schema refines to require that the two strings be
exactly equal. The session record remains the authority.

An explicit `check --task` is an override only. It does not rewrite stored
intent, and the stored record is carried on the report anyway so an override
cannot hide what the session was asked to do.

## The written surface

Project policy is declared under `project_policy` in `.viberevert.yml`. The
complete key reference, with types and defaults, is in
[docs/config.md](config.md#project-policy); this section states the normative
rules behind it.

**It is a separate key from `policies`.** `policies` is a list of strings that
**no release has ever enforced**. It was not retyped to make room for the rule
surface, because five `init` profiles wrote it and `loadConfig` throws on a type
mismatch, so retyping would have stopped VibeRevert on every project initialized
from a framework profile. `policies` stays accepted for all of 0.9, the profiles
no longer write it, and `CONFIG_DEPRECATED_POLICIES` warns while it is present
and non-empty. Removing it needs an explicitly breaking release or an automatic
config migration.

### Input and resolved forms differ, and the mapping is machine-checked

| Written | Resolved |
|---|---|
| `when` | `predicate` |
| `protected_paths` | `protected_path_groups` |
| `protected_paths[].group` | `protected_path_groups[].group_id` |
| `rules[].id` | `rules[].provenance.rule_id` |
| `rules[].priority` | `rules[].provenance.priority` |

`INPUT_TO_RESOLVED_CLASSIFICATION` in `@viberevert/core` classifies all 15
written paths and all 19 resolved paths into exactly one of five treatments:
direct, renamed, folded into provenance, resolver owned, intentionally
unavailable. Its test derives both key sets by walking the two schemas and
asserts every path appears exactly once, so adding a field to either side
without classifying it fails.

### Identity is namespaced by the resolver

A written `id` or `group` is lowercase ASCII letters, digits and interior
hyphens, at most 64 characters, and **may not contain a `.`**. The resolver
prefixes a namespace, so `deny-secret-writes` is recorded as
`project.deny-secret-writes`, and a reference under `when.protected_groups` is
rewritten to match.

The namespace exists because resolved rule and group ids are refined unique, and
that uniqueness has to survive policy inheritance: once an organization layer can
contribute rules, two layers naming a rule `deny-secrets` would collide. The
single separator is why a written id may not contain one. **Configuration cannot
set the namespace, the origin or the layer**; the strict schema rejects those keys
and the resolver assigns them.

### Author order in, canonical order out

Written lists are in author order and the resolver sorts them. Duplicates are
**refused, not deduped**: a duplicate is a typo, and only the author knows which
of the two they meant. Patterns are never trimmed, because a leading space can
name a real file.

Storage order and precedence order are **different**. Resolved rules are stored
in `rule_id` order, which is what makes the policy digest canonical: reordering a
configuration file must not change the digest. Precedence is derived.

### Precedence: first match wins

Order is `priority` ascending, then `rule_id` ascending. `priority` defaults to
`100`. The order is total, because `rule_id` is unique by refinement, so no two
rules ever compare equal and the winner never depends on file order or map
iteration.

First match wins rather than most-restrictive-wins, so that a narrow allowance
inside a broad denial is expressible. That is what `priority` is for.

### What is refused, and what is only reported

Refused when the config loads, as a `ConfigValidationError`:

- a duplicate rule id, or a duplicate group name;
- a reference to a group the policy does not declare;
- an empty rule list (omit `project_policy` instead);
- a `when` block that declares nothing;
- `match_all` combined with any narrowing key;
- a duplicate pattern in one list;
- any declared limit exceeded;
- a pattern outside the grammar below.

**Reported, not refused**, by policy explanation:

- **redundant**: an earlier rule with the same predicate and the same decision;
- **conflicting**: an earlier rule with the same predicate and a different
  decision, which therefore shadows this one. Reported regardless of whether the
  priorities are equal, because the earlier rule in precedence order always wins;
- **unreachable**: any rule ordered after an earlier `match_all` rule.

None of the three is a refusal. A deliberately staged catch-all is legitimate,
and refusing redundancy would block a temporary override. The author is told
rather than stopped.

### Pattern grammar (normative)

Supported: literal path segments, `*`, `**`, `?`, and `[...]` character classes
that are closed. Forward slashes only; no leading `!`; no trailing slash, so
write `src/**` for a directory; no `.` or `..` segments; not absolute; no NUL.

**Parentheses and braces must be written inside a character class**, as `[(]`,
`[)]`, `[{]` and `[}]`. A bare `(` is not a literal parenthesis to the matcher: it
opens a group. Measured, so this is not a style preference:

- `app/(marketing)/**` matches **nothing** against `app/(marketing)/page.tsx`;
- `app/(marketing)/page.tsx` matches itself **and** `app/marketing/page.tsx`,
  which in a scope contract treats a path nobody declared as within scope.

The second is authorization widening, which is the wrong direction to fail, so
the bare form is refused rather than accepted and misinterpreted. The escaped
form is correct in both directions. A Next.js route group is written:

```yaml
paths:
  - app/[(]marketing[)]/**
```

and a wildcard route group as `app/[(]*[)]/**`.

Refusing `(` outside a class also refuses every extended glob, since `?(`, `*(`,
`+(`, `@(` and `!(` all need it. Brace expansion is refused, which is what makes
the total-pattern budget a budget: one declared pattern could otherwise compile
to many.

A bare `|` is literal and needs no escape.

### Declared limits

| Limit | Value |
|---|---:|
| Rules in one policy | 200 |
| Protected-path groups | 50 |
| Patterns in any one list | 100 |
| Patterns in total | 2000 |
| Characters in one pattern | 256 |
| Path segments in one pattern | 32 |
| `**` occurrences in one pattern | 4 |

The limits interact and the **total binds first**: 50 groups at 100 patterns each
would be 5000, so the per-item maxima cannot all be reached at once. The total is
the compiled-matcher budget; the others are per-item sanity bounds.

Every limit is a schema refinement, so a breach is a `ConfigValidationError` from
`loadConfig` and fail-closed needs no second error path. Together with group
reference integrity, this makes **resolution total**: given a valid input it
cannot fail.

**These limits are not a claim of ReDoS immunity.** picomatch's worst case has
not been measured. They bound the work one configuration file can ask for and
keep a refusal readable. One measurement, at the limits, is recorded in
[ADR 0010](adr/0010-project-policy-input-and-limits.md).

### No built-in rule set in 0.9

`@viberevert/policies-basic` remains a private stub. A rule set applying by
default would contradict the zero-configuration guarantee, which says that with
no scope and no policy no scope decision is invented; a rule set applying only
when named is the plugin model that is out of scope before 1.0.

The eight representative policies are committed as fixtures and documentation
examples under `packages/core/test/fixtures/policies/`, parsed as whole
`.viberevert.yml` files rather than as fragments.

### Decisions are recorded, and no command's outcome changes

`viberevert check --since <session id>` now evaluates an ended session against
the authority it was started with and **records what that authority said** on
the report wrapper, as `integrity_events`. See
[Session format](session-format.md) for the shape.

It still **alters no command's outcome**: no exit code moves, no human output
changes, and nothing is refused that was not refused before. 0.9 owns the
semantics and 0.10 owns enforcement integration, so a `DENY` is recorded with
`enforcement_effect: detected_after_write` and nothing else happens.

Four outcomes are not decisions, and each is spelled separately rather than as
an absent decision:

| Outcome | Means |
|---|---|
| `decided` | a rule matched and nothing outranked it unevaluated. Carries the rule |
| `unresolved_authority` | a HIGHER-precedence rule could not be evaluated, so the matched rule is **not proven to govern**. A consumer must not permit on it |
| `no_matching_rule` | a policy exists and said nothing about this group. Write a rule |
| `no_policy_configured` | a scope is bound and no policy exists. Write a policy |
| `not_decidable_by_rule` | a budget violation. Every predicate describes a change, and a budget is not a change |

**A failure is not an outcome.** If the evaluation or the recording refuses, the
report is not written: an empty event list and an absent one already mean
specific things, and overwriting either would be worse than failing.

What the evaluator computes, which the recording then describes: given a
session's contribution, the authority it was started with, and the
pre-clustering findings, it reports per change group how its paths classify,
which rules matched, and the evidence behind each answer.

Two boundaries remain deliberate:

- **Nothing names a guilty group.** A group whose path left the declared scope
  is a violation **candidate**. Whether removing it is the right answer is a
  policy question, and authority-wide budget violations make the same point
  from the other side: they name the groups that contributed to the count and
  accuse none of them.
- **A provisional match is not called the winner.** Under first match wins, a
  matched rule reached past a higher-precedence rule that could not be
  evaluated is recorded as `unresolved_authority` together with the rules that
  were left undetermined. It is not recorded as a decision at all.

Every refusal is a returned value rather than a throw: an unmappable finding
rule, a duplicated finding identity, an eligible finding whose paths the
contribution does not contain, and a pattern that cannot be compiled. The last
two are unreachable through configuration and reachable programmatically, which
is why they are refusals rather than assumptions.
