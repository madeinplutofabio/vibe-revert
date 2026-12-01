# Configuration

VibeRevert reads `.viberevert.yml` from the repository root. `viberevert init`
scaffolds one; you can also edit it by hand.

## Validation

- The file is validated **strictly**: unknown or misspelled keys are rejected, not ignored.
- `version` is required and must be `1`.
- Risk levels are `low`, `medium`, `high`, or `critical`.
- Loading fails with a clear error if the file is missing, is not valid YAML, or violates the schema.

## Key reference

Keys fall into three groups: a schema/compatibility discriminator, runtime-consumed
controls, and metadata/reserved keys that are parsed and validated but do not
currently alter command behavior. `viberevert init` writes a starter config; a few
profile-written values differ from the default applied when a key is omitted (noted below).

### Schema and compatibility

| Key | Type | Default | Notes |
|---|---|---|---|
| `version` | literal `1` | required | Config format version. Only `1` is accepted; omitting it or using another value makes the file invalid. |

### Risk thresholds

| Key | Type | Default | Notes |
|---|---|---|---|
| `risk.block_on` | `low` / `medium` / `high` / `critical` | `critical` | `check` exits non-zero when any finding is at or above this level. |
| `risk.warn_on` | `low` / `medium` / `high` / `critical` | `medium` | Default display threshold; does not affect the exit code. |

### Frameworks

| Key | Type | Default | Notes |
|---|---|---|---|
| `frameworks` | list of strings | auto-detected | When omitted or empty, VibeRevert detects frameworks from repository file signatures. |

### Checks

Each key toggles one risk detector. When a key is omitted the detector runs (default `true`).

| Key | Type | Default | Notes |
|---|---|---|---|
| `checks.secrets` | boolean | `true` | Secret-material detection. |
| `checks.dependencies` | boolean | `true` | Dependency-change detection. |
| `checks.migrations` | boolean | `true` | Database-migration detection. |
| `checks.auth` | boolean | `true` | Auth-related change detection. |
| `checks.payments` | boolean | `true` | Payment-related change detection. |
| `checks.infra` | boolean | `true` | Infrastructure/config change detection. |
| `checks.tests` | boolean | `true` | Test-coverage-gap detection. |
| `checks.scope_expansion` | boolean | `true` | Scope-expansion detection. Note: the built-in framework profiles write `false` here even though the omission default is `true`. |

### Command guards

Guards apply to the command you pass to `viberevert run` and to each command you
enter in `viberevert shell`; commands those processes then spawn internally are
not matched. Entries are **literal strings** (not globs or regexes), compared
case-sensitively; an entry matches by exact equality or as a whitespace-bounded
prefix of the invocation (`rm -rf /` matches `rm -rf / --no-preserve-root` but not
`rm -rf /x`). `guard` is checked before `require_confirm`.

| Key | Type | Default | Notes |
|---|---|---|---|
| `commands.guard` | list of strings | `[]` | Literal command strings refused before execution. |
| `commands.require_confirm` | list of strings | `[]` | Literal command strings that require interactive confirmation before execution. |

### Rollback

| Key | Type | Default | Notes |
|---|---|---|---|
| `rollback.exclude` | list of strings | `[]` (nothing excluded) | Glob patterns excluded from checkpoint capture and rollback scope, on the **untracked surface only**. A tracked path matching a pattern is still captured and still restored. Selective rollback reads this from the session-start snapshot, not live config. |
| `rollback.enabled` | boolean | none | Reserved: parsed and validated but does not currently alter command behavior. |
| `rollback.include_untracked` | boolean | none | Reserved: parsed and validated but does not currently alter command behavior. |

### Project verification

Verification commands are a separate policy domain from `commands.guard` and
`commands.require_confirm`. Those govern what an *agent* invocation is allowed
to execute; `verify.commands` describes project checks VibeRevert runs to
verify a recovery.

**Where these execute, exactly.** They run in one place and one place only: a
**selective rollback apply**, meaning `viberevert rollback <session> <selector>
--apply`. Within that invocation they run after the transplant completes and
only if it verified clean, and a second integrity comparison runs afterwards to
detect a command that mutated the project it was asked to check.

They do NOT execute on any other path. Whole-session rollback (no selector)
never runs them, in either mode. A selective **dry run** never runs them. Nor
does `check`, `end`, `run`, or `shell`.

**The values used are the session's, not today's.** Selective rollback reads
`verify.commands` from the evaluation snapshot captured when `viberevert start`
ran, never from live config. `.viberevert.yml` is a file an agent can rewrite
during its own session, so trusting live config would let an agent choose the
command that executes at the moment a human tries to recover.

