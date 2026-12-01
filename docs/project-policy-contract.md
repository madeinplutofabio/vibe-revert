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

> **Declared, not yet produced.** The resolved-policy schema ships in
> `@viberevert/session-format`. The configuration surface it is parsed from, on
> the `policies` key of `.viberevert.yml`, is a later 0.9.0 increment. Nothing
> reads either today.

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
| `adds_dependency` | Whether the change adds a dependency |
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
| `dependency` | `addition_allowed`, `addition_denied` |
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
evaluation, naming its target. `dependencies.addition_allowlist` is a modifier:
it changes what `dependencies.additions` concludes and produces no verdict of
its own.

That classification is tested in both directions against the constraint fields
the schemas themselves derive, and the registry is partitioned into
constraint-derived codes and the rest, so neither direction has an escape hatch.
A new constraint field fails the build until it is classified.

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

## Guarantees about parsing

- Unknown keys are **rejected**, not ignored.
- A predicate referencing an undeclared protected group is rejected.
- Rules must be sorted by `rule_id` with no duplicates, and groups by
  `group_id`.
- A resolved policy must have **at least one rule**. A zero-rule policy behaves
  identically to no policy, so it is not representable twice.
- A malformed policy **fails closed** rather than permitting.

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

**The structural fix, owed before 0.9.0 ships:**

1. Every finding rule is classified `authoritative_policy_eligible` or
   `context_only`, with exact coverage over the rule registry.
2. Task-text-drift rules are `context_only`.
3. **Every detector that reads the intent text may emit only `context_only`
   rules**, enforced by an architectural invariant over an exact allowlist of
   intent-reading detectors, so a future one cannot become eligible by
   omission.
4. Every policy predicate that consumes findings receives only eligible
   findings: category, risk threshold, aggregate risk, and any future finding
   predicate.
5. A report containing only task-text-drift findings cannot change any
   decision, including under a generic `risk_at_or_above` rule.
6. Policy explanation **names context-only findings as excluded**, not silently
   absent.

Nothing evaluates project policy today, so there is no live exposure.

## Report task provenance, owed before 0.9.0 ships

A report's task field can hold **either** the stored session intent **or** an
explicit `check --task` override, and nothing in the artifact distinguishes
them. The report must not present both as "what the session intended".

Machine output must distinguish three things: the **stored session intent**, the
**evaluation task inherited** from it, and an **explicit check-time override**.
Until then, **a report's task field alone is never authoritative session
intent**; the session record is.

An explicit `check --task` override is an override only. It does not rewrite
stored intent.

## Still owed by the configuration increment

Recorded here because they are conditions on accepting public policy
configuration, not optional polish:

1. **One compiled matcher.** The repository already carries three glob option
   sets, two in agreement and one deliberately divergent for `rollback.exclude`.
   The policy surface uses a single compiled matcher with the options stated in
   the [scope contract](scope-contract.md#matcher-semantics-normative), with a
   test asserting parity against the path classifier's.
2. **Documented complexity limits**, before any untrusted configuration is
   parsed: pattern length, rule count, protected-group count, and compiled
   matcher budget. These are deliberately not guessed in the schema foundation;
   they are chosen with the real parser and matcher present, because a number
   invented in advance is an arbitrary limit frozen into a format.
