// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Typed operation backing `viberevert start` (CLI) and `start_session`
// (MCP). Owns all domain logic: repo-root resolution, config load, D22
// start-lock, D11 active-session pre-check, inner-checkpoint creation,
// git porcelain capture, core.startSession hand-off, D13 cleanup.
//
// Owns NO presentation: never writes to process.stdout / process.stderr,
// never calls console.*, never reads process.cwd() (uses opts.cwd).
//
// =============================================================================
// Architectural locks (carried over from StartCommand verbatim)
// =============================================================================
//
// 1. **D19** — REQUIRES valid config. Hard-fails with typed errors on
//    missing or invalid `.viberevert.yml`. Callers (CLI Command, MCP
//    handler) translate to presentation. A caller that ALREADY holds the
//    validated Config may pass it as `opts.loadedConfig`; the operation
//    then performs NO internal `loadConfig` (M G4 4e-iv-a0) so the session
//    and that caller derive from ONE config snapshot.
//
// 2. **D16/D17c** — git invocation through `@viberevert/git` only. NO
//    `child_process` imports here.
//
// 3. **D22** — start-lock around all session-state I/O. The
//    `.viberevert/.locks/start.lock/` mkdir-based exclusive lock is
//    acquired BEFORE `loadActiveSessionLock` and held through the final
//    `active-session.json` write.
//
// 4. **D17b** — locked orchestration order: pre-check active lock →
//    generate sessionId → create tmp dir → write inner checkpoint INSIDE
//    tmp dir → fetch git status AFTER checkpoint → call
//    core.startSession (which atomically renames tmp dir + writes
//    active-session.json).
//
// 5. **Deterministic timestamps** — `resolveNowForCliTimestamp()` runs
//    ONCE per operation invocation. The same value threads into THREE
//    slots: persisted `session.started_at`, inner-checkpoint
//    `manifest.captured_at`, and D22 lock metadata.
//
// 6. **D13/D17c cleanup on failure** — best-effort `rm -rf` of the tmp
//    session dir if anything between mkdir(tmp) and core.startSession's
//    rename throws. Cleanup errors are silently swallowed (the original
//    error still propagates).
//
// =============================================================================
// Callers must catch these typed errors and map to presentation
// =============================================================================
//
// - RepoRootNotFoundError    (from @viberevert/core)         → "No git repo or VibeRevert project found"
// - ConfigNotFoundError      (from @viberevert/core)         → "No .viberevert.yml found in this repo"
// - ConfigParseError         (from @viberevert/core)         → "Invalid .viberevert.yml: <msg>"
// - ConfigValidationError    (from @viberevert/core)         → "Invalid .viberevert.yml: <msg>"
// - RuntimeEnvInvalidError   (from runtime-env.js)           → test-only env-override malformed
// - SessionAlreadyActiveError (from @viberevert/core)        → D11 refusal copy (active.session_id etc.)
// - ConcurrentOperationError (from locks.js)                 → D22 refusal copy (info.command etc.)
//
// (When `opts.loadedConfig` is supplied, the config-error family cannot
// originate here — the caller already loaded + validated it — but the
// catch arms remain valid for the internal-load path.)
//
// =============================================================================
// Input validation boundary
// =============================================================================
//
// This operation accepts `opts.intent` as-is. CLI flag-parse and MCP Zod
// `inputSchema` MUST reject empty/whitespace-only task text BEFORE calling.
// The operation remains defensive-light to avoid double-validation
// drift between the two callers.

import { mkdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  type Config,
  generateSessionId,
  type LockInfo,
  loadActiveSessionLock,
  loadConfig,
  mergeChecksConfig,
  resolveAuthoritySnapshot,
  resolveRepoRoot,
  SessionAlreadyActiveError,
  START_LOCK_REL,
  startSession,
  withExclusiveLock,
} from "@viberevert/core";
import { createCheckpoint, getStatusPorcelainText } from "@viberevert/git";
import {
  type EvaluationSnapshot,
  EvaluationSnapshotSchema,
  type FreshSessionIntent,
  normalizeStringArray,
} from "@viberevert/session-format";

import { resolveNowForCliTimestamp } from "../runtime-env.js";

// Re-exported from `@viberevert/core`, which owns it as of M 0.9.0 step 10b:
// `withAuthorityLock` acquires this lock and core owns the `.viberevert/`
// layout. Re-exported under the SAME NAME rather than aliased, so the locked
// barrel surface and every existing importer are unchanged, and so there is one
// spelling of one path rather than a second literal in a second package.
export { START_LOCK_REL };

// =============================================================================
// Session-start evaluation snapshot (M 0.8.0 step 5)
// =============================================================================

