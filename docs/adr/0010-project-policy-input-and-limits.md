# ADR 0010: The written project-policy surface, its glob grammar, and its limits

- **Status:** Accepted
- **Date:** 2026-12-01
- **Milestone:** 0.9.0 step 6
- **Supersedes:** nothing
- **Related:** ADR 0009 (authority digest construction), `docs/project-policy-contract.md`, `docs/scope-contract.md`

## Context

0.9.0 introduces project policy: declarative rules describing what a session is
permitted to change. The resolved, persisted form landed in step 0B. This
decision covers the form a human writes, the glob language it accepts, and the
bounds on what one configuration file may ask for.

Three constraints shaped it.

The roadmap reserved `config.policies` for the rule surface. That key is a list
of strings, documented as parsed with no runtime effect.

The resolved schemas require sorted arrays and a rule list sorted by `rule_id`,
because that is what makes the policy digest canonical.

Nothing in the repository had ever parsed untrusted policy configuration, so no
limit existed and none had been measured.

## Decision

### 1. A new key, `project_policy`. `policies` is kept and deprecated

`policies` is **not** retyped. It has no readers, which is what made retyping
look free, but it had five **writers**: the laravel, lovable, nextjs, python and
rails `init` profiles all emitted `policies: [basic/web-app, ...]`. `ConfigSchema`
is strict and `loadConfig` throws on a type mismatch, so retyping would have made
`viberevert init --profile nextjs` write a file VibeRevert then refuses to load,
and would have broken every project initialized from a framework profile on
upgrade.

So:

- `project_policy` carries the real surface.
- `policies` stays accepted and inert for all of 0.9, with its documentation
  corrected to say it was **never enforced by any release** rather than that it
  has no effect "in this beta".
- The profiles stop writing it, so the population carrying it stops growing.
- A deprecation diagnostic, code `CONFIG_DEPRECATED_POLICIES`, fires while it is
  present and non-empty, because those `basic/*` values read as though a policy
  pack were in force.
- Removal requires an explicitly breaking release or an automatic config
  migration that rewrites the file. A later absence of writers does not help:
  the files already on disk never shrink on their own.

A new invariant asserts every `init` profile's output parses under
`ConfigSchema`. Nothing had ever done that, so the retype would have shipped
with every existing golden still matching its own template.

### 2. The input form is a separate vocabulary from the resolved form

Three spellings differ: `when` for `predicate`, and `protected_paths` with
`group` for `protected_path_groups` with `group_id`. `predicate` is jargon in a
configuration file.

Input is **author-ordered**; the resolver sorts. Requiring sorted input would be
hostile for no gain.

Duplicates are **refused, not deduped**. A duplicate is a typo, and only the
author knows which of the two they meant.

`id` is **required**. `provenance.rule_id` has to survive across versions so a
decision recorded today still names its rule tomorrow, and an index-derived id
renumbers the moment a rule is inserted.

The translation is not a thing to remember: `INPUT_TO_RESOLVED_CLASSIFICATION`
classifies all 15 input paths and all 19 resolved paths into five treatments
(direct, renamed, folded into provenance, resolver owned, intentionally
unavailable), and its test derives both key sets by walking the two schemas and
asserts each appears exactly once.

### 3. `risk_categories` gets no input spelling in step 6

It exists in the resolved predicate as a free string list. The category registry
that could validate a name lives in `@viberevert/checks`, which sits above
`@viberevert/core` in the dependency order, so a typo could not be refused at
parse time.

A predicate key where a typo silently matches nothing is the exact defect
`0.8.0-beta.2` shipped with `--risk` and `--finding`: accepted, documented, and
unable to fire. The key waits for step 8, which owns the registry. A test asserts
the step 6 resolver never emits the field, so it cannot be half-wired.

`risk_at_or_above` is exposed now because `RiskLevelSchema` is a closed enum.

### 4. The glob language is decided, and every refusal was measured

Supported: literal path segments, `*`, `**`, `?`, and `[...]` character classes
that are closed. Refused outside a character class: `(`, `)`, `{`, `}`. Refused:
a `[` that is never closed.

Measured against picomatch 4.0.4 under the locked options:

| Pattern | Against | Result |
|---|---|---|
| `app/(marketing)/**` | `app/(marketing)/page.tsx` | **no match** |
| `app/(marketing)/page.tsx` | `app/marketing/page.tsx` | **MATCH** |
| `app/[(]marketing[)]/**` | `app/(marketing)/page.tsx` | MATCH |
| `app/[(]marketing[)]/**` | `app/marketing/page.tsx` | no match |
| `a\|b` | `a` / `a\|b` | no / MATCH |
| `src/x)y` | `src/x)y` | MATCH |

