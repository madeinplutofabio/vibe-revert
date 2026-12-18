// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The ONE registry of fixture session capabilities.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Why a registry rather than a second list
// =============================================================================
//
// `FixtureSessionScope` shipped with `denied` and `max_files` declared and
// exercised by NO fixture. The suite was green, so nothing said a declared
// capability was dead. That is the same shape this project keeps deleting
// elsewhere: vocabulary with no producer.
//
// The obvious fix, a census test listing the fields it expects, creates a
// SECOND list that drifts from the interfaces. So there is exactly one runtime
// registry here, and two things are derived from it rather than restated:
//
//   1. The validator rejects a `setup.json` key the registry does not declare.
//   2. The fixture census (added only once the fixtures exist, M 0.9.0 step 15
//      slice 5) compares ACTUAL usage across every `setup.json` against it.
//
// The interfaces in `harness.ts` are tied to this registry by compile-time
// assertions declared THERE, beside the interfaces themselves, so a field added
// to one and not the other fails `pnpm typecheck` rather than failing nothing.
// They live there rather than here because `harness.ts` imports this module and
// the reverse edge would be a cycle.
//
// =============================================================================
// What a capability is, and what it is not
// =============================================================================
//
// A capability is something a FIXTURE may declare. It is not a mirror of any
// production schema: the harness writes real YAML and runs real commands, and
// the real loader validates what it writes.
//
// Which makes the two spellings fail in DIFFERENT places, and an earlier
// version of this comment had them backwards:
//
//   - A key misspelled in a `setup.json` is rejected HERE, by the validator,
//     and never reaches `viberevert start` at all. That is the point: it names
//     the fixture and the key rather than surfacing as a missing feature.
//   - A capability whose PRODUCTION spelling is wrong in both this registry and
//     the matching interface passes this layer cleanly, because the two agree.
//     The real config loader is then the backstop, refusing the YAML the
//     emitter produced.
//
// What this registry actually guarantees, stated narrowly:
//
//   - the declared keys and the `harness.ts` interfaces agree, both ways,
//     because the compile-time assertions there fail otherwise; and
//   - a `setup.json` key outside the declared set is rejected.
//
// What it does NOT guarantee: that a declared capability is implemented end to
// end, or that it is spelled the way production spells it. A capability can be
// declared, typed, accepted by the validator and still reach nothing. The
// lifecycle tests prove each one drives the real commands, and the final
// fixture census proves each one is actually exercised by a fixture. Those two
// are the end-to-end evidence; this file is only the vocabulary.

/** Capability keys under `session.scope`. */
export const SCOPE_CAPABILITIES = [
  "allowed",
  "denied",
  "protected",
  "deletion_denied",
  "max_files",
  "max_change_groups",
] as const;

/** Capability keys under `session.policy`. */
export const POLICY_CAPABILITIES = ["rules"] as const;

/** Capability keys under `session.expansion`. */
export const EXPANSION_CAPABILITIES = [
  "allow",
  "max_files",
  "max_change_groups",
  "decision",
] as const;

/** Capability keys under `session.waiver`. */
export const WAIVER_CAPABILITIES = ["groups_by_path", "expected_first_check_exit_code"] as const;

/** Capability keys directly under `session`. */
export const SESSION_CAPABILITIES = ["scope", "intent", "policy", "expansion", "waiver"] as const;

export type ScopeCapability = (typeof SCOPE_CAPABILITIES)[number];
export type PolicyCapability = (typeof POLICY_CAPABILITIES)[number];
export type ExpansionCapability = (typeof EXPANSION_CAPABILITIES)[number];
export type WaiverCapability = (typeof WAIVER_CAPABILITIES)[number];
export type SessionCapability = (typeof SESSION_CAPABILITIES)[number];

/**
 * Every capability as a dotted path, which is what the census reports on.
 *
 * Dotted rather than nested because a census failure has to name the thing a
 * human then goes and fixes, and `session.scope.denied` is that name.
 */
export const ALL_CAPABILITY_PATHS: readonly string[] = [
  ...SCOPE_CAPABILITIES.map((k) => `session.scope.${k}`),
  ...POLICY_CAPABILITIES.map((k) => `session.policy.${k}`),
  ...EXPANSION_CAPABILITIES.map((k) => `session.expansion.${k}`),
  ...WAIVER_CAPABILITIES.map((k) => `session.waiver.${k}`),
  "session.intent",
];

/**
 * Keys a fixture used, for one object, checked against its declared set.
 *
 * Returns the unknown keys rather than throwing, so the caller can name the
 * object in the message. An unknown key is a fixture typo, and the whole point
 * of this function is that a typo fails loudly instead of being ignored: a
 * misspelled `protcted` that silently declared nothing is how a golden ends up
 * pinning the absence of the thing it was written to pin.
 */
export function unknownCapabilityKeys(
  value: object,
  declared: readonly string[],
): readonly string[] {
  const allowed = new Set<string>(declared);
  return Object.keys(value).filter((key) => !allowed.has(key));
}
