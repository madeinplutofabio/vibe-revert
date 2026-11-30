// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The session scope contract: the authoritative envelope of what a session was
// permitted to change, plus the proposal and acceptance records that are the
// only way one becomes authoritative.
//
// M 0.9.0 step 0B.
//
// =============================================================================
// PROVISIONAL FOR THE 0.9 BETA SERIES
// =============================================================================
//
// The roadmap's bounded discovery gate was amended 2026-11-30 (roadmap section
// 17). It no longer holds implementation of this vocabulary; it holds the
// FREEZE. So the names and shapes here may be REVISED by the discovery finding
// before the 1.0.0 compatibility freeze, and an adopter is told so in
// `docs/scope-contract.md`.
//
// A revision is bounded by machinery that already exists: it bumps EVERY
// affected persisted artifact family, each with its own any-version reader and
// its own `MIGRATIONS.md` note. It may affect more than one constant, because
// one vocabulary reaches several artifacts.
//
// =============================================================================
// The contract carries CONSTRAINTS, never DECISIONS
// =============================================================================
//
// There is no `requires_approval` anywhere below, and that is deliberate.
// Locked decision 5 keeps deciding and applying apart, and a contract that
// embedded an approval requirement would already have decided. Mapping a
// constraint violation to ALLOW / WARN / REQUIRE_APPROVAL / DENY is project
// policy's job (`project-policy.ts`), evaluated by step 8.
//
// =============================================================================
// Why the agent cannot authorize its own scope, as a TYPE
// =============================================================================
//
// `ScopeProposalSchema` has no `acceptance` field, so a proposal is not
// assignable to `AuthoritativeScopeSchema`. There is no code path from one to
// the other that skips the acceptance record, because the acceptance is the
// field that makes the value well-formed. Locked decision 1 is therefore a
// property of the schema rather than a rule someone has to remember.

import { z } from "zod";
import { isSortedUniqueStringArray, nonBlankString, sha256ObjectRef } from "./atoms.js";
import { ResolvedRuleProvenanceSchema } from "./policy-decision.js";

// =============================================================================
// Atoms
//
// These live HERE rather than in `atoms.ts` on purpose. `atoms.ts` validates
// every artifact shipped in 0.8, and a new atom added there is one an existing
// schema could pick up by accident. The 0.9 vocabulary is provisional, so its
// atoms stay in the module that owns them until the freeze.
// =============================================================================

const NUL = "\u0000";
const ABSOLUTE_DRIVE_LETTER = /^[a-zA-Z]:/;

/**
 * Returns true iff `input` is a usable scope pattern.
 *
 * A pattern is NOT a path, so it does not reuse `isSafeStoredRelativePath`:
 * glob metacharacters must pass, and three things must be refused that a path
 * validator has no opinion about.
 *
 * Refused, each for a stated reason rather than by inheritance:
 *
 *   - `src/` and any trailing slash. A user writes it meaning "the directory",
 *     and under the locked matcher it matches NOTHING. Refusing with advice to
 *     write `src/**` teaches once; normalizing it would change the meaning of
 *     the user's own declaration behind their back.
 *   - a leading `!`. The locked option set is `nonegate: true`, so `!x` is a
 *     LITERAL pattern. A user writing it means negation, and silently accepting
 *     it as a literal path is the one outcome nobody wants.
 *   - a NUL byte. It cannot name a repository path, it must not reach the
 *     matcher, and a raw NUL in a persisted artifact makes git treat the file as
 *     binary, which this project has already hit once.
 *
 * Also refused, for the same reasons `isSafeStoredRelativePath` refuses them:
 * backslashes, absolute paths including a Windows drive letter, and `.` or `..`
 * segments. `C:/x` is the case the segment scan alone would miss, which is why
 * the drive-letter test is explicit.
 */
