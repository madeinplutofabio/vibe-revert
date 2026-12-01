// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Stable coded diagnostics for configuration keys that are accepted but
// deprecated.
//
// M 0.9.0 step 6.
//
// =============================================================================
// Why `policies` is not simply removed
// =============================================================================
//
// `config.policies` has been a documented, parsed, inert key since the first
// beta, and five `viberevert init` profiles wrote it, so every project
// initialized from a framework profile has one on disk. Retyping it or deleting
// it would stop `loadConfig` and therefore stop VibeRevert, on projects whose
// only mistake was running `init`.
//
// So the key is KEPT accepted for all of 0.9, the profiles stop writing it, and
// the real surface is the separate `project_policy` key. Removal needs either
// an explicitly breaking release or an automatic config migration that rewrites
// the file; a later absence of writers does not help, because the population
// already on disk never shrinks on its own.
//
// =============================================================================
// Why the diagnostic exists, and why it fires where it does
// =============================================================================
//
// Those four values (`basic/web-app`, `basic/secrets`, `basic/payments`,
// `basic/database`) read as though a policy pack were in force. Nothing has
// ever enforced them. Leaving that uncorrected means a user believes they are
// protected by something that does not exist, which is worse than an unused
// key, and it is why this is a warning rather than a silent deprecation.
//
// It is emitted by `doctor`, by the session-start boundaries of `start`, `run`,
// `shell` and `shell --pty`, and by standalone `check`. Those are the commands
// a user runs deliberately.
//
// ONCE PER INVOCATION, without a latch. The rule is that COMMAND modules emit
// and operation modules never do, which is asserted by an architectural
// invariant rather than left to care. That is what makes it once: `run`
// composes a session start and a check internally, but only the `run` command
// emits, and the internal check is not standalone `check`.
//
// =============================================================================
// Why stderr, in both output modes
// =============================================================================
//
// Human output gets a sentence and structured output gets the stable code with
// a one-line message, and BOTH go to stderr. Stdout stays byte-for-byte
// unchanged and the exit code is untouched, so no machine consumer and no
// golden stdout comparison is affected by a deprecation notice.
//
// This is deliberately NOT a field in `check --json`. A field there would
// change the report wrapper's machine contract, which is step 12's subject and
// would pull a schema version with it. Nothing below is part of any report
// schema and nothing should start reading it as though it were.

import type { Config } from "./config.js";

/** Every deprecation code, closed. */
export const CONFIG_DEPRECATION_CODES = ["CONFIG_DEPRECATED_POLICIES"] as const;
export type ConfigDeprecationCode = (typeof CONFIG_DEPRECATION_CODES)[number];

/** One deprecation found in a loaded config. */
export interface ConfigDeprecation {
  /** Stable across releases. Machine consumers key on this, not on the prose. */
  readonly code: ConfigDeprecationCode;
  /** The configuration key, dotted, as `docs/config.md` names it. */
  readonly key: string;
  /** One sentence for a human, stating what is true and what to do. */
  readonly message: string;
}

/**
 * The deprecations present in a loaded config.
 *
 * A pure function of the config, so `loadConfig` stays a loader and the nine
 * call sites that reach it do not each invent their own wording. Returns an
 * empty list for a config with nothing deprecated, which is the common case and
 * must therefore cost nothing visible.
 */
export function configDeprecations(config: Config): readonly ConfigDeprecation[] {
  const found: ConfigDeprecation[] = [];
  if (config.policies !== undefined && config.policies.length > 0) {
    found.push({
      code: "CONFIG_DEPRECATED_POLICIES",
      key: "policies",
      message:
        "'policies' is deprecated and has never been enforced by any release: the entries under it have no effect. Declare rules under 'project_policy' instead, and remove 'policies'.",
    });
  }
  return found;
}

/** How a diagnostic is rendered, which depends on the command's output mode. */
export type DiagnosticOutputMode = "human" | "structured";

/**
 * One line, ready to write to stderr.
 *
 * Both modes carry the code, because a structured consumer keys on it and a
 * human reporting a problem needs something to quote. The human form leads with
 * the sentence; the structured form leads with the code so a line-oriented
 * reader can match on a prefix.
 */
export function renderConfigDeprecation(
  deprecation: ConfigDeprecation,
  mode: DiagnosticOutputMode,
): string {
  return mode === "structured"
    ? `${deprecation.code} ${deprecation.key}: ${deprecation.message}`
    : `Warning: ${deprecation.message} [${deprecation.code}]`;
}