/**
 * Whether `config.frameworks` is an EXPLICIT list rather than a request to
 * auto-detect.
 *
 * This predicate is a deliberate duplicate of the branch inside
 * `mergeChecksConfig` (packages/core/src/policy-resolve.ts): that function
 * returns one flat framework list either way, so it cannot tell the two modes
 * apart, and widening its public `ResolvedChecksConfig` would ripple into
 * `check.ts`, `check-orchestration.ts`, and the MCP `get-policy` tool.
 *
 * The condition MUST stay identical to core's. An EMPTY list means
 * auto-detect, not "explicitly no frameworks" — recording it as explicit
 * would freeze an empty set and silently disable every framework rule for the
 * session's whole life.
 */
function isExplicitFrameworks(config: Config): boolean {
  return config.frameworks !== undefined && config.frameworks.length > 0;
}

/**
 * Resolve the evaluation rules in force at `viberevert start`.
 *
 * `.viberevert.yml` is a file the agent can rewrite during its own session, so
 * session-bound checks and selective rollback read this snapshot instead of
 * live config. Two inversions follow if they do not: a rewritten
 * `verify.commands` would run an agent-chosen command at the moment a human
 * tries to recover, and `checks: { payments: false }` written mid-session
 * would weaken `viberevert check` before the session even ends.
 *
 * Producer rules, each load-bearing:
 *
 *   - Defaults come from `mergeChecksConfig` and nowhere else. Per D57 its
 *     four `DEFAULT_*` constants are the sole home of those values, so
 *     re-deriving them here would create a second source that drifts.
 *   - String SETS are normalized with `normalizeStringArray`, the same
 *     producer `createCheckpoint` uses for `manifest.untracked.exclude_patterns`.
 *     The snapshot's atoms VALIDATE the sorted-unique invariant rather than
 *     imposing it, so an unnormalized array is rejected, not repaired; and
 *     matching the checkpoint's producer is what lets the two exclude policies
 *     be compared directly later.
 *   - `verify_commands` is a SEQUENCE and is deliberately NOT sorted or
 *     deduped. The commands run in the order written, and repeating one is a
 *     legitimate configuration.
 *   - Arrays are copied defensively, matching `mergeChecksConfig`, so later
 *     mutation of the caller's Config cannot retroactively alter a persisted
 *     snapshot.
 *   - `rollback_exclude` normalizes the CALLER'S already-read exclude list,
 *     passed in as `rollbackExcludePatterns`, NOT `mergeChecksConfig`'s own
 *     `rollbackExclude`. Both ultimately derive from `config.rollback.exclude`,
 *     but they are two separate reads of a caller-supplied object. Deriving
 *     the snapshot from the same read that reaches `createCheckpoint` ensures
 *     the checkpoint manifest and snapshot are produced from one policy
 *     observation rather than relying on two reads agreeing. Both persisted
 *     forms use `normalizeStringArray`, so they can later be compared directly.
 *
 * Validated here as well as by core's `SessionStateSchema.parse`. The two
 * checks defend different boundaries and neither replaces the other: this one
 * catches a producer defect before any expensive or session-mutating work,
 * while core's defends the persistence boundary independently.
 */
async function buildEvaluationSnapshot(
  config: Config,
  repoRoot: string,
  rollbackExcludePatterns: readonly string[],
): Promise<EvaluationSnapshot> {
  const resolved = await mergeChecksConfig(config, repoRoot);

  const snapshot: EvaluationSnapshot = {
    risk_block_on: resolved.riskBlockOn,
    risk_warn_on: resolved.riskWarnOn,
    checks: { ...resolved.checks },
    frameworks: isExplicitFrameworks(config)
      ? { mode: "explicit", values: normalizeStringArray(resolved.frameworks) }
      : { mode: "auto", detected_at_start: normalizeStringArray(resolved.frameworks) },
    rollback_exclude: normalizeStringArray(rollbackExcludePatterns),
    verify_commands: (config.verify?.commands ?? []).map((entry) => ({
      command: entry.command,
      args: [...entry.args],
    })),
  };

  return EvaluationSnapshotSchema.parse(snapshot);
}

/**
 * Build the intent record for a task captured through the VibeRevert CLI.
 *
 * One place declares the `cli` channel, so the four CLI entry points
 * (`start`, `run`, `shell`, and the PTY shell) cannot drift to different
 * labels for the same route.
 *
 * `cli` is the capture CHANNEL, not an actor: an agent can invoke
 * `viberevert start --task`, so this asserts how the text arrived and nothing
 * about who supplied it. Caller-declared and unverified.
 */
export function cliCapturedIntent(text: string): FreshSessionIntent {
  return { channel: "cli", text };
}

