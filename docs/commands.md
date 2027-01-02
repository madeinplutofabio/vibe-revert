# Commands

Every VibeRevert command is invoked as `viberevert <command> [options]`. This
page is the complete command reference and is verified against the CLI's own
definitions by an automated coverage test.

## Getting help

- `viberevert --help` or `viberevert -h` — list every command.
- `viberevert <command> --help` — detailed help for one command.
- `viberevert` with no arguments prints the same general help (exit code 0).

## Setup

### `viberevert init`

Initialize a VibeRevert config and scaffold in this repo.

**Options**

- `--profile <name>` — force a profile: built-in `generic`, `laravel`, `lovable`, `nextjs`, `python`, `rails`; any other name produces a generic-shaped config _(default: auto-detected)_.
- `--force` — overwrite an existing `.viberevert.yml` _(default: off)_.

### `viberevert doctor`

Report VibeRevert environment status (node, pnpm, git, repo, config).

## Sessions

### `viberevert start`

Begin a new session, capturing the pre-session checkpoint.

**Options**

- `--task <text>` — optional description of what this session will do.

### `viberevert run`

Run a command inside a VibeRevert session (guarded wrapper).

**Arguments**

- `<arg> ...` — the command and its arguments to run (required).

**Options**

- `--task <text>` — optional session description.

### `viberevert shell`

Open a guarded command loop inside a VibeRevert session.

**Options**

- `--task <text>` — optional session description.
- `--pty` — **experimental**: transparent Bash PTY with best-effort, prompt-level command interception; nested processes may bypass it _(default: off)_.

### `viberevert end`

End the active session, capturing post-session git status.

### `viberevert sessions`

List sessions, newest first; the active session is shown with status `active`.

**Options**

- `--json` — emit machine-readable JSON to stdout.

## Checkpoints

### `viberevert checkpoint`

Create a standalone checkpoint of the current working tree.

**Options**

- `--name <text>` — human-readable label for this checkpoint.

**Behavior and constraints**

- A checkpoint name that already exists in the repo is rejected.

### `viberevert checkpoints`

List checkpoints, newest first.

**Options**

- `--json` — emit machine-readable JSON to stdout.

## Checking changes

### `viberevert check`

Run risk checks against changes since a base (checkpoint, session, or git ref).

**Options**

- `--since <base>` — base to check against: checkpoint id (`cp_X`), checkpoint name, session id (`sess_X`), or a git ref.
- `--staged` — scope the diff to staged changes only _(default: off)_.
- `--threshold <level>` — output filter: only show findings at or above `low|medium|high|critical`.
- `--task <text>` — override the task string.
- `--json` — emit the report as JSON to stdout _(default: human-readable)_.

**Behavior and constraints**

- `--threshold` filters displayed findings only; it does **not** affect the exit code.

### `viberevert report`

Render a previously-captured check report.

**Options**

- `--session <id>` — render the report for a session.
- `--report <path>` — render a specific report file.
- `--threshold <level>` — output filter for displayed findings.
- `--json` — render as JSON.
- `--markdown` — render as Markdown.

**Behavior and constraints**

- `--session` and `--report` select the source and are mutually exclusive; `--json` and `--markdown` select the format and are mutually exclusive.
- `--threshold` filters the rendered view only; it does not mutate the persisted report.

### `viberevert prompt-fix`

Render a deterministic fix-prompt from a persisted risk report. The rendered
prompt is byte-identical between stdout and the persisted `fix-prompt.txt`,
begins with a fixed prompt-injection-defense preamble, and renders
repository-controlled fields (titles, messages, ids) in block form so they
cannot inject prompt-section headers.

**Options**

- `--session <id>` — source the report from a session.
- `--report <path>` — source a specific report file.

**Behavior and constraints**

- `--session` and `--report` are mutually exclusive.

## Rollback

### `viberevert rollback`

Restore a session's pre-session captured state, in whole or in part (dry-run by
default). See the [rollback contract](rollback-contract.md) for current
guarantees and limitations.

**Arguments**

- `<session>` — the session id to roll back (required).

**Options**