Each entry uses an argv-structured command object rather than a single shell
command string: `command` identifies the executable and `args` contains its
arguments. This keeps tokenization and shell interpretation out of the config:

```yaml
verify:
  commands:
    - command: pnpm
      args:
        - typecheck
    - command: pnpm
      args:
        - test
```

`command` must be non-blank. `args` is required and may be empty (`args: []`),
and an individual argument may be an empty string. Entries are preserved in
the order written, and duplicates are permitted.

| Key | Type | Default | Notes |
|---|---|---|---|
| `verify.commands[].command` | string | none | The executable. Must be non-blank. |
| `verify.commands[].args` | list of strings | none | Required, and may be empty (`args: []`). An individual argument may be an empty string. |

Entries run in the order written, stopping at the first that does not pass, and
duplicates are permitted. Executed by a selective rollback apply only, from the
session-start snapshot, as described above.

### Session scope

What a session is **authorized to change**. Parsed, validated and **bound into
the session record at `viberevert start`**; nothing evaluates it against your
changes yet, so declaring it today records the envelope and does not alter any
command's outcome.

Omitting `session_scope` is fully supported and is the default. A project that
declares no scope runs, inspects and recovers exactly as before.

```yaml
session_scope:
  paths:
    allowed:
      - src/**
      - db/migrations/**
    protected:
      - .env
      - .github/workflows/**
  limits:
    max_files: 40
    max_deletions: 0
  dependencies:
    additions: denied
    addition_allowlist:
      - "@sentry/node"
```

**Why a config key and not a flag.** The envelope is bound at session start and
frozen there, so an edit made during the session cannot change what that session
is judged against. That freeze is the per-session binding, and it is what makes
the record resistant to configuration drift. A per-invocation flag would be
retyped at every `start`.

**What it records, and what it does not.** A scope arriving through this key is
recorded as `user_declared`, which claims only that the contract came through
your project's own configuration rather than as an agent proposal. It is **not
proof a human authored it**: an agent with write access can edit this file
before `start`. There is deliberately no agent-proposal surface at all.

**An empty `allowed` list is not the same as omitting the scope.** An empty
positive envelope declares that none was given, so a path matching nothing is
classified `unclassified` rather than `outside_scope`. Omitting `session_scope`
is the only way to say "no scope".