export type StartSessionOperationOpts = {
  /** Directory to resolve the repo root from. Caller-supplied; the
   *  operation MUST NOT read `process.cwd()`. */
  cwd: string;
  /**
   * M 0.9.0 step 5b: what the session was asked to do, and the capture channel
   * it arrived through. Replaces the former `task?: string`.
   *
   * Structured HERE rather than one layer down, because this is the layer where
   * the CLI and the MCP tool diverge: the CLI declares `cli`, the MCP tool
   * declares `integration` with id `mcp`. A bare string would have forced the
   * channel to be guessed inside core, which is exactly the fabricated
   * attribution the design avoids.
   *
   * `FreshSessionIntent`, so `legacy_unattributed` is unreachable: only a 1.0
   * lift produces that channel. The channel is CALLER-DECLARED and unverified,
   * so it is context and never provenance.
   *
   * Caller MUST pre-validate the text as non-blank; core re-validates the whole
   * intent against `FreshSessionIntentSchema` on the start path.
   */
  intent?: FreshSessionIntent;
  /** Optional agent command for M G2 wrapper mode (`viberevert run`):
   *  the normalized joined child command. Threads into core's
   *  `StartSessionOpts.agentCommand` and persists as
   *  `session.agent_command`. Caller MUST pre-validate non-blank
   *  (SessionStateSchema: nonBlankString) — operation does not
   *  re-validate. */
  agentCommand?: string;
  /** Optional D22 lock-metadata label identifying who holds the lock.
   *  Defaults to the existing CLI literal (`"viberevert start"` or
   *  `"viberevert start --task <json>"`) so CLI behavior is unchanged
   *  when the field is omitted. MCP handlers should pass something like
   *  `"viberevert mcp start_session"` so D22 concurrent-operation refusal
   *  copy is truthful about the actual holder without leaking raw MCP
   *  argument bytes into lock metadata. */
  lockCommand?: string;
  /** Optional pre-validated config snapshot (M G4 4e-iv-a0). When present,
   *  the operation performs NO `loadConfig` and derives EVERY config-driven
   *  value from THIS object: the rollback capture policy and, as of M 0.8.0,
   *  the session-start evaluation snapshot. Both are resolved HERE and handed
   *  onward already settled — core resolves neither. A caller that already
   *  loaded + validated `.viberevert.yml` (the REPL, `run`, and the PTY
   *  session adapter) therefore starts the session under exactly the snapshot
   *  it also uses for command policy, with no second on-disk read in the
   *  TOCTOU window. Callers that do not already hold config omit this and get
   *  the internal load unchanged. */
  loadedConfig?: Config;
};

export type StartSessionOperationResult = {
  sessionId: string; // sess_<ULID>
  checkpointId: string; // cp_<ULID>
  startedAt: string; // ISO-8601 UTC (second precision)
};