- `--only` — restore only change groups matching this path glob; repeatable (union).
- `--except` — exclude change groups matching this path glob; repeatable (union), subtracted last.
- `--finding` — restore the change groups a finding applies to; repeatable (union).
- `--risk` — restore change groups at or above this risk level (`low`, `medium`, `high`, `critical`).
- `--apply` — actually apply the rollback (mutates the working tree); omitted, it is a dry-run _(default: dry-run)_.
- `--force` — bypass a subset of pre-rollback safety checks; requires `--apply` _(default: off)_.
- `--json` — render the result as JSON.
- `--markdown` — render the result as Markdown.

**Behavior and constraints**

- `--force` bypasses only the HEAD-mismatch, un-ended-session, and dirty-working-tree checks. It never bypasses the active-session or already-applied guards.
- `--json` and `--markdown` are mutually exclusive.
- With no selector, this restores the whole session exactly as it always has. Supplying any selector, including `--except` on its own, restores only the change groups it resolves to and leaves every other managed path untouched.
- `--only` and `--except` match a renamed file through its whole alias set, so `--only 'payments/**'` still matches a file renamed out of `payments/`.
- `--risk` is an at-or-above threshold, so `--risk high` covers high and critical. A change group no finding touches has no risk and is not selected at any threshold.
- Different positive selector families intersect: `--only 'payments/**' --risk critical` means critical changes inside `payments/`, not payments plus unrelated critical files.
- Exclusion is group-atomic: excluding any path in a rename group excludes the whole group.
- `--finding` takes full finding ids as printed by `viberevert check --since <session> --json`; short prefixes are not accepted yet.
- Selective rollback requires the session's durable contribution. Sessions ended before 0.8.0 do not have one, and it refuses rather than guessing.

## Scope expansion

A session's scope is recorded when it starts and is never reread from live
configuration. These three commands are how it is widened, and every widening is
a persisted record rather than an edit: a request, a decision, and the
application of that decision. See the [scope contract](scope-contract.md).

Nothing here prevents anything. A decision is recorded authority, and a later
`viberevert check` is what evaluates a session's changes against it.

### `viberevert scope show`

Show a session's authority state: whether its expansion chain is coherent, the
effective scope in force, pending requests with their digests, decisions
awaiting application, applied expansions, and contribution-bound waivers.

**Options**

- `--session <id>`: the session to inspect (required).
- `--json`: emit machine-readable JSON to stdout.

**Behavior and constraints**

- This is how a lost request digest is recovered, which is why `scope decide` can require one.
- Read-only. It takes no lock, and re-reads the chain head before and after assembling the view; if the chain changed in between it refuses rather than printing a view that was never simultaneously true.
- An incoherent chain is reported with its reason and sequence, and exits non-zero. Nothing is deleted: an existing report is left byte-identical and marked unusable.

### `viberevert scope request`

Record a request to widen a session's declared scope. A request authorizes
nothing on its own.

**Options**

- `--session <id>`: the session to request against (required).
- `--allow <pattern>`: pattern to add to `paths.allowed`; repeatable.
- `--max-files <n>`: raise or lift the `max_files` budget.
- `--max-change-groups <n>`: raise or lift the `max_change_groups` budget.
- `--max-deletions <n>`: raise or lift the `max_deletions` budget.
- `--reason <text>`: free text recorded for display only; never a policy input.
- `--json`: emit machine-readable JSON to stdout.

**Behavior and constraints**

- The flags express a delta. The recorded request carries the complete proposed contract, resolved against the effective scope in force.
- Only a widening is accepted: patterns may be added to `paths.allowed`, and a numeric budget may be raised or lifted entirely.
- `paths.denied`, `paths.protected` and `limits.deletion_denied` cannot be relaxed by any expansion. They are prohibitions rather than budgets, so a denied, protected or deletion-denied violation has no expansion route at all; change `.viberevert.yml` and start a new session instead.
- A proposal identical to the effective scope is refused: an expansion must expand something.
- A newly added pattern is never claimed to be non-redundant. Adding `src/a/**` beside an existing `src/**` is accepted, because an added pattern cannot narrow anything.
- A session with no declared scope is refused. An expansion widens a declared envelope, and there is nothing to widen.

