# ADR 0011: A project policy cannot decide a scope expansion in 0.9.0

- **Status:** Accepted
- **Date:** 2026-12-08
- **Milestone:** 0.9.0 step 10a
- **Supersedes:** nothing
- **Related:** ADR 0010 (project-policy input), `docs/scope-contract.md`, `docs/project-policy-contract.md`

## Context

0.9.0 persists scope expansion as a chain of records. The vocabulary landed in
step 0B with a decision source that had two arms: a `policy_rule`, carrying a
resolved rule provenance, and a `user`.

`docs/project-policy-contract.md` recorded that the `policy_rule` arm must be
**resolved or removed before any expansion producer is built**, and
`expansion-chain.ts` recorded the check step 10 owed it: that the cited rule be
present in the bound authority snapshot.

Step 10 is that producer, so the arm had to be settled first.

## The blocking fact

**No predicate in the project-policy vocabulary describes a proposed contract.**

`paths`, `scope_classification`, `change_types`, `risk_categories`,
`risk_at_or_above`, `protected_groups` and `match_all` all describe a **change**.
An expansion request proposes a **contract**, which is a set of patterns and
budgets, not a change. There is nothing for a rule to match.

The natural reading, whether a proposed pattern falls inside a rule's pattern,
needs **glob containment**. Step 7 established that containment over this
restricted grammar is decidable in principle, because the patterns describe
regular languages, and that it is **not specified and not implemented** here:
it needs formal language semantics and an automata-style inclusion algorithm,
and string comparison or sample matching would be unsound.

Checking that a cited rule exists and permits is therefore **necessary and not
sufficient**, which is the identical failure the initial-scope acceptance arm
had. Step 7 removed that one for the same reason.

## Decision

### 1. The `policy_rule` arm is removed. A decision is captured through the CLI

`DecisionSourceSchema` keeps its discriminant with one member, `cli`. The
discriminant stays so a later source is an additive arm with the version bump
that implies.

### 2. The source names the CHANNEL, not a person

`cli`, not `user`. Nothing authenticates whoever invoked the command, and an
agent with shell access can invoke it, so a `user` arm would claim human
provenance the record cannot support. `SessionIntent.channel` already follows
this discipline for the same reason.

### 3. A configured default was rejected, and not only for unsoundness

The alternative considered was replacing the arm with a project-level switch,
`default_decision: ALLOW | WARN | REQUIRE_APPROVAL | DENY`, which needs no
predicates and no containment.

It was rejected because its only unique capabilities are both unwanted:

- **automatic denial is redundant**, because an application must reference a
  decision, so an unanswered request already cannot apply and the flow fails
  closed;
- **automatic approval is a blank cheque**, because nothing constrains what a
  request may propose. An unconditional `ALLOW` would authorize whatever
  contract the requester wrote, which is strictly worse than requiring an
  explicit decision.

`REQUIRE_APPROVAL` as a default merely recreates the state that already exists:
a request with no decision.

### 4. Three things go with the arm, each for want of a producer

- the **approval record**, which answered a `REQUIRE_APPROVAL` decision that
  only a policy could produce. The state it represented, a decision awaiting an
  answer, is now simply a chain whose last event is a request;
- **`REQUIRE_APPROVAL` and `WARN` as expansion decisions**, which the decision
  cell table marks forbidden;
- the reason codes **`expansion.policy_allowed`**, **`expansion.policy_denied`**
  and **`expansion.approval_required`**. The two survivors are renamed
  `expansion.cli_allowed` and `expansion.cli_denied`. They say ALLOWED and
  DENIED rather than approved and refused, because approval terminology belonged
  to the record being removed.

Six of the nineteen chain refusal reasons were approval-specific and go with the
record they guarded.

### 5. `REQUIRE_APPROVAL` is unaffected for ordinary change evaluation

Only the automatic approval of a scope expansion is deferred. A policy rule
about changes may still decide `REQUIRE_APPROVAL`, because there the subject is
a change and every predicate is about changes.

## Consequences

**What a user can still do**: request an expansion, leave it pending, approve or
deny an exact request, apply it once against named change groups, expand the
session scope, and read a deterministic audit chain. What is absent is the
automatic approval of an arbitrary proposal, which is deliberate.

**What is not claimed**: that a decision came from a human. Neither this design
nor a configured default could establish that, so the record says which channel
captured it and nothing more.

**Restoring policy-decided expansion** requires one of three things, none of
which exists today:

1. an authenticated approval channel, so a decision can name a principal;
2. a proposal-policy vocabulary with sound contract comparison, which means
   implementing glob containment;
3. a configured default whose permitted expansion envelope is itself explicit,
   so an automatic approval is bounded by something the project declared.

Each arrives as an additive arm on the decision source, with the artifact
version bump that implies. The roadmap amendment is recorded in
`plans/roadmap.md` section 17.

**Capability movement:** none between releases. 0.9.0 still delivers expansion
as a first-class recorded operation evaluated through the four-value decision
model; what it does not deliver is a policy rule deciding it automatically.