export function isScopePattern(input: string): boolean {
  if (typeof input !== "string" || input.length === 0) return false;
  if (input.includes(NUL)) return false;
  if (input.includes("\\")) return false;
  if (input.startsWith("!")) return false;
  if (ABSOLUTE_DRIVE_LETTER.test(input)) return false;
  for (const segment of input.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

/** A single scope pattern. */
export const scopePattern = z.string().refine(isScopePattern, {
  message:
    "must be a relative glob pattern: forward slashes only, no leading '!', no trailing slash (write 'src/**'), no '.' or '..' segments, not absolute, no NUL",
});

/**
 * A sorted, deduped pattern list that MAY be empty.
 *
 * Emptiness is meaningful in exactly one position, `ScopePathRules`, where an
 * empty `allowed` declares that no positive envelope was given. See the
 * empty-array policy in the contract document.
 */
export const sortedUniqueScopePatternArray = z
  .array(scopePattern)
  .refine(isSortedUniqueStringArray, {
    message: "must be sorted ascending, contain no duplicates, and contain only scope patterns",
  });

/**
 * A sorted, deduped pattern list that may NOT be empty.
 *
 * Used for every OPTIONAL pattern list. An empty optional array is a key that
 * looks deliberate and matches nothing, which passes an "at least one key"
 * refinement while expressing no constraint at all.
 */
export const nonEmptySortedUniqueScopePatternArray = sortedUniqueScopePatternArray.refine(
  (patterns) => patterns.length > 0,
  { message: "must not be empty: omit the key instead of declaring an empty list" },
);

/** A sorted, deduped, blank-free string list that may NOT be empty. */
export const nonEmptySortedUniqueStringArray = z
  .array(nonBlankString)
  .refine(isSortedUniqueStringArray, {
    message: "must be sorted ascending, contain no duplicates, and contain no blank strings",
  })
  .refine((values) => values.length > 0, {
    message: "must not be empty: omit the key instead of declaring an empty list",
  });

/**
 * Free text a user or an integration supplied, destined for a persisted
 * artifact and for a digest.
 *
 * Non-blank and NUL-free. `nonBlankString` is deliberately NOT widened to
 * reject NUL: it validates every artifact shipped in 0.8, so tightening it is a
 * separate change with its own compatibility question. Recorded here as an
 * observation rather than done as a drive-by.
 */
export const persistedFreeText = z
  .string()
  .refine((s) => s.trim().length > 0, { message: "must not be empty or whitespace-only" })
  .refine((s) => !s.includes(NUL), { message: "must not contain a NUL character" });

// =============================================================================
// Classification vocabulary
// =============================================================================

/**
 * How a change group stands relative to a scope contract.
 *
 * `unclassified` is not a hypothetical fourth state. It is what a path gets
 * when the contract declared NO positive envelope (`paths.allowed` empty) and
 * the path matches nothing else: the user named only what must not be touched
 * and declined to enumerate the rest. Without that reading the member would
 * have no producer.
 */
export const ScopeClassificationSchema = z.enum([
  "within_scope",
  "outside_scope",
  "protected",
  "unclassified",
]);
export type ScopeClassification = z.infer<typeof ScopeClassificationSchema>;

export const sortedUniqueScopeClassifications = z
  .array(ScopeClassificationSchema)
  .refine(isSortedUniqueStringArray, {
    message: "must be sorted ascending and contain no duplicates",
  })
  .refine((values) => values.length > 0, { message: "must not be empty" });

// =============================================================================
// The envelope
// =============================================================================

const SCOPE_PATH_RULES_SHAPE = {
  /**
   * The positive envelope. MAY be empty, which declares that no positive
   * envelope was given; a non-matching path is then `unclassified` rather than
   * `outside_scope`.
   */
  allowed: sortedUniqueScopePatternArray,
  /** Explicitly out of scope. Beats `allowed`. */
  denied: sortedUniqueScopePatternArray,
  /** Protected. Beats both of the above; precedence is stated in the contract. */
  protected: sortedUniqueScopePatternArray,
} as const;

export const ScopePathRulesSchema = z.strictObject(SCOPE_PATH_RULES_SHAPE);
export type ScopePathRules = z.infer<typeof ScopePathRulesSchema>;

const SCOPE_LIMITS_SHAPE = {
  /** Maximum contribution entries. `0` would mean "change nothing", hence positive. */
  max_files: z.int().positive().optional(),
  /** Maximum distinct `change_group_id` values. */
  max_change_groups: z.int().positive().optional(),
  /**
   * Maximum entries whose `operation` is `deleted`. `0` is meaningful ("delete
   * nothing"), hence nonnegative rather than positive.
   */
  max_deletions: z.int().nonnegative().optional(),
  /** Paths that may be modified but never deleted. */
  deletion_denied: nonEmptySortedUniqueScopePatternArray.optional(),
} as const;

/**
 * Budgets and deletion constraints.
 *
 * The three counting units are exactly the ones computable from
 * `SessionContributionFile.entries` with no new capture: entry count, distinct
 * `change_group_id`, and entries whose `operation` is `"deleted"`.
 *
 * There is deliberately NO line-count budget, although `content_delta` carries
 * hunks. A line budget invites two consumers to disagree about what a line is,
 * and nothing in 0.9 needs one.
 */
export const ScopeLimitsSchema = z
  .strictObject(SCOPE_LIMITS_SHAPE)
  .refine(
    (limits) =>
      limits.max_files !== undefined ||
      limits.max_change_groups !== undefined ||
      limits.max_deletions !== undefined ||
      limits.deletion_denied !== undefined,
    { message: "declares no limit: omit the key instead of declaring an empty object" },
  );
export type ScopeLimits = z.infer<typeof ScopeLimitsSchema>;

const DEPENDENCY_CONSTRAINTS_SHAPE = {
  /** Whether the session may add dependencies at all. */
  additions: z.enum(["allowed", "denied"]),
  /** Package names permitted even when `additions` is `denied`. */
  addition_allowlist: nonEmptySortedUniqueStringArray.optional(),
} as const;

/**
 * Dependency constraints.
 *
 * `additions` is a binary CONSTRAINT, not a decision: what happens when it is
 * violated is project policy's answer. An allowlist beside `allowed` would
 * express nothing, so it is refused there.
 */
export const DependencyConstraintsSchema = z
  .strictObject(DEPENDENCY_CONSTRAINTS_SHAPE)
  .refine((deps) => deps.additions === "denied" || deps.addition_allowlist === undefined, {
    message: "addition_allowlist is only meaningful when additions is 'denied'",
    path: ["addition_allowlist"],
  });
export type DependencyConstraints = z.infer<typeof DependencyConstraintsSchema>;

const SESSION_SCOPE_CONTRACT_SHAPE = {
  paths: ScopePathRulesSchema,
  limits: ScopeLimitsSchema.optional(),
  dependencies: DependencyConstraintsSchema.optional(),
} as const;

/**
 * The authoritative envelope.
 *
 * An EMPTY contract is unrepresentable, and that is how the zero-scope question
 * resolves structurally rather than by prose: "no scope" is always the absence
 * of `AuthoritySnapshot.scope`, never a contract that declares nothing. One
 * state, one spelling.
 *
 * There is no `contract_id`. Identity is the digest
 * (`scopeContractDigest` in `authority-digest.ts`); a second identifier would
 * need its own derivation and could disagree with the digest.
 */
export const SessionScopeContractSchema = z
  .strictObject(SESSION_SCOPE_CONTRACT_SHAPE)
  .refine(
    (contract) =>
      contract.paths.allowed.length > 0 ||
      contract.paths.denied.length > 0 ||
      contract.paths.protected.length > 0 ||
      contract.limits !== undefined ||
      contract.dependencies !== undefined,
    {
      message:
        "declares nothing: a contract with no patterns, no limits and no dependency constraints must not exist. Omit the scope instead",
    },
  );
export type SessionScopeContract = z.infer<typeof SessionScopeContractSchema>;

/**
 * Every constraint field the contract can express, as `<group>.<field>`, sorted.
 *
 * DERIVED from the shapes above so it cannot drift from them by omission. The
 * reason-code registry classifies each entry as directly evaluated or as a
 * modifier, and its test asserts exact coverage against THIS list, so a new
 * constraint field fails the build until it is classified.
 */
export const SCOPE_CONSTRAINT_FIELDS: readonly string[] = [
  ...Object.keys(SCOPE_PATH_RULES_SHAPE).map((key) => `paths.${key}`),
  ...Object.keys(SCOPE_LIMITS_SHAPE).map((key) => `limits.${key}`),
  ...Object.keys(DEPENDENCY_CONSTRAINTS_SHAPE).map((key) => `dependencies.${key}`),
].sort();

/**
 * Top-level contract keys, derived for the digest-coverage invariant.
 *
 * Exported as a list rather than read off the schema, because `.refine()`
 * wrapping makes `.shape` access a bet on a zod internal. The repository
 * already keeps a plain base object for this reason in `schemas.ts`.
 */
export const SESSION_SCOPE_CONTRACT_KEYS: readonly string[] = Object.keys(
  SESSION_SCOPE_CONTRACT_SHAPE,
).sort();

// =============================================================================
// Proposal, acceptance, authority
// =============================================================================

/**
 * Who proposed something. DESCRIPTIVE AND NOT AUTHENTICATED.
 *
 * Nothing verifies that an agent calling itself `claude` is that agent. This
 * field exists so a human reading session history can see where a proposal came
 * from, and it carries NO authority. A later surface must not read it as
 * provenance; `ResolvedRuleProvenance` is provenance.
 */
export const ScopeProposalSourceSchema = z.strictObject({
  kind: z.enum(["agent", "integration"]),
  id: persistedFreeText,
});
export type ScopeProposalSource = z.infer<typeof ScopeProposalSourceSchema>;

/**
 * A proposed contract. Carries NO authority whatsoever.
 *
 * Note what is absent: there is no acceptance field, so this value cannot be
 * used where an `AuthoritativeScope` is required. That is the enforcement.
 */
const SCOPE_PROPOSAL_SHAPE = {
  source: ScopeProposalSourceSchema,
  proposed_at: z.iso.datetime({ offset: true, precision: 0 }),
  contract: SessionScopeContractSchema,
} as const;

export const ScopeProposalSchema = z.strictObject(SCOPE_PROPOSAL_SHAPE);
export type ScopeProposal = z.infer<typeof ScopeProposalSchema>;

/** Top-level proposal keys, derived for the digest-coverage invariant. */
export const SCOPE_PROPOSAL_KEYS: readonly string[] = Object.keys(SCOPE_PROPOSAL_SHAPE).sort();

/**
 * The conversion event: how a contract BECAME authoritative.
 *
 * Named acceptance rather than authorization because it records an event, not a
 * capability. The three variants are the roadmap's three establishment routes
 * minus the zero-configuration one, which produces no contract at all and so
 * needs no variant here.
 *
 * `policy_accepted_proposal` carries the accepting rule, and
 * `AuthoritySnapshotSchema` refuses a snapshot whose accepting rule is not a
 * PERMITTING rule of the bound policy. See that module.
 */
export const ScopeAcceptanceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("user_declared"),
    authorized_at: z.iso.datetime({ offset: true, precision: 0 }),
  }),
  z.strictObject({
    kind: z.literal("user_accepted_proposal"),
    authorized_at: z.iso.datetime({ offset: true, precision: 0 }),
    proposal_digest: sha256ObjectRef,
  }),
  z.strictObject({
    kind: z.literal("policy_accepted_proposal"),
    authorized_at: z.iso.datetime({ offset: true, precision: 0 }),
    proposal_digest: sha256ObjectRef,
    accepting_rule: ResolvedRuleProvenanceSchema,
  }),
]);
export type ScopeAcceptance = z.infer<typeof ScopeAcceptanceSchema>;

/** An authoritative scope: a contract plus the event that authorized it. */
export const AuthoritativeScopeSchema = z.strictObject({
  contract: SessionScopeContractSchema,
  acceptance: ScopeAcceptanceSchema,
});
export type AuthoritativeScope = z.infer<typeof AuthoritativeScopeSchema>;
