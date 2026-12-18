# Authority reporting contract

What a `viberevert check` report asserts about the authority a session was given,
and what it deliberately does not assert.

This document is normative about the **report**. The records themselves are
specified in the [scope contract](scope-contract.md), and what a configured
policy decides is specified in the [project policy contract](project-policy-contract.md).
Neither is restated here.

Everything below describes evaluation that happened **after** the changes were
written to disk.

## When the Authority section appears

Three states, and they are different claims rather than degrees of the same one.

| Report | Section | What it means |
|---|---|---|
| No `authority_evaluation_binding` | **Absent** | No bound authority was recorded for this report, so there is nothing to have evaluated against. A report with no section is not a report of compliance |
| Binding present, `integrity_events: []` | **Present**, reporting zero change groups | Authority was evaluated and found no subjects. That is a fact worth stating, so the section is rendered rather than suppressed |
| Binding present, events present | **Present**, in full | The ordinary case |

Those three are the only possibilities. The schema enforces that
`authority_evaluation_binding` is present **if and only if** `integrity_events`
is, so a report can never carry events it cannot say what it evaluated against,
nor a binding with no evaluation attached.

The distinction matters because the absent case and the empty case look the same
to a reader who only checks whether the heading is there. An absent section means
*not evaluated*; an empty one means *evaluated, nothing to judge*.

A report acquires a binding only when the session it covers was started with a
recorded authority and is checked against its own contribution. A check run
against an ad-hoc base produces no binding, and therefore no section.

## Scope and Policy are separate subsections

They answer different questions and are rendered independently.

**Scope** reports whether a scope was declared, and how the session's change
groups related to the declared paths and constraints. It states whether the
declared scope was widened during the session, and how many times, and whether a
recorded waiver cleared a group.

**Scope does not reproduce the declared patterns.** The report cannot: the
binding carries `initial_authority_digest`, an optional
`governing_scope_digest` and the applied authority events, and no path patterns
at all. A reader who wants the patterns reads the configuration or
`viberevert policy explain --session <id>`; the report tells them what the
patterns *did*, not what they *are*.

**Policy** reports what a configured project policy decided. When no project
policy is configured, the report says so in those words rather than printing an
empty section or implying a permissive default.

## Path classification and scope-constraint violations are orthogonal

This is the single most important thing in this document, and the easiest to get
wrong.

- **Classification** answers *where a change group's paths sit* relative to the
  declared envelope: inside it, outside it, in a protected area, or in an area
  the scope does not mention. The buckets are disjoint, every group falls in
  exactly one, and a rename with one alias inside and one outside counts once, as
  the worse of the two.
- **Violation** answers *whether the authority faulted the group*. That is a
  different question with a different answer.

A group can be **inside the declared scope and still violate one of its
constraints**. Deleting a
path that the same scope names under `deletion_denied` classifies as within
scope, because the path is within scope, and faults, because deleting it was
forbidden. Both statements are true and the report makes both.

Consequently the summary sentence names the **constraint**, not the scope, and
never says those groups left it. This is the committed reference fixture, which
exists precisely to pin that distinction:

```text
Authority (4 change groups)

Scope:        declared

Where the changes sit:
  1 in an area you marked as protected
  1 outside the scope you declared
  2 inside the scope you declared

3 change groups violated constraints in the scope you declared, and nothing has cleared them.

[!] cg_497ff29f1ed2641e959310fcc596066f484a0aac036a77eb2dceb3dc8c838e76
    Paths: src/legacy.ts
    Standing: inside the scope you declared
```

Read the arithmetic. Four groups, of which one is protected and one is outside,
yet **three** violated a constraint. At least one violator must therefore be an
in-scope group, and the first row names it: a faulted group whose standing reads
`inside the scope you declared`. That is correct output, not a contradiction.

Classification counts and violation counts therefore do not sum to anything in
particular, and a group appearing in both is not double counting.

Aggregate limits, such as a cap on how many deletions a session may make, are
reported separately from per-group classification, because they are properties
of the session rather than of any one group. Each names the constraint, the
limit allowed, the amount the session produced, and how many change groups
contributed to it.

## Task provenance

`report.task` is the **effective evaluation task**: the text detectors actually
ran against. `task_provenance.source` records where it came from.

| `source` | Meaning |
|---|---|
| `session_intent` | The task came from the intent stored when the session started |
| `explicit_check_task` | The task was supplied to this `check` invocation |
| `none` | No task existed, and `report.task` is absent |

`task_provenance.session_intent` additionally records the stored intent itself,
which is what lets a renderer distinguish *"this report used the session's own
intent"* from *"this report used a task someone passed on the command line while
the session had an intent of its own"*. When `source` is `session_intent` the
schema requires `report.task` to equal that stored text, so the two cannot drift.

Intent is **not** an authoritative scope or policy input: drift is computed
against the [scope contract](scope-contract.md), never from reading a task
string. Its role in
reporting is to make the three-way contrast available, namely what was asked
for, what was authorized, and what the session also did. The constraint itself
belongs to the [scope contract](scope-contract.md) and is not restated here.

## Decisions and evidence

A decision and its effect are **separate fields**, never one.

An integrity event carries an `outcome`, and only one of that union's arms is a
decision at all: the others record that no policy was configured, or that no
rule could decide. The deciding arm carries the policy decision together with
the rule that produced it, cited in full.

The enforcement effect is a **sibling field on the event**, not part of the
decision. In this release it is a fixed value, `detected_after_write`, as is the
event's capability timing, `post_write`. They are literals in the schema rather
than enumerations, because this release has exactly one answer for each.

