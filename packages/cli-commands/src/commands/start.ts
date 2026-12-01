// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// `viberevert start [--task "..."]` — begin a new session, capturing
// the pre-session checkpoint and persisting the active-session lock.
//
// =============================================================================
// Post-extraction architecture (M G1a Step 1, Option D)
// =============================================================================
//
// Domain logic lives in `../operations/start-session.ts`. This Command
// is now a thin presentation shell:
//   1. Parse + validate CLI options (defensive --task whitespace check).
//   2. Call startSessionOperation(...).
//   3. Map typed errors to existing human stderr copy (byte-for-byte
//      preserved from the pre-extraction implementation).
//   4. Render success summary to stdout.
//
// All 7 architectural locks (D19/D16/D17c/D22/D17b/timestamps/D13)
// previously documented in this file's header are now owned by the
// operation. See `operations/start-session.ts` for the canonical
// documentation.

import {
  ActiveSessionLockVerificationFailedError,
  ConfigNotFoundError,
  ConfigParseError,
  ConfigValidationError,
  loadConfig,
  RepoRootNotFoundError,
  resolveRepoRoot,
  SessionAlreadyActiveError,
  SessionRecordVerificationFailedError,
} from "@viberevert/core";
import { Command, Option } from "clipanion";

import { reportConfigDeprecations } from "../config-deprecation-report.js";
import { truncateIdForDisplay } from "../format.js";
import { ConcurrentOperationError } from "../locks.js";
import {
  cliCapturedIntent,
  START_LOCK_REL,
  type StartSessionOperationResult,
  startSessionOperation,
} from "../operations/start-session.js";
import { RuntimeEnvInvalidError } from "../runtime-env.js";

export class StartCommand extends Command {
  static override paths = [["start"]];

  static override usage = Command.Usage({
    description: "Begin a new session, capturing the pre-session checkpoint",
  });

  task = Option.String("--task", {
    description: "Optional human-readable description of what this session will do",
  });