### `viberevert scope decide`

Allow or deny a recorded request, and apply it when permitted.

**Options**

- `--session <id>`: the session the request belongs to (required).
- `--request <digest>`: the request digest, from `scope request` or `scope show` (required).
- `--allow`: permit the request.
- `--deny`: refuse the request.
- `--report <report_id>`: the report the waiver was granted against; required for an ended session.
- `--group <id>`: change group to waive; repeatable, required for an ended session.
- `--json`: emit machine-readable JSON to stdout.

**Behavior and constraints**

- Exactly one of `--allow` and `--deny` is required.
- The application mode is fixed at decision time and derived from session state, never from a flag. An active session expands the effective scope for the rest of the session; an ended session waives named change groups once.
- A previously recorded active-session decision may complete after the session ends, solely as retry recovery. A new post-end decision cannot expand the session scope.
- A budget can therefore only be widened while a session is active. A post-session budget violation identifies no guilty change group, so it has no waiver route.
- A waiver waives the scope-violation recovery candidate for the named groups. It does not change their classification and does not override a project-policy decision that matched independently.
- A waiver must name the report that identified the groups. That report's exact bytes are preserved in the object store, so the approval evidence stays verifiable after the next `check` overwrites the file on disk.
- Citing a report that is no longer the one on disk is refused rather than silently accepted, because a session's report is overwritten by every later `check`.
- Every named group must violate the effective scope and stop violating the proposed scope. A group the proposal does not cover cannot be waived through it.
- A group an earlier waiver already covers is refused: a one-time allowance is consumed by the record that granted it.
- A decision is final: a request that was already decided is never re-decided with a different verdict. Asking for the opposite verdict is refused as already decided; request a new expansion instead.
- Repeating the SAME verdict is not a refusal. An identical DENY reports the denial already recorded at its sequence and exits 0, and an identical ALLOW either resumes an unapplied decision or reports the completed one as already applied, also exiting 0.
- A completed application with different binding data is a conflict and exits non-zero.
- A crash between the decision and its application leaves a valid partial state. Re-running resumes it from the decision record, without rereading the report and without asking for the groups again.

## Policy

### `viberevert policy explain`

Show the policy that applies now, and what a session is judged by.

**Options**

- `--session <id>`: also show the policy and scope this session is bound to.
- `--strict`: exit non-zero when a project policy has a conflicting or unreachable rule.
- `--json`: emit machine-readable JSON to stdout.

**Behavior and constraints**

- The output is labelled by what each part applies to: the current check policy applies to ad-hoc checks now and to future sessions; the current project policy applies to future sessions; a session's own sections apply to that session.
- **Live configuration cannot change any session section.** Only a recorded expansion can change a session's effective scope, and only within that session's own chain. The session sections are therefore config-isolated rather than frozen.
- A session's check policy is the snapshot stored at `start`, which is what a session-bound `check` consumes. A session that records none says so; the live values are never presented as that session's own.
- A session's declared scope and its current effective scope are shown separately, because an applied expansion moves the second and not the first.
- An expansion chain that does not fold makes only the effective scope unusable. The bound project policy and the initial declaration are still verified facts and are still shown, and the command exits non-zero without changing or deleting anything.
- `--strict` applies per project-policy section and names which one failed. It rejects a conflicting rule, two rules with the same predicate and different decisions, and an unreachable rule, one placed after a catch-all. A redundant rule, same predicate and same decision, is reported as a note and passes: temporary shadowing and kill-switch configurations are legitimate.
- The parser itself stays lenient. `--strict` is an opt-in introspection gate, not a change to what `.viberevert.yml` accepts.
- Naming a session that does not exist refuses. Omitting `--session` shows only the live sections.

### `viberevert policy test`

Ask what the current project policy would decide about a hypothetical change.

**Options**

- `--path <path>`: a path of the hypothetical change group; repeatable for rename aliases.
- `--change-type <type>`: `added`, `deleted`, `modified` or `renamed`; repeatable _(default: modified)_.
- `--risk <value>`: `none`, `low`, `medium`, `high` or `critical`; omitted means the risk is unknown.
- `--json`: emit machine-readable JSON to stdout.