So a denial does not mean blocked. The effect is detection after a write,
because no surface in this release gates a write before it happens. A renderer
that described a detected-after-write denial as prevented would be asserting a
capability the product does not have.

Each reported change group carries its own evidence rows: the paths it covers,
its standing relative to the declared scope, what policy said about it, and
whether a waiver cleared it. Waived and unwaived violations are counted
separately and stated in separate sentences, because clearing a violation after
the fact and never having one are different histories.

## Threshold independence (normative)

Raising `--threshold` to quieten findings **cannot** hide anything in this
section.

That holds by construction rather than by a guard: threshold filtering rebuilds
`report.results` and spreads the rest of the report wrapper, so
`integrity_events` and `authority_evaluation_binding` pass through untouched. A
reader who filters low-risk findings still sees the authority conclusions,
including scope-constraint violations.

## Historical wording (normative)

Every statement in the section is about what already happened. VibeRevert
observed these changes after they were written, so nothing is described as
blocked, prevented, or stopped. A refusal elsewhere in the product refuses a
*recovery*, not the original change.

This is not a style preference. Wording that implied prevention would claim a
capability this release does not have, which is the one thing a tool whose value
is its honesty cannot do.

## Recovery guidance, and when it is withheld

When unresolved violations exist, the report may suggest a selective rollback.
It is a **suggested next action derived from this report**, composed by the
renderer; nothing persisted it, and running it is a separate decision.

A command is offered only when **all five** of these hold:

1. rollback is available for this session;
2. the group is an unresolved scope-violation candidate, so waived groups are
   excluded;
3. the chosen alias is literally safe, matching `^[A-Za-z0-9._][A-Za-z0-9._/-]*$`,
   which keeps the printed command free of anything a shell would reinterpret;
4. the alias names **exactly one** change group, so an alias that two groups
   share is never used as a selector for either;
5. the resulting command is safely printable in full.

If any violating group has no alias satisfying those conditions, the report
offers **no command at all** and says the selection is not exact. It then names
the supported fallback:

```text
No exact selector reaches these change groups, so no command is suggested.
Run `viberevert rollback` without `--apply` to preview the rollback, then narrow it with the available selectors.
```

Omitting `--apply` is what makes a rollback a preview, so the preview is
rollback's default rather than a separate mode. There is no `--dry-run` option
on this command.

The report does not offer a partial command covering the groups it could name.
A partial command presented as the fix is the worse failure, because it looks
complete.

The four outcomes are therefore: nothing to recover, rollback unavailable,
selection not exact, or an offered command.

## Untrusted values and display caps

**Paths, rule identifiers, task text and other dynamic values may come from
repository state or user configuration and are treated as untrusted.** They are
escaped before interpolation.

The terminal escape covers a specified set, not every invisible character:

- C0 control characters, `U+0000` through `U+001F`, which includes ESC;
- `U+007F`, DEL;
- C1 control characters, `U+0080` through `U+009F`;
- the backslash itself, so the escape mapping stays injective;
- a fixed set of bidi-control and zero-width code points, including the
  directional overrides, embeddings and isolates, the directional marks, the
  zero-width space, joiner and non-joiner, the word joiner, and `U+FEFF`.

Only the ranges and code points listed above are escaped. Everything outside
that set, including code points above `U+FEFF`, is left unchanged. Markdown
values additionally go through inline-code or inline-prose escaping so a
metacharacter cannot restructure the document.

Escaping **preserves distinctness**: values are escaped, never stripped, so two
different hostile paths never collapse onto the same line. The transformation is
identity on ordinary input, which is why a path with nothing to escape appears
verbatim.

**Rows are capped at 20**, with the remainder stated as a count:

```text
... and <N> more change groups. Use --json for all of them.
```

The cap is a presentation decision and never a data loss. See the next section.

## Human output and complete JSON

The human sections are **bounded and plain**; the JSON is **complete and
machine-readable**. They are not two views of different data.

- **Authority data in JSON is uncapped and complete**: every change group, every
  reason code and every digest. `--threshold` may still filter ordinary
  findings, which is a different part of the report.
- The default human output carries none of the machine vocabulary: no reason
  codes, no digest field names, no application-mode tokens. A reader does not
  need to know what a reason code or an expansion chain is to understand what
  happened and what to do about it.

One precision. The renderer does not emit internal reason-code fields **as its
own copy**. It does not follow that those strings can never appear in human
output: a user may legitimately name a policy rule exactly
`scope.deletion_denied_path`, and a report printing *that* is printing a rule id
the user chose. The guarantee is about what VibeRevert writes, not about what a
configuration can contain.

## Relationship with the policy commands

The report and the policy commands answer different questions, at different
times.

| Surface | Question |
|---|---|
| The Authority section | What did the authority this session was **bound to** conclude about **the changes it made**? |
| `viberevert policy explain` | What do the **live** policy and scope sections currently say? |
| `viberevert policy explain --session <id>` | What policy and scope is **that session** bound to? |
| `viberevert policy test` | What would the **current** configuration decide about a **hypothetical** change group? |

So `explain --session` is the one command that reads a session's bound authority
rather than the live configuration, which matters when the configuration has
changed since the session ran. `policy test` never consults a session: it takes
`--path` and `--change-type` and evaluates an action that has not happened.

A report and a bare `policy explain` disagreeing is therefore not a defect. It
usually means the configuration changed after the session started, which is
exactly the drift the session-bound authority exists to make visible.
