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
// 0B argued this as assignability: `ScopeProposalSchema` had no `acceptance`
// field, so a proposal was not assignable to `AuthoritativeScopeSchema`.
//
// M 0.9.0 step 7 made the argument STRONGER by deleting the proposal type.
// An agent-proposed scope is not representable in the 0.9 vocabulary at all,
// and the only acceptance that exists is `config_declared`. So locked decision 1
// is not merely unreachable through a code path: there is no value to route.
// `ScopeAcceptanceSchema` carries the full reasoning, including why leaving the
// unsafe arm unproduced was insufficient given that `core.startSession` is a
// public injection route.

import { z } from "zod";
import { isSortedUniqueStringArray, nonBlankString } from "./atoms.js";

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
 * Characters that change a pattern's MEANING rather than matching themselves.
 * Refused outside a character class; see `isScopePattern` for the measurement
 * behind each one.
 */
const GROUPING_CHARACTERS: ReadonlySet<string> = new Set(["(", ")", "{", "}"]);

/**
 * The one option set every scope matcher in this repository compiles with.
 *
 * It lives here, beside the grammar it implements, because the two are a single
 * decision: `nonegate: true` is WHY a leading `!` is refused, and
 * `posixSlashes: true` is why a backslash is. Splitting the grammar from the
 * options across packages is how the five existing file-local copies happened.
 *
 * This module gains NO picomatch dependency. The value is a plain object, and
 * `@viberevert/core` is the package that hands it to picomatch. The AST
 * invariant in `packages/cli/test/picomatch-discovery.test.ts` permits an
 * IMPORTED canonical constant precisely so that a sixth copy is never required.
 */
export const SCOPE_MATCH_OPTIONS = {
  dot: true,
  nocase: false,
  posixSlashes: true,
  nonegate: true,
} as const;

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
 *
 * =============================================================================
 * The glob language is DECIDED, not inherited from picomatch
 * =============================================================================
 *
 * M 0.9.0 step 6. Supported: literal segments, `*`, `**`, `?`, and `[...]`
 * character classes. Refused OUTSIDE a character class: `(`, `)`, `{`, `}`.
 * Refused anywhere: a `[` that is never closed.
 *
 * Every one of those refusals was MEASURED against picomatch 4.0.4 under
 * `SCOPE_MATCH_OPTIONS`, not reasoned about:
 *
 *   - `app/(marketing)/**` matches NOTHING against `app/(marketing)/page.tsx`,
 *     because `(marketing)` compiles to a regex capture group. A declared
 *     pattern that can never fire is the defect shape 0.8.0-beta.2 shipped.
 *   - `app/(marketing)/page.tsx` does match itself, through picomatch's
 *     exact-string fast path, but it ALSO matches `app/marketing/page.tsx`
 *     through the regex. In a scope contract that is authorization widening: a
 *     path nobody declared reads as within scope. It is the worse of the two
 *     failures, and it is why accepting a bare `(` was rejected.
 *   - `app/[(]marketing[)]/**` matches `app/(marketing)/page.tsx` and does NOT
 *     match `app/marketing/page.tsx`. A Next.js route group IS therefore
 *     expressible, and this is the intentional spelling the refusal teaches.
 *     `app/[(]*[)]/**` works for a wildcard route group.
 *   - a bare `|` is LITERAL: `a|b` compiles to `a\|b` and matches `a|b`, not
 *     `a`. So it is accepted and needs no escape. A lone `)` is literal too,
 *     and is refused anyway, so the grammar is one symmetric rule rather than a
 *     spelling that half works and invites reliance on a picomatch accident.
 *
 * Refusing `(` outside a class also kills every extglob introducer, `?(`, `*(`,
 * `+(`, `@(` and `!(`, with one check instead of five. Refusing `{` kills brace
 * expansion, which is what keeps a total-pattern budget a budget at all: one
 * declared pattern could otherwise compile to many.
 *
 * =============================================================================
 * The class scan can only OVER-refuse, and that is proven rather than hoped
 * =============================================================================
 *
 * The scan enters a class on `[` and leaves on the first `]`. picomatch treats
 * `[]]` as a class CONTAINING `]`, so picomatch's class is always a superset of
 * this one and never a subset. Every character this scan judges to be inside a
 * class is inside for picomatch too, so the only possible divergence is
 * refusing something picomatch would have accepted. It cannot under-refuse,
 * which is the direction that would matter.
 */
export function isScopePattern(input: string): boolean {
  return scopePatternRejectionReason(input) === undefined;
}

