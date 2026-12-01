// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Stored session intent: what the session was asked to do, and through which
// capture channel it arrived.
//
// M 0.9.0 step 5b. Replaces `SessionState.task`, which was a bare optional
// string with no record of where it came from.
//
// =============================================================================
// Intent is CONTEXT. It is never authority
// =============================================================================
//
// Roadmap principle 11 and locked decision 2: drift is computed against the
// scope contract, never from semantic interpretation of a task string. Intent is
// carried so the three-way contrast is available ("you asked for X, you
// authorized Y, the session also did Z"), and for display.
//
// Enforced structurally rather than by convention: intent lives on
// `SessionState`, NOT inside `authority_snapshot`, and `initialAuthorityDigest`
// does not cover it. A test asserts that changing the intent text leaves the
// authority digest identical, with the session id and the snapshot held fixed.
//
// One route remains open and is NOT closed here, recorded so it is not
// forgotten: `taskTextDriftCheck` reads the intent text and emits findings, and
// a project-policy predicate that consumes findings could therefore reach a
// decision influenced by intent. Refusing one category name in the policy parser
// would not close it, because `risk_at_or_above` reaches the same findings
// without naming a category. Step 8 owns the structural fix: every finding rule
// classified as `authoritative_policy_eligible` or `context_only` with exact
// registry coverage, task-text-drift rules `context_only`, an architectural
// allowlist of `ctx.task` consumers so a future intent-derived detector cannot
// be eligible by omission, and only eligible findings reaching any policy
// predicate. Nothing evaluates policy today, so there is no live exposure.
//
// =============================================================================
// CHANNELS ARE CALLER-DECLARED, NOT AUTHENTICATED
// =============================================================================
//
// `channel` and `integration_id` describe the capture route the CALLER asserts.
// Nothing verifies either. A public `@viberevert/core` caller can label a route
// however it likes, so these fields are CONTEXT and must never be read as
// provenance or as authority. `ResolvedRuleProvenance` is provenance.
//
// The channel is deliberately not an actor. `cli` does not mean "a human typed
// this": an agent can invoke `viberevert start --task`, so a value saying `user`
// would assert something the record cannot know.

import { z } from "zod";
import { nonBlankString } from "./atoms.js";
import { persistedFreeText } from "./scope-contract.js";

// =============================================================================
// The three channels
// =============================================================================

/**
 * Captured through the VibeRevert CLI.
 *
 * `persistedFreeText` rejects a NUL. It does NOT reject control characters
 * generally, and this is not general terminal-safety protection: the one claim
 * is that a NUL in a freshly supplied label is meaningless input and is refused
 * at the boundary rather than persisted.
 */
const CliIntentSchema = z.strictObject({
  channel: z.literal("cli"),
  text: persistedFreeText,
});

/** Captured through an integration, for example the MCP `start_session` tool. */
const IntegrationIntentSchema = z.strictObject({
  channel: z.literal("integration"),
  /** Which integration. Caller-declared and unverified, like `channel`. */
  integration_id: persistedFreeText,
  text: persistedFreeText,
});

/**
 * Lifted from a pre-0.9 record, where the capture channel was not recorded.
 *
 * ## Why this channel has to exist
 *
 * A 1.0 `session.json` carries a bare `task` and nothing else. Both the CLI and
 * the published 0.8 MCP `start_session` tool wrote that field, verified against
 * `@viberevert/mcp/dist/tools/start-session.js` in `viberevert@0.8.0-beta.2`, so
 * the artifact does not retain enough information to say which route it came
 * through. Guessing `cli` would be fabricating attribution.
 *
 * ## Why the text validator is LOOSER here
 *
 * `nonBlankString`, deliberately, matching the shipped 1.0 validator. That
 * validator accepts a NUL, so routing legacy text through `persistedFreeText`
 * would make a schema-valid 1.0 artifact unreadable AND would make
 * `viberevert end` fail on a lifted session whose task contains one. Legacy
 * text is preserved EXACTLY, with no normalization.
 */
const LegacyIntentSchema = z.strictObject({
  channel: z.literal("legacy_unattributed"),
  text: nonBlankString,
});

// =============================================================================
// The two unions
// =============================================================================

/**
 * Intent as PERSISTED. All three channels.
 *
 * Discriminated at the top level rather than nesting the channel inside a
 * `source` object, because the text validator differs per channel and zod needs
 * the discriminant where it can see it.
 */
export const SessionIntentSchema = z.discriminatedUnion("channel", [
  CliIntentSchema,
  IntegrationIntentSchema,
  LegacyIntentSchema,
]);
export type SessionIntent = z.infer<typeof SessionIntentSchema>;

/**
 * Intent accepted when a session STARTS.
 *
 * `legacy_unattributed` is unreachable here, which is the point: only the 1.0
 * lift may produce it, and only a later rewrite of an already-lifted session may
 * carry it forward. A fresh session claiming it would be asserting that its own
 * capture channel is unknown.
 */
export const FreshSessionIntentSchema = z.discriminatedUnion("channel", [
  CliIntentSchema,
  IntegrationIntentSchema,
]);
export type FreshSessionIntent = z.infer<typeof FreshSessionIntentSchema>;

/** Every persisted channel, sorted. Derived, for the coverage invariant. */
export const SESSION_INTENT_CHANNELS: readonly string[] = SessionIntentSchema.options
  .map((option) => option.shape.channel.value)
  .sort();

/** Every channel a fresh session may declare, sorted. */
export const FRESH_SESSION_INTENT_CHANNELS: readonly string[] = FreshSessionIntentSchema.options
  .map((option) => option.shape.channel.value)
  .sort();

/**
 * The one channel that exists only on lifted records.
 *
 * Named rather than inlined so the coverage test can assert the two unions
 * differ by EXACTLY this, which is what stops a new channel being added to one
 * and forgotten in the other.
 */
export const LIFT_ONLY_INTENT_CHANNEL = "legacy_unattributed" as const;

/**
 * Lift a pre-0.9 `task` into an intent record.
 *
 * The text is carried through UNCHANGED. No trimming, no normalization: this is
 * a relabelling of an existing value, not a chance to clean it up.
 */
export function liftLegacyTaskToIntent(task: string): SessionIntent {
  return { channel: LIFT_ONLY_INTENT_CHANNEL, text: task };
}