export async function startSessionOperation(
  opts: StartSessionOperationOpts,
): Promise<StartSessionOperationResult> {
  // Step 1: resolve repo root from caller-supplied cwd.
  const repoRoot = resolveRepoRoot(opts.cwd);

  // Step 2: obtain the validated config (D19; outside the D22 lock per the
  // "config touches .viberevert.yml, not session state" scope). Snapshot the
  // optional preloaded input ONCE, then select the source ONCE: a supplied
  // snapshot is used verbatim (no internal load); otherwise load from disk.
  // Every config-derived value below reads from `config` — never re-read
  // `opts.loadedConfig` (M G4 4e-iv-a0).
  const loadedConfig = opts.loadedConfig;
  const config = loadedConfig ?? (await loadConfig(repoRoot));
  const rollbackExcludePatterns: readonly string[] = config.rollback?.exclude ?? [];

  // Step 2b (M 0.8.0 step 5): resolve the session-start evaluation snapshot
  // ONCE, from that SAME config object, before the lock.
  //
  // Outside D22 deliberately. That lock serializes VibeRevert lifecycle
  // state; it does not freeze arbitrary repository writes, so pulling the
  // framework-signature probes under it would lengthen the critical section
  // without making the observation any more atomic with respect to the
  // working tree. Resolving here also means a malformed policy fails before
  // any checkpoint work begins.
  const evaluationSnapshot = await buildEvaluationSnapshot(
    config,
    repoRoot,
    rollbackExcludePatterns,
  );

  // Step 3: resolve the wall-clock timestamp ONCE for this operation.
  // Threaded into FOUR slots, see header lock #5: persisted
  // session.started_at, inner-checkpoint manifest.captured_at, D22 lock
  // metadata, and (M 0.9.0 step 7) the authority snapshot's
  // acceptance.authorized_at. The fourth shares this read rather than taking
  // its own, so `authorized_at` is EXACTLY equal to `started_at` instead of
  // approximately so, and a configuration-supplied timestamp, which could
  // backdate the binding, has no way in.
  const now = resolveNowForCliTimestamp();

  // Step 3b (M 0.9.0 step 7): resolve the session-start AUTHORITY, from the
  // same config object as step 2b, and BEFORE the D22 lock.
  //
  // Placed here for the reason step 2b states about the evaluation snapshot: a
  // failure must land before any checkpoint work begins. At this point no lock
  // has been entered, no session id generated, no temporary directory created
  // and no checkpoint written, so a failed authority resolution leaves nothing
  // on disk and cannot publish a partially authorized session. The write-side
  // boundary is separate and already exists: core.startSession verifies the
  // complete record byte for byte, then the strict schema, then authority
  // presence, then the authority digest, all before its atomic rename.
  //
  // `undefined` when the project declares neither a scope nor a policy, which
  // is the only spelling of "no authority" and a permanently supported state.
  const authoritySnapshot = resolveAuthoritySnapshot(config, now);

  // Step 4: enter the D22 start-lock. All session-state I/O happens
  // inside `protectedFlow` so the lock covers loadActiveSessionLock →
  // createCheckpoint → startSession → active-lock write atomically with
  // respect to other concurrent operations.
  const protectedFlow = async (): Promise<StartSessionOperationResult> => {
    // Step 4a: pre-check the active lock BEFORE doing any expensive
    // work. Without this, an already-active session would still trigger
    // checkpoint creation, getStatusPorcelainText, etc. core.startSession
    // re-checks the lock internally (defensive against the narrow race
    // between our check and core's check).
    const existing = await loadActiveSessionLock(repoRoot);
    if (existing !== null) {
      throw new SessionAlreadyActiveError(existing);
    }

    // Step 4b: generate session id (core owns session identity per D5/D16).
    const sessionId = generateSessionId();

    // Step 4c: ensure parent dir exists (idempotent).
    const sessionsDirAbs = join(repoRoot, ".viberevert", "sessions");
    await mkdir(sessionsDirAbs, { recursive: true });

    // Step 4d: create the tmp session dir. Id-bearing per D13.
    const tmpSessionDir = join(sessionsDirAbs, `.tmp-${sessionId}`);
    await mkdir(tmpSessionDir);

    // startedAt is just an alias for `now` (single timestamp policy per
    // header lock #5). Hoisted above the try because it has no failure
    // mode — definite-assignment is trivial.
    const startedAt = now;

    let checkpointId: string;
    try {
      // Step 4e: create the inner-session checkpoint.
      const checkpointResult = await createCheckpoint({
        repoRoot,
        checkpointDir: join(tmpSessionDir, "checkpoint"),
        rollbackExcludePatterns,
        sessionId,
        capturedAt: now,
      });
      checkpointId = checkpointResult.checkpointId;

      // Step 4f: fetch the pre-session git porcelain text.
      const beforeStatusText = await getStatusPorcelainText(repoRoot);

      // Step 4g: hand off to core.startSession. Throws
      // SessionAlreadyActiveError if active-session.json appeared during
      // the narrow race between step 4a and here. The evaluation snapshot
      // is passed already resolved and validated — core persists it and
      // does not recompute any part of it.
      await startSession({
        repoRoot,
        tmpSessionDir,
        sessionId,
        checkpointId,
        startedAt,
        beforeStatusText,
        evaluationSnapshot,
        ...(authoritySnapshot !== undefined ? { authoritySnapshot } : {}),
        ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
        ...(opts.agentCommand !== undefined ? { agentCommand: opts.agentCommand } : {}),
      });
    } catch (err) {
      // Best-effort cleanup of tmpSessionDir. If the failure happened
      // BEFORE core.startSession's rename, this removes the partial state.
      // If AFTER the rename, this is a no-op (the dir is at the final
      // path; surfaces as a crash_interrupted warning per D13). Cleanup
      // failures are silently swallowed — the original error propagates.
      await rm(tmpSessionDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return { sessionId, checkpointId, startedAt };
  };

  const lockDir = join(repoRoot, START_LOCK_REL);
  // Compose the D22 lock metadata `command` label. Defaults to the
  // existing CLI literal so callers that omit `lockCommand` get
  // byte-identical lock metadata to the pre-extraction StartCommand.
  // MCP handlers pass `lockCommand: "viberevert mcp start_session"` to
  // keep D22 concurrent-operation refusal copy truthful.
  // The label embeds the intent TEXT, JSON-encoded, which is what it did with
  // `task` before step 5b. Byte-identical for the same input, so D22 lock
  // metadata is unchanged. The capture channel is deliberately not included:
  // this string exists to tell a user which command holds the lock.
  const command =
    opts.lockCommand ??
    (opts.intent !== undefined
      ? `viberevert start --task ${JSON.stringify(opts.intent.text)}`
      : "viberevert start");
  const lockInfo: LockInfo = {
    pid: process.pid,
    command,
    started_at: now,
    host: hostname(),
  };

  return withExclusiveLock(lockDir, lockInfo, protectedFlow);
}