Patterns use the same language as [project policy](#project-policy), including
the character-class rule for parentheses and braces, and the same per-list cap
of 100.

| Key | Type | Default | Notes |
|---|---|---|---|
| `session_scope.paths.allowed` | list of strings | `[]` | The positive envelope. Empty declares that none was given. |
| `session_scope.paths.denied` | list of strings | `[]` | Explicitly out of scope. Beats `allowed`. |
| `session_scope.paths.protected` | list of strings | `[]` | Protected. Beats both of the above. |
| `session_scope.limits.max_files` | integer | none | Maximum changed files. Must be positive. |
| `session_scope.limits.max_change_groups` | integer | none | Maximum distinct change groups. Must be positive. |
| `session_scope.limits.max_deletions` | integer | none | Maximum deletions. `0` is meaningful, so this may be zero. |
| `session_scope.limits.deletion_denied` | list of strings | none | Paths that may be modified but never deleted. Non-empty when present. |
| `session_scope.dependencies.additions` | `allowed` \| `denied` | none | Whether the session may add dependencies. Required when a `dependencies` block is present. |
| `session_scope.dependencies.addition_allowlist` | list of strings | none | Package names permitted even when `additions` is `denied`. Refused when `additions` is `allowed`, where it would express nothing. |

A `session_scope` block must declare at least one pattern, one limit or a
dependency constraint. One that declares nothing is refused rather than treated
as no scope.

### Project policy

Declarative rules describing what a session is permitted to change. Parsed,
validated and resolved; **nothing evaluates them yet**. The evaluator that turns
a resolved rule into a decision about a change arrives later in 0.9, so a policy
declared today is checked for correctness and reported by policy introspection,
and it does not yet alter any command's outcome.

Omitting `project_policy` entirely is fully supported and is the default. A
project that declares no policy runs, inspects and recovers exactly as before.

```yaml
project_policy:
  protected_paths:
    - group: secrets
      patterns:
        - .env
        - .env.*
        - "**/*.pem"
  rules:
    - id: deny-secret-writes
      priority: 10
      when:
        protected_groups:
          - secrets
      decision: DENY
    - id: approve-migrations
      when:
        change_types:
          - added
        paths:
          - db/migrations/**
      decision: REQUIRE_APPROVAL
    - id: baseline
      priority: 900
      when:
        match_all: true
      decision: ALLOW
```

**Rule order is `priority` ascending, ties broken by `id` ascending, and the
first matching rule wins.** Order in the file never decides anything. First match
wins rather than most-restrictive-wins so that a narrow allowance inside a broad
denial is expressible, which is what `priority` is for.

**Identifiers.** `id` and `group` are lowercase ASCII letters, digits and
interior hyphens, at most 64 characters, and may not contain a `.`. The `.` is
reserved because VibeRevert prefixes a namespace when it resolves a policy, so a
rule written as `deny-secret-writes` is recorded as `project.deny-secret-writes`.
That namespace is assigned by VibeRevert and cannot be set from configuration.

**Pattern language.** Patterns are repository-relative globs using literal path
segments, `*`, `**`, `?` and `[...]` character classes. Forward slashes only; no
leading `!`; no trailing slash, so write `src/**` for a directory; no `.` or `..`
segments; not absolute.

Parentheses and braces must be written inside a character class, as `[(]`, `[)]`,
`[{]` and `[}]`. A bare `(` is not a literal parenthesis to the matcher, it opens
a group, which is why it is refused rather than accepted and quietly
misinterpreted. A Next.js route group is therefore written:

```yaml
        paths:
          - app/[(]marketing[)]/**
```

Brace expansion and extended globs are not part of the language.

**Declared limits.** At most 200 rules, 50 protected-path groups, 100 patterns in
any one list, and 2000 patterns in total. One pattern is at most 256 characters,
32 path segments and 4 occurrences of `**`. A policy exceeding any of these is
refused when the config loads, with the limit named.

| Key | Type | Default | Notes |
|---|---|---|---|
| `project_policy.protected_paths[].group` | string | none | Group name, referenced by `when.protected_groups`. Identifier rules above. |
| `project_policy.protected_paths[].patterns` | list of strings | none | Protected patterns. Non-empty, no duplicates. |
| `project_policy.rules[].id` | string | none | Stable rule identity, required. Identifier rules above. |
| `project_policy.rules[].priority` | integer | `100` | Lower wins. Ties break by `id` ascending. |
| `project_policy.rules[].decision` | `ALLOW` \| `WARN` \| `REQUIRE_APPROVAL` \| `DENY` | none | The policy outcome. `DENY` never means a write was prevented; no surface in 0.9 gates a write before it happens. |
| `project_policy.rules[].when.paths` | list of strings | none | Patterns the rule matches. Non-empty, no duplicates. |
| `project_policy.rules[].when.scope_classification` | list of `within_scope` \| `outside_scope` \| `protected` \| `unclassified` | none | How the change stands relative to the session's scope contract. |
| `project_policy.rules[].when.change_types` | list of `added` \| `modified` \| `deleted` \| `renamed` \| `type_changed` | none | Change operations the rule matches. |
| `project_policy.rules[].when.risk_at_or_above` | `low` \| `medium` \| `high` \| `critical` | none | Matches a change whose risk is at or above this level. |
| `project_policy.rules[].when.adds_dependency` | boolean | none | Matches on whether the change adds a dependency. `false` is a declared value, not an absent one. |
| `project_policy.rules[].when.protected_groups` | list of strings | none | Group names declared under `protected_paths`. A reference to an undeclared group is refused. |
| `project_policy.rules[].when.match_all` | literal `true` | none | Matches every change. Exclusive: a rule cannot both match everything and narrow. The only way to write a catch-all, so a rule never matches everything by forgetting a key. |

A `when` block must declare at least one key. An empty one is refused rather
than treated as a catch-all.

### Project metadata

Parsed and validated, but not consumed at runtime in this beta.

| Key | Type | Default | Notes |
|---|---|---|---|
| `project.name` | string | none | Descriptive project name. Required if a `project:` block is present. |
| `project.type` | string | none | Descriptive, free-form string (not an enum). |

### Reserved

These keys are parsed and validated but do not currently alter VibeRevert's command behavior.

| Key | Type | Default | Notes |
|---|---|---|---|
| `profile` | string | none | Records the profile name chosen at `init`; free-form (not an enum). |
| `policies` | list of strings | none | **Deprecated, and never enforced by any release.** Entries under it, including the `basic/*` names written by older `init` profiles, have no effect and never had one. Declare rules under `project_policy` instead and remove this key. Still accepted so that a project initialized by an older `init` keeps loading; `viberevert doctor`, `start`, `run`, `shell` and `check` warn with the code `CONFIG_DEPRECATED_POLICIES` while it is present and non-empty. |
| `llm.enabled` | literal `false` | none | Reserved. The only accepted value is `false`; `true` is invalid. Omitting the field is preferable unless a generated profile includes it. |