A bare `(` is not a literal parenthesis to the matcher: it opens a regex group.
The globbed form a Next.js author would actually write therefore matches
**nothing**, and the exact form **over-matches**, treating a path nobody declared
as within scope. In a scope contract that second failure is authorization
widening, which is the wrong direction to fail, so accepting bare parentheses was
rejected even though one spelling appears to work.

The intentional spelling for a literal parenthesis is the character class, and it
is correct in both directions. A Next.js route group is `app/[(]marketing[)]/**`,
and a wildcard one is `app/[(]*[)]/**`. The refusal message names the escape.

A bare `|` and a lone `)` are measurably literal. `|` is accepted. `)` and `}`
are refused anyway, so the grammar is one symmetric rule rather than a spelling
that half works and invites reliance on a picomatch accident.

Refusing `(` outside a class kills every extglob introducer, `?(`, `*(`, `+(`,
`@(` and `!(`, with one check instead of five. Refusing `{` kills brace
expansion, which is what makes a total-pattern budget mean anything: one declared
pattern could otherwise compile to many.

**The class scan can only over-refuse, and that is proven rather than hoped.** It
enters a class on `[` and leaves on the first `]`. picomatch treats `[]]` as a
class containing `]`, so picomatch's class is always a superset of this one and
never a subset. Every character the scan judges to be inside a class is inside
for picomatch too, so the only possible divergence is refusing something
picomatch would have accepted.

### 5. One matcher, with the option set beside the grammar

`SCOPE_MATCH_OPTIONS` lives in `scope-contract.ts`, beside the grammar it
implements, because the two are one decision: `nonegate: true` is why a leading
`!` is refused and `posixSlashes: true` is why a backslash is. That module gains
no picomatch dependency; the value is a plain object.

`compileScopePatterns` returns a **checked result and never throws**, and it
**enforces the public grammar**, so it is not an escape hatch: a producer cannot
reach a compiled matcher with a pattern the schema refuses.

An AST invariant discovers every picomatch call site rather than listing known
copies, and it corrected two counts in the process. The true inventory is five
named declarations, two inline literals at call sites, and one approved
divergence (`git/rollback-exclude.ts`, `{ nonegate: true }` only, under D3). A
text search had missed `checks/src/detectors/test-gap.ts` because the search
excluded paths matching "test" and the file is named `test-gap.ts`.

### 6. Every limit is a schema refinement

| Limit | Value |
|---|---:|
| `MAX_POLICY_RULES` | 200 |
| `MAX_PROTECTED_PATH_GROUPS` | 50 |
| `MAX_PATTERNS_PER_LIST` | 100 |
| `MAX_SCOPE_PATTERN_LENGTH` | 256 |
| `MAX_SCOPE_PATTERN_SEGMENTS` | 32 |
| `MAX_GLOBSTARS_PER_PATTERN` | 4 |
| `MAX_TOTAL_SCOPE_PATTERNS` | 2000 |

They are refinements on the input schema, not resolver checks. `loadConfig`
already throws `ConfigValidationError` on a schema violation, so a limit breach
fails closed through the path that exists, with no second error type and no
second place for the two to disagree. Together with group-reference integrity
also being a refinement, **the resolver becomes total**: given a valid input it
cannot fail, which it asserts by parsing its own output through
`ResolvedProjectPolicySchema`.

**The limits interact, and `MAX_TOTAL_SCOPE_PATTERNS` binds first.** 50 groups at
100 patterns each is 5000, so the per-list and per-group maxima cannot both be
reached. That is intended: the total is the compiled-matcher budget and the
others are per-item sanity bounds.

**One measurement, taken at the limits.** A policy with 200 rules, 10 groups and
exactly 2000 patterns, on the development machine:

```
validate (parse, incl. trial-compiling all 2000 patterns) : 28.2 ms
resolve                                                   :  6.8 ms
compile 210 matchers                                      : 18.9 ms
TOTAL                                                     : 53.9 ms
```

Recorded here rather than asserted as a test, because a wall-clock assertion in
CI is a flake generator. The test asserts only the deterministic compiled-matcher
count.

**These limits are not a claim of ReDoS immunity.** picomatch's worst case has
not been measured and nothing here should be read as bounding it. They bound the
work one configuration file can ask for and keep a refusal readable.

### 7. First match wins

Precedence is `priority` ascending then `rule_id` ascending, and the first
matching rule wins. Not most-restrictive-wins, which would make `priority`
decorative and make a narrow allowance inside a broad denial inexpressible.

Storage order and precedence order are **different**: storage is `rule_id` order
so the digest is canonical, and precedence is derived by a comparator and never
read off the array.

Semantic redundancy is **reported, not refused**. `explainResolvedPolicy` flags an
earlier rule with the same predicate and the same decision as redundant, one with
a different decision as conflicting, and anything after an earlier `match_all`
rule as unreachable. The three are independent, because a rule can be both. None
is a refusal: a deliberately staged catch-all is legitimate, and refusing
redundancy would block a temporary override.

