# ADR 0009: Authority digest construction

- Status: Accepted, 2026-11-30 (records a decision made in M 0.9.0 step 0B; the schemas and digests ship, the producers do not yet exist)
- Milestone: 0.9.0 (session guard), step 0B
- Related: [session format](../session-format.md), [scope contract](../scope-contract.md), [project policy contract](../project-policy-contract.md), [ADR 0006: Session contribution and content-addressed object store](0006-session-contribution-and-object-store.md), [ADR 0007: Session-start evaluation snapshot](0007-session-start-evaluation-snapshot.md); `packages/session-format/src/authority-digest.ts`, `packages/session-format/src/domain-digest.ts`

## Context

0.9.0 records what a session was authorized to change, and binds expansions of
that authority into a chain. Four things in that chain are content-addressed: a
scope contract, a scope proposal, a resolved project policy, and each expansion
event.

Those digests are written by 0.9.0 and **read by 1.0.0**, which freezes the
compatibility contract. A construction decided casually now and reinterpreted
later would force 1.0.0 to reinterpret historical 0.9.0 authority records, which
is exactly the migration the versioned-artifact discipline exists to avoid. So
the construction is settled while it is still cheap, with fixed vectors.

0.8.0 already established the primitive. `deriveChangeGroupId` and
`deriveFindingId` each hash a versioned domain tag followed by NUL-separated
parts, and 0.9.0 step 0A extracted that into `domainSeparatedDigest` without
changing a byte, proven against the shipped `cg_` and `fnd_` vectors.

**That primitive is not sufficient on its own for authority records, and the
reason is specific.** Its inputs were session ids, rule ids and serialized path
arrays, none of which can contain a NUL or imitate a separator. The 0.9.0
records carry **user-controlled free text**: a request `reason`, a proposal
source id, a glob pattern. A raw string placed between NUL separators is
therefore no longer unambiguous, and delimiter-like content could imitate a part
boundary or a label.

## Decision

Six rules, all enforced by test rather than by convention.

### 1. Every part is a label plus a JSON-encoded value

```
framedPart("reason", "a\u0000b")  ->  'reason:"a\u0000b"'
```

`JSON.stringify` escapes control characters, NUL included, and quotes the value,
so no value can forge a label, a colon, or a separator. The label is a fixed
internal literal at every call site and is never user-controlled; a test asserts
every label is lowercase ASCII with dots and underscores only, which is what
keeps that claim true as call sites are added.

### 2. Objects are never stringified

`JSON.stringify` key order is insertion order. Zod rebuilds a parsed object in
schema-declaration order, so stringifying one would work today and would make a
digest that 1.0.0 freezes depend on the declaration order of a schema. A nested
shape is instead either flattened into labelled primitive parts, or folded in as
its own nested digest, which is a primitive.

### 3. UTF-8, with no Unicode normalization

Two visually identical paths in NFC and NFD produce **different** digests. This
is deliberate, and it has a cost worth stating: macOS hands out NFD, so the same
repository path can be spelled two ways across platforms.

Normalizing was rejected because the digest would then not match the bytes git
recorded, and the authority record would describe a path the restore layer does
not address. Pinned by a vector that asserts the two forms differ, plus a second
assertion that the two fixtures really are the same visual string, so the first
cannot pass by comparing two unrelated values.

### 4. `null` means absent

No field in these schemas may legitimately be null, so mapping an absent
optional to `null` is unambiguous. Tested against the empty string and the empty
array, both of which must differ from absent.

### 5. Domain separation, including between identical shapes

Five domains at version 1:

```
viberevert-scope-contract-v1     viberevert-project-policy-v1
viberevert-effective-scope-v1    viberevert-authority-snapshot-v1
viberevert-expansion-event-v1
```