/**
 * Why `input` is not a usable scope pattern, or `undefined` if it is one.
 *
 * The single authority: `isScopePattern` is defined in terms of this, so the
 * two cannot disagree. Exported because the compiled matcher in
 * `@viberevert/core` reports a per-pattern reason, and a generic "invalid
 * pattern" there would make the refusal unactionable.
 */
export function scopePatternRejectionReason(input: string): string | undefined {
  if (typeof input !== "string" || input.length === 0) {
    return "must not be empty";
  }
  if (input.includes(NUL)) {
    return "must not contain a NUL character";
  }
  if (input.includes("\\")) {
    return "must use forward slashes: a backslash is not a path separator here";
  }
  if (input.startsWith("!")) {
    return "must not start with '!': the locked matcher reads it as a literal character, not a negation";
  }
  if (ABSOLUTE_DRIVE_LETTER.test(input)) {
    return "must be repository-relative: a drive letter is not allowed";
  }
  for (const segment of input.split("/")) {
    if (segment === "") {
      return "must not contain an empty segment or a trailing slash: write 'src/**' for a directory";
    }
    if (segment === "." || segment === "..") {
      return "must not contain a '.' or '..' segment";
    }
  }
  return groupingRejectionReason(input);
}

/**
 * The grouping and character-class half of the scan. The `isScopePattern`
 * header carries the measured behavior behind each refusal, and the proof that
 * this scan can only over-refuse.
 */
function groupingRejectionReason(input: string): string | undefined {
  let inClass = false;
  let classOpenedAt = -1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (inClass) {
      if (ch === "]") {
        inClass = false;
      }
      continue;
    }
    if (ch === "[") {
      inClass = true;
      classOpenedAt = i;
      continue;
    }
    if (GROUPING_CHARACTERS.has(ch)) {
      return `must not contain '${ch}' outside a character class: write '[${ch}]' for a literal one`;
    }
  }
  if (inClass) {
    return `has a character class opened at index ${classOpenedAt} that is never closed with ']'`;
  }
  return undefined;
}

/**
 * A single scope pattern.
 *
 * `superRefine` rather than `refine` so the issue carries the SPECIFIC reason.
 * Config validation is the primary surface a bad pattern reaches, and a message
 * listing every rule leaves the author to work out which one they broke.
 * Verified not to change the node's constructor name, so the `config-docs`
 * walker in `@viberevert/core` is unaffected.
 */
