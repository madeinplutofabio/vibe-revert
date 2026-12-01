// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Presents configuration deprecations on stderr.
//
// M 0.9.0 step 6.
//
// =============================================================================
// Where this is called, and why that list is what makes it fire ONCE
// =============================================================================
//
// Called by `doctor`, by the session-start boundaries of `start`, `run`,
// `shell` and `shell --pty`, and by standalone `check`. Those are the commands
// a user runs deliberately.
//
// There is no per-invocation latch, and none is needed, because the rule is
// structural: COMMAND modules call this and OPERATION modules never do.
// `viberevert run` composes a session start and a check internally, but only
// the `run` command calls this, and the internal check is not standalone
// `check`. An architectural invariant in
// `packages/cli/test/architectural-invariants.test.ts` asserts that
// `configDeprecations` and `renderConfigDeprecation` are reachable only from
// `src/commands/` and from this module, never from `src/operations/` or
// `rollback-locked-phase.ts`, so the "once" property is enforced rather than
// remembered.
//
// `shell --pty` is included even though it shares the user-facing `shell` name
// with a separate implementation file: a warning visible in one shell mode and
// invisible in the other would be worse than not warning at all.
//
// NOT called by `checkpoints`, `sessions`, `end`, `rollback`,
// `create-checkpoint` or `explain`. A deprecation notice on a storage or
// listing path is noise, and noise is how people learn to skip warnings.
//
// =============================================================================
// stderr in both modes, and stdout untouched
// =============================================================================
//
// Human output gets a sentence and structured output gets the stable code with
// a one-line message, and BOTH are written here to stderr. Three properties
// follow, and all three are asserted by test:
//
//   - the exit code is unchanged, because nothing here returns or throws;
//   - stdout stays byte-for-byte unchanged, so no machine consumer and no
//     golden stdout comparison is affected;
//   - the code appears on stderr, so a structured consumer can still key on it.
//
// Deliberately NOT a field in `check --json`. That would change the report
// wrapper's machine contract, which is step 12's subject and would pull a
// schema version with it. Nothing written here belongs to any report schema.

import {
  type Config,
  configDeprecations,
  type DiagnosticOutputMode,
  renderConfigDeprecation,
} from "@viberevert/core";

/** The minimum this needs from a command context's stderr. */
export interface DeprecationSink {
  write(chunk: string): unknown;
}

/**
 * Writes one line per deprecation, or nothing at all.
 *
 * Returns the number written so a caller can assert it rather than scrape its
 * own output, and so the once-per-invocation property is observable in a test
 * without parsing stderr.
 */
export function reportConfigDeprecations(
  config: Config,
  stderr: DeprecationSink,
  mode: DiagnosticOutputMode,
): number {
  const found = configDeprecations(config);
  for (const deprecation of found) {
    stderr.write(`${renderConfigDeprecation(deprecation, mode)}\n`);
  }
  return found.length;
}