> **Corrected 2026-12-02 (0.9.0, dependency-axis removal).** Every fixed vector
> in `authority-digest.test.ts` was recomputed when the dependency authority
> axis was removed, and unlike the step 6 and step 7 recomputations there was NO
> unchanged control digest: `scopeContractParts` emitted both `dependencies.*`
> parts UNCONDITIONALLY, as `null` when absent, and `projectPolicyParts` emitted
> one `adds_dependency` part per rule, so the scope, effective-scope, policy,
> initial-authority and expansion-event digests all moved. The substitute
> control is structural and asserted in that file: `scopeContractParts` went
> from 9 parts to 7, `projectPolicyParts` from 30 to 28 over two rules, and no
> remaining part names a dependency. `SCOPE_CONTRACT_COVERAGE.covered_keys`
> dropped to `["limits", "paths"]`.

> **Corrected 2026-12-01 (0.9.0 step 7).** This ADR originally listed six
> domains, including `viberevert-scope-proposal-v1`. That domain existed only to
> digest a `ScopeProposal` for `ScopeAcceptance.proposal_digest` to reference.
> Step 7 removed both proposal acceptance arms as unsound, so nothing produces a
> proposal and nothing references its digest, and the domain was deleted rather
> than kept as vocabulary with no producer. `initialAuthorityDigest` shrank from
> ten parts to five in the same change, for the same reason: five of its parts
> could only ever be `null`. The four remaining domains' digests were verified
> byte-identical across that commit. See
> [ADR 0010](0010-project-policy-input-and-limits.md) for the policy surface and
> `docs/scope-contract.md` for why a change-predicate rule cannot accept a
> proposed contract.

`scope-contract` and `effective-scope` cover **identical shapes** and are still
separate domains. That is the point of domain separation rather than an
oversight: a declared initial scope presented as a derived effective scope would
be a replay into the wrong position, so the two must differ over identical
bytes.

### 6. The initial authority digest is derived, covers the session id, and is never stored

`initialAuthorityDigest(sessionId, snapshot)` is a function, not a field.

A digest stored inside the object it covers is self-referential: either it is
excluded from its own coverage, in which case the record can be edited around
it, or it cannot be computed at all. Deriving it avoids the question.

It covers `session_id`, which is **not a key of the snapshot**. That is why the
declared coverage carries an `external_inputs` list beside its covered keys:
without it, the bidirectional coverage test would either fail on a legitimate
input or have to be weakened into something that proves nothing. The consequence
is the reason for the choice: two sessions with byte-identical authority produce
different digests, so an expansion event cannot be replayed from one session into
another even when both were authorized identically.

## Consequences

- **Coverage is machine-checked in both directions.** Each domain declares its
  covered keys and its external inputs, and a test compares them against key
  lists derived from the schemas themselves. A field added without coverage
  fails the build rather than falling silently outside the authority binding.
- **Every covered field is exercised.** Coverage declared but never tested would
  be a claim nobody checked, so each contract field has a case that mutates it
  alone and asserts the digest moves.
- **0A's primitive is unchanged.** `domainSeparatedDigest` keeps its exact bytes
  and its shipped vectors. Framing is caller-side discipline, which that
  module's header anticipated when it stated it would not canonicalize for you.
- **A construction change is loud.** The version lives inside the hashed domain
  tag, so bumping it changes every digest in that domain. That is intended: a
  construction change must not produce values that look like the old ones.
- **The vocabulary these digests cover is provisional during the 0.9 beta
  series.** The construction above is not. A vocabulary revision changes which
  fields are covered and therefore the digest values, and it bumps every
  affected persisted artifact family with an any-version reader and a migration
  note, possibly more than one constant at once. The framing, domain separation
  and coverage rules are expected to survive that revision unchanged.

## Alternatives rejected

**Canonical JSON over the whole record.** Covers new fields automatically, which
is its real attraction. Rejected because it makes the digest depend on a
key-ordering function, and a 1.0.0-frozen digest should not depend on one. The
declared-coverage test recovers the automatic-detection property without the
dependency: a new field fails the build instead of being silently hashed.

**Length-prefixing instead of JSON encoding.** Equally unambiguous and slightly
cheaper. Rejected because a JSON-framed part is readable in a debugger and in a
test failure message, and because the repository already uses JSON serialization
in `deriveChangeGroupId`, so this adds no new mechanism.

**Normalizing Unicode to NFC before hashing.** Rejected under rule 3 above.

**One domain for every authority digest.** Rejected under rule 5 above.