  override async execute(): Promise<number> {
    // Defensive --task validation (CLI-only; MCP's Zod schema rejects
    // empty/whitespace before calling the operation per its Input
    // validation boundary).
    if (this.task !== undefined && this.task.trim().length === 0) {
      this.context.stderr.write("--task must not be empty or whitespace-only.\n");
      return 1;
    }

    let result: StartSessionOperationResult;
    try {
      // M 0.9.0 step 6: the command loads the config so it can warn about
      // deprecated keys at the session-start boundary, and threads that SAME
      // validated object into the operation as `loadedConfig`. One on-disk
      // read, which is the pattern `run` and `shell` already use, and the
      // warning stays in a COMMAND module, which is what makes it fire once
      // per invocation.
      const repoRoot = resolveRepoRoot(process.cwd());
      const loadedConfig = await loadConfig(repoRoot);
      reportConfigDeprecations(loadedConfig, this.context.stderr, "human");
      result = await startSessionOperation({
        cwd: process.cwd(),
        loadedConfig,
        ...(this.task !== undefined ? { intent: cliCapturedIntent(this.task) } : {}),
      });
    } catch (err) {
      if (err instanceof RepoRootNotFoundError) {
        this.context.stderr.write(
          "No git repository or VibeRevert project found (walked up from cwd looking for .git or .viberevert.yml).\n",
        );
        this.context.stderr.write("Run `viberevert init` to create a project here.\n");
        return 1;
      }
      if (err instanceof ConfigNotFoundError) {
        this.context.stderr.write("No .viberevert.yml found in this repo.\n");
        this.context.stderr.write("Run:\n");
        this.context.stderr.write("  viberevert init\n\n");
        this.context.stderr.write("to create one.\n");
        return 1;
      }
      if (err instanceof ConfigParseError || err instanceof ConfigValidationError) {
        this.context.stderr.write(`Invalid .viberevert.yml: ${err.message}\n`);
        this.context.stderr.write("Fix the file, or re-run:\n");
        this.context.stderr.write("  viberevert init\n\n");
        this.context.stderr.write("to start fresh.\n");
        return 1;
      }
      if (err instanceof RuntimeEnvInvalidError) {
        this.context.stderr.write(`${err.message}\n`);
        return 1;
      }
      if (err instanceof SessionAlreadyActiveError) {
        // D74-unlocked refusal copy (M D Step 7). Truncated IDs match
        // the plan's example. The "Use:" footer's `end && rollback`
        // compound is intentional, not decorative: D63's state-machine
        // invariant requires ending a session before rolling it back,
        // so a bare `viberevert rollback <session>` on the active
        // session would refuse — the && compound is the only safe
        // "discard this session's changes" path.
        const lock = err.active;
        this.context.stderr.write("A session is already active in this repo.\n\n");
        this.context.stderr.write(`Session:     ${truncateIdForDisplay(lock.session_id)}\n`);
        this.context.stderr.write(`Started at:  ${lock.started_at}\n`);
        if (lock.task !== undefined) {
          this.context.stderr.write(`Task:        ${lock.task}\n`);
        }
        this.context.stderr.write(`Checkpoint:  ${truncateIdForDisplay(lock.checkpoint_id)}\n`);
        this.context.stderr.write("\nUse:\n");
        this.context.stderr.write("  viberevert sessions\n");
        this.context.stderr.write(
          "  viberevert end                                     (then start fresh)\n",
        );
        this.context.stderr.write(
          "  viberevert end && viberevert rollback <session>    (then discard that session's changes)\n",
        );
        return 1;
      }
      if (err instanceof SessionRecordVerificationFailedError) {
        // M 0.9.0 step 5, gate 1. Raised BEFORE the atomic rename, so nothing
        // was published: no session directory at its final path and no active
        // lock. The copy says so, because the next safe action is simply to
        // retry rather than to clean anything up.
        this.context.stderr.write("Session start failed verification.\n\n");
        this.context.stderr.write(
          "VibeRevert wrote the session record, read it back, and the bytes did not\n",
        );
        this.context.stderr.write(`match what it intended to write (${err.failure}).\n\n`);
        this.context.stderr.write("Nothing was published:\n");
        this.context.stderr.write("  no session was created\n");
        this.context.stderr.write("  no session is active\n\n");
        this.context.stderr.write("Next: check for disk or permission problems, then re-run:\n");
        this.context.stderr.write("  viberevert start\n");
        return 1;
      }
      if (err instanceof ActiveSessionLockVerificationFailedError) {
        // M 0.9.0 step 5, gate 2. The session record IS verified and published
        // by this point, so the copy never suggests it is lost. What varies is
        // the lock disposition, and with it the next safe action.
        const sessionDisplay = truncateIdForDisplay(err.sessionId);
        this.context.stderr.write("Session start failed while confirming the active session.\n\n");
        this.context.stderr.write(
          `The session record was written and verified (${sessionDisplay}).\n`,
        );
        this.context.stderr.write("The active-session marker could not be confirmed.\n\n");
        switch (err.disposition.kind) {
          case "removed":
            this.context.stderr.write("The marker has been removed. Next:\n");
            this.context.stderr.write("  viberevert start\n");
            break;
          case "quarantined":
            this.context.stderr.write("The unreadable marker was moved aside for diagnosis:\n");
            this.context.stderr.write(`  ${err.disposition.quarantinePath}\n\n`);
            this.context.stderr.write("Next:\n");
            this.context.stderr.write("  viberevert start\n");
            break;
          case "preserved_foreign":
            this.context.stderr.write(
              `The marker names a different session (${truncateIdForDisplay(
                err.disposition.otherSessionId,
              )}),\n`,
            );
            this.context.stderr.write("so it was left untouched. Next:\n");
            this.context.stderr.write("  viberevert sessions\n");
            break;
          case "preserved_recovery_required":
            this.context.stderr.write(`The marker could not be cleared automatically:\n`);
            this.context.stderr.write(`  ${err.disposition.reason}\n\n`);
            this.context.stderr.write("Remove this file manually, then start again:\n");
            this.context.stderr.write(`  ${err.lockPath}\n`);
            break;
        }
        this.context.stderr.write(
          `\nThe session itself is intact and appears in \`viberevert sessions\`.\n`,
        );
        return 1;
      }
      if (err instanceof ConcurrentOperationError) {
        // D22 locked refusal copy with TWO variants depending on
        // whether lock.json was readable. Path uses forward slashes
        // per D22's platform-neutral copy rule.
        this.context.stderr.write(
          err.info !== null
            ? `Another viberevert operation is already running:\n  command:  ${err.info.command}\n  pid:      ${err.info.pid}\n  since:    ${err.info.started_at}\n\nIf you're sure that command isn't running anymore (e.g., crashed),\nremove this stale lock directory manually:\n  ${START_LOCK_REL}\n`
            : `Another viberevert operation is already running (lock metadata unavailable).\n\nIf you're sure no other viberevert command is running,\nremove this stale lock directory manually:\n  ${START_LOCK_REL}\n`,
        );
        return 1;
      }
      throw err;
    }

    // Step 5: print success summary. Full IDs (NOT truncated) for
    // copy-paste utility — consistent with end.ts's success format.
    this.context.stdout.write("Session started.\n");
    this.context.stdout.write(`ID: ${result.sessionId}\n`);
    if (this.task !== undefined) {
      this.context.stdout.write(`Task: ${this.task}\n`);
    }
    this.context.stdout.write(`Checkpoint: ${result.checkpointId}\n`);
    this.context.stdout.write(`Started: ${result.startedAt}\n`);
    return 0;
  }
}