Predicate equality is an explicit 8-slot canonical tuple compared slot by slot,
never `JSON.stringify`, because object key order would make equality depend on
construction order and a stringified comparison cannot distinguish a present
`false` from an absent field.

### 8. `policies-basic` stays a stub, and 0.9 ships no built-in rule set

An earlier plan had `@viberevert/policies-basic` become the built-in rule set.
Three reasons it does not.

It is pinned private at `0.0.0` by `architectural-invariants.test.ts` and by
`release.yml`'s `privateStubs` list, so publishing it means an eleventh publish
target across `release-targets.json`, six `release.yml` arrays, the release
evidence pipeline and the npm verification count.

Its own README defers public release to a separate milestone.

And the concept conflicts with two locked decisions. A rule set applying by
default contradicts the zero-configuration guarantee, which says that with no
scope and no policy **no scope decision is invented**. A rule set applying only
when named is the named-pack plugin model that is explicitly out of scope before
1.0. There is no third shape.

The eight representative policies release gate 12 requires are committed as test
fixtures and documentation examples, parsed as whole `.viberevert.yml` files
through `ConfigSchema` rather than as fragments through the sub-schema, because
`0.8.0-beta.2` shipped a defect whose root cause was a consumer proven against a
synthetic artifact it built itself.

### 9. The deprecation diagnostic is on stderr, and stdout is untouched

`doctor`, the session-start boundaries of `start`, `run`, `shell` and
`shell --pty`, and standalone `check` all emit it. Human output gets a sentence,
structured output gets the stable code with a one-line message, and both go to
stderr.

Three properties hold and are asserted by driving a real command end to end: the
exit code is unchanged, **stdout is byte-for-byte unchanged**, and the code
appears on stderr. The second is what let this land on six commands without a
single stdout golden being regenerated. An earlier draft added a count to
`doctor`'s Config line and was reverted for exactly that reason.

It is deliberately **not** a field in `check --json`. That would change the report
wrapper's machine contract, which belongs to the reporting step and would pull a
schema version with it.

`shell --pty` is included even though it shares the `shell` name with a separate
implementation file, because a warning visible in one shell mode and hidden in
the other is worse than not warning. Its session port returns the copy rather
than writing it, per that module's existing contract, and the runner writes it.

**Once per invocation is structural, not a latch.** `configDeprecations` and
`renderConfigDeprecation` are reachable only from `src/commands/` and from the
single presenter, asserted by an architectural invariant. An operation never
emits, which is what makes composition safe: `run` performs a session start and a
check internally, and only the `run` command emits.

`check` emits only on the live-config path. The session-bound path provably never
opens `.viberevert.yml`, which is the property the authority-source invariant
rests on, so an unconditional load there would have broken the invariant this
release exists to prove. A session-bound check is judged against its snapshot, so
warning about today's file would point at something with no bearing on the result.

## Amended 2026-12-02: the dependency axis is removed

`adds_dependency` was listed above as one of the seven exposed predicate
fields. It is **gone**, together with the scope contract's
`dependencies.additions` and `dependencies.addition_allowlist` and the
`dependency.addition_allowed` / `dependency.addition_denied` reason codes.

The evidence they required does not exist in machine-readable form. A package
name survives only inside a finding's evidence `detail` string as display
prose, **and that list is capped**, with the remainder summarized as a count.
An allowlist needs the complete set of added packages, so parsing the prose
could not have made it sound either.

Shipping them would have repeated the `0.8.0-beta.2` defect: declarable,
documented, unable to fire. They were deleted rather than marked permanently
not-evaluable, which is the same ruling step 7 applied to the proposal
acceptance arms.

So the input predicate surface is now **six** fields, not seven, and
`risk_categories` remains the one resolved field with no input spelling.
Restoring the dependency axis requires complete structured evidence and the
artifact version bumps that implies.

## Consequences

Two configuration keys coexist through 0.9, one of them inert and documented as
never enforced.

The config-docs walker now descends into object arrays, which also exposed
`verify.commands`: it was one documented leaf and becomes `verify.commands[]`
with `command` and `args` beneath it. The documented surface moves from 23 leaf
keys and 7 containers to 36 and 12.

The pattern grammar is narrower than picomatch's. A project needing brace
expansion or extglobs must enumerate patterns instead. That is reversible before
the 1.0 freeze; accepting them would not be.

A literal parenthesis requires an escape a user would not guess. The refusal
message teaches it, `docs/config.md` shows it, and one of the eight fixtures is a
Next.js project written that way.

Nothing evaluates policy yet. A policy declared today is validated, resolved and
explainable, and alters no command's outcome until the evaluator arrives.