export const scopePattern = z.string().superRefine((value, ctx) => {
  const reason = scopePatternRejectionReason(value);
  if (reason !== undefined) {
    ctx.addIssue({ code: "custom", message: reason });
  }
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

/**
 * Severity order for aggregating alias classifications into a group's.
 *
 * `protected` beats everything, which the published classification table
 * already states. `unclassified` ranks ABOVE `within_scope` because an alias
 * that was never declared must not let the group read as fully declared: the
 * group is the atomic unit recovery acts on, so its class has to be the most
 * severe thing in it.
 *
 * M 0.9.0 step 12 moved this here from `scope-evaluator.ts`. A reporter has to
 * recover a group's classification from stored path codes, and a second copy
 * of a precedence table in a second package is how a rendered report comes to
 * disagree with the evaluation it is rendering. It belongs beside the
 * vocabulary it orders.
 */
export const CLASSIFICATION_SEVERITY: Readonly<Record<ScopeClassification, number>> = {
  within_scope: 0,
  unclassified: 1,
  outside_scope: 2,
  protected: 3,
};

/**
 * The worst of several classifications, by `CLASSIFICATION_SEVERITY`.
 *
 * ONE owner of the protected-beats-outside-beats-unclassified-beats-inside
 * reduce, across every package. It had two copies inside the evaluator before
 * M 0.9.0 step 11 consolidated them, and step 12 moved the result here rather
 * than let the reporters add a third.
 *
 * The `within_scope` seed is never the answer on its own: a group exists
 * because an entry names it, so the input is never empty at any call site that
 * passes a group's aliases. Callers that may hold an empty list, such as a
 * reporter recovering classification from codes that may carry none, must
 * check emptiness themselves rather than read the seed as a verdict.
 */
export function worstScopeClassification(
  classifications: readonly ScopeClassification[],
): ScopeClassification {
  return classifications.reduce<ScopeClassification>(
    (worst, current) =>
      CLASSIFICATION_SEVERITY[current] > CLASSIFICATION_SEVERITY[worst] ? current : worst,
    "within_scope",
  );
}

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

const SESSION_SCOPE_CONTRACT_SHAPE = {
  paths: ScopePathRulesSchema,
  limits: ScopeLimitsSchema.optional(),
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
      contract.limits !== undefined,
    {
      message:
        "declares nothing: a contract with no patterns and no limits must not exist. Omit the scope instead",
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
// Acceptance and authority
// =============================================================================

/**
 * The event that made a contract authoritative.
 *
 * M 0.9.0 step 7 NARROWED this from a three-arm union to this one shape, and it
 * closed a defect rather than simplifying a design.
 *
 * The removed arms were `user_accepted_proposal` and `policy_accepted_proposal`.
 * The second was UNSOUND. `AuthoritySnapshotSchema` could check only that the
 * cited rule EXISTED in the bound policy and that its decision permitted; it
 * could never check that the rule had been evaluated against the proposal, and
 * NO predicate in the project-policy vocabulary can be. `paths`,
 * `scope_classification`, `change_types`, the risk fields, `protected_groups`
 * and `match_all` all describe a CHANGE. A proposed contract
 * is not a change, so there was nothing for a rule to match. Six of the eight
 * documented example policies end in `match_all: true -> ALLOW`, so each of
 * them would have authorized any agent-authored scope: the examples would have
 * been the vector.
 *
 * Leaving the arm unproduced was NOT enough. `core.startSession` is PUBLIC and
 * takes an `authoritySnapshot`, so a programmatic caller could have supplied
 * the unsafe arm and the schema would have accepted it. Declaring a state
 * unreachable while the public schema accepts it is not a claim this project
 * makes, so the state is unrepresentable instead.
 *
 * `user_accepted_proposal` went with it, for a different reason: there is no
 * pre-start acceptance channel at all. Step 10's expansion approvals are NOT
 * that channel. They are post-creation events bound to
 * `initial_authority_digest`, so they presuppose a snapshot that already exists
 * and cannot retroactively change it, which is exactly what makes the chain's
 * binding mean anything.
 *
 * ## One shape, not a union of one
 *
 * A `z.discriminatedUnion` with a single member reads as "there are variants"
 * when there is one. The `kind` field stays, so a reader switches on it
 * identically and a future arm turns this back into a union. That is a schema
 * change and it carries the version bump it needs.
 *
 * ## What `config_declared` claims, and what it does not
 *
 * M 0.9.0 step 10a RENAMED this from `user_declared`. The header already said
 * it was not proof of human authorship, and that was the problem: persisted
 * machine vocabulary should not need a caveat to undo its ordinary meaning. A
 * reader who sees `user_declared` and never reads this paragraph concludes
 * something the record cannot support. `config_declared` says what is actually
 * known. The authority-bearing `1.1` session shape has not shipped, so this was
 * the last cheap point to correct it.
 *
 * It records that the contract arrived through the project's own configuration
 * rather than as an agent proposal. It is NOT proof a human authored it: an
 * agent with write access can edit `.viberevert.yml` before `start`. The same
 * limit as the capture channel on session intent, for the same reason, and
 * 1.0.0's trust anchor owns the difference.
 *
 * `authorized_at` is THE TIME THIS CONFIGURATION WAS BOUND FOR THE SESSION, not
 * the time anything was authored. It comes from the resolving operation's single
 * injected clock and is never accepted from configuration, because a
 * configuration-supplied timestamp could backdate the binding.
 */
export const ScopeAcceptanceSchema = z.strictObject({
  kind: z.literal("config_declared"),
  authorized_at: z.iso.datetime({ offset: true, precision: 0 }),
});
export type ScopeAcceptance = z.infer<typeof ScopeAcceptanceSchema>;

/**
 * An authoritative scope: a contract plus the event that authorized it.
 *
 * ## Why the agent cannot authorize its own scope, as a TYPE
 *
 * 0B argued this as an assignability property: a proposal carried no
 * `acceptance` field, so it was not assignable here. Step 7 made the argument
 * stronger by deleting the proposal type outright. An agent-proposed scope is
 * now NOT REPRESENTABLE in the 0.9 vocabulary, so there is no value to keep out
 * of this position.
 *
 * ## The programmatic trust boundary
 *
 * `core.startSession({ authoritySnapshot })` is a TRUSTED-HOST INJECTION ROUTE
 * and stays one: it persists what it is handed and verifies only that what it
 * wrote is what it was given. Configuration is the only CLI route, NOT the only
 * possible package-level route, so a programmatic caller must never pass an
 * agent-controlled snapshot. What the narrowing bounds is the damage: no arm
 * exists that would let an injected snapshot cite a policy rule as its
 * authorization.
 */
export const AuthoritativeScopeSchema = z.strictObject({
  contract: SessionScopeContractSchema,
  acceptance: ScopeAcceptanceSchema,
});
export type AuthoritativeScope = z.infer<typeof AuthoritativeScopeSchema>;