**Behavior and constraints**

- This evaluates against **live** configuration, so it answers what a session started now would be judged by. It says nothing about any existing session; use `policy explain --session` for that.
- It runs the same rule evaluator that decides real sessions. It is not a separate approximation.
- `--path` is repeatable because a real change group holds every alias of a renamed file. A rule matching any one path matches the group.
- Paths are normalised and validated as repository-relative, exactly as a contribution records them. A duplicate path or change type is refused rather than silently ignored.
- Risk has three states. Omitted means **unknown**, and the risk predicates report `not_evaluable` rather than claiming nothing matched. `--risk none` means the finding stream is known and empty. A level means at-or-above.
- The scope classification and any protected-group membership are **derived** from your configuration and the paths. No flag can assert them.
- The result names the **first matched rule** and its decision. When a higher-precedence rule could not be evaluated, the output says that no governing rule is proven rather than presenting the first match as the winner.
- A `not_evaluable` result is a successful answer and exits 0. The decision is never encoded in the exit code; `viberevert check` is what gates.
- With no `project_policy` configured it refuses rather than inventing a decision.

## Git hook

### `viberevert hook install`

Install the viberevert pre-commit hook into `.git/hooks/`.

**Options**

- `--force` — back up an existing non-VibeRevert pre-commit hook before installing _(default: off)_.

**Behavior and constraints**

- If a non-VibeRevert `pre-commit` hook already exists, installation refuses unless `--force` is given, which renames the existing hook to a `pre-commit.viberevert-backup-<UTC>` file first.

### `viberevert hook uninstall`

Remove the viberevert pre-commit hook from `.git/hooks/`.

**Options**

- `--restore` — restore the most recent `pre-commit.viberevert-backup-<UTC>` file _(default: off)_.

## Integrations

### `viberevert install`

Install VibeRevert integrations for one adapter or the safe default set.

**Options**

- `--cursor` — install the Cursor integration.
- `--direct` — install the direct git-hook integration.
- `--husky` — install the Husky integration.
- `--lefthook` — install the Lefthook integration.
- `--claude` — install the Claude Code integration.
- `--github-action` — install the GitHub Action integration.
- `--all` — install the safe default set.
- `--dry-run` — show what would change without writing.
- `--force-reinstall` — reinstall even if already present.
- `--migrate-from-hook-install` — migrate a legacy `hook install` setup (requires `--husky`).

**Behavior and constraints**

- Exactly one selector is required — a single adapter flag or `--all`; combining them, or passing none, is rejected.
- `--all` installs `cursor`, `direct`, `husky`, `lefthook`, and `claude`. The GitHub Action is excluded from `--all` and must be selected explicitly with `--github-action`.

### `viberevert uninstall`

Uninstall VibeRevert integrations for one adapter or the safe default set.

**Options**

- `--cursor` — uninstall the Cursor integration.
- `--direct` — uninstall the direct git-hook integration.
- `--husky` — uninstall the Husky integration.
- `--lefthook` — uninstall the Lefthook integration.
- `--claude` — uninstall the Claude Code integration.
- `--github-action` — uninstall the GitHub Action integration.
- `--all` — uninstall the safe default set.
- `--force` — proceed despite non-matching or modified integration records.

**Behavior and constraints**

- Exactly one selector is required — a single adapter flag or `--all`; combining them, or passing none, is rejected.
- `--all` targets the same set as installation (`cursor`, `direct`, `husky`, `lefthook`, `claude`); the GitHub Action is excluded.

## MCP

### `viberevert mcp`

Model Context Protocol server. This one command has two invocations with
different behaviors.

**Alternate invocations**

- `viberevert mcp serve` — boot the MCP server over stdio.

**Behavior and constraints**

- `viberevert mcp` (without `serve`) prints this help and exits 0, by design.
- `viberevert mcp serve` binds at boot to the repo root discovered from the current working directory, and runs until it is signalled to stop.

## Version

### `viberevert version`

Print the VibeRevert CLI version.

**Alternate invocations**

- `viberevert --version`
- `viberevert -v`
