// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The session scope contract, in its INPUT form: what a user writes under
// `session_scope` in `.viberevert.yml`.
//
// M 0.9.0 step 7. The authoritative form lives in
// `@viberevert/session-format`'s `scope-contract.ts`, and
// `authority-resolve.ts` is the single translation between them.
//
// =============================================================================
// Why the user-provided route is a CONFIG key and not a flag
// =============================================================================
//
// A per-invocation `--scope` flag would mean retyping the envelope at every
// `start`, which means it goes unused. Configuration plus a snapshot taken at
// session start IS the per-session binding: the snapshot freezes the envelope,
// so an edit made during the session cannot change what that session is judged
// against. That is exactly the configuration-drift guarantee 0.9 makes, and it
// is why a project-level default envelope is coherent with "scope is per
// session": what is per session is the BINDING, not the authoring.
//
// =============================================================================
// What `user_declared` claims, and what it does not
// =============================================================================
//
// Arriving through this key records that the contract came through the
// project's own configuration rather than as an agent proposal. It is NOT proof
// a human authored it: an agent with write access can edit `.viberevert.yml`
// before `start`. The same limit as the capture channel on session intent, for
// the same reason, and 1.0.0's trust anchor owns the difference. The contract
// documentation says so rather than implying more.
//
// There is deliberately NO proposal surface. Both proposal acceptance arms were
// removed in this step: no predicate in the project-policy vocabulary describes
// a proposed CONTRACT, so no rule could ever soundly accept one. See
// `ScopeAcceptanceSchema` for the full reasoning.
//
// =============================================================================
// Three properties carried over from the policy input form
// =============================================================================
//
//   1. AUTHOR ORDER IN, canonical order out. The authoritative atoms require
//      sorted arrays because that is what makes the scope digest canonical.
//      The resolver sorts; requiring sorted input would be hostile for no gain.
//   2. DUPLICATES ARE REFUSED, not deduped. A duplicate is a typo and only the
//      author knows which of the two they meant.
//   3. ONE pattern grammar. `scopePatternInput` from the policy surface is
//      reused verbatim, so the measured glob rules, the per-pattern limits and
//      the trial compile are one implementation and not two.
//
// =============================================================================
// Why there is no contract-wide pattern total
// =============================================================================
//
// The policy surface needs `MAX_TOTAL_SCOPE_PATTERNS` because its rule count
// multiplies its per-rule lists. A contract has exactly four pattern lists, so
// the per-list cap already bounds it at four times that cap. A second number
// would add a limit that can never bind before the first one does.

import { type SessionScopeContract, SessionScopeContractSchema } from "@viberevert/session-format";
import { z } from "zod";
import { MAX_PATTERNS_PER_LIST, scopePatternInput } from "./project-policy-input.js";

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

/** A pattern list as written: any order, no duplicates, bounded. MAY be empty. */
const writtenPatternList = z
  .array(scopePatternInput)
  .refine((values) => !hasDuplicates(values), {
    message: "must not repeat a pattern: a duplicate is a typo, not a stronger rule",
  })
  .refine((values) => values.length <= MAX_PATTERNS_PER_LIST, {
    message: `must contain at most ${MAX_PATTERNS_PER_LIST} patterns`,
  });

/** A non-empty written pattern list, for the keys where emptiness is meaningless. */
const nonEmptyWrittenPatternList = writtenPatternList.refine((values) => values.length > 0, {
  message: "must not be empty: omit the key instead of declaring an empty list",
});

const writtenStringList = z
  .array(z.string().refine((s) => s.trim().length > 0, { message: "must not be blank" }))
  .refine((values) => values.length > 0, {
    message: "must not be empty: omit the key instead of declaring an empty list",
  })
  .refine((values) => !hasDuplicates(values), { message: "must not repeat an entry" });

/**
 * The three path rules as written.
 *
 * All three are OPTIONAL here and required in the authoritative form, where an
 * absent one resolves to `[]`. The default is declared in `docs/config.md`
 * rather than left implicit, which is the distinction this file's sibling
 * `config.ts` draws about `verify.commands.args`: an obscured default is the
 * problem, a documented one is not. Requiring an author to write two empty
 * arrays to declare one rule would invite copy-paste mistakes instead.
 *
 * `allowed` may legitimately be EMPTY WHEN WRITTEN, and that is not the same as
 * absent at the contract level: an empty positive envelope declares that none
 * was given, so a non-matching path is `unclassified` rather than
 * `outside_scope`. Absence of the whole `session_scope` key is the only
 * spelling of "no scope".
 */
const SCOPE_PATH_RULES_INPUT_SHAPE = {
  allowed: writtenPatternList.optional(),
  denied: writtenPatternList.optional(),
  protected: writtenPatternList.optional(),
} as const;

export const ScopePathRulesInputSchema = z.strictObject(SCOPE_PATH_RULES_INPUT_SHAPE);

const SCOPE_LIMITS_INPUT_SHAPE = {
  max_files: z.int().positive().optional(),
  max_change_groups: z.int().positive().optional(),
  /** `0` is meaningful ("delete nothing"), hence nonnegative not positive. */
  max_deletions: z.int().nonnegative().optional(),
  deletion_denied: nonEmptyWrittenPatternList.optional(),
} as const;

export const ScopeLimitsInputSchema = z
  .strictObject(SCOPE_LIMITS_INPUT_SHAPE)
  .refine(
    (limits) =>
      limits.max_files !== undefined ||
      limits.max_change_groups !== undefined ||
      limits.max_deletions !== undefined ||
      limits.deletion_denied !== undefined,
    { message: "declares no limit: omit the key instead of declaring an empty block" },
  );

const DEPENDENCY_CONSTRAINTS_INPUT_SHAPE = {
  additions: z.enum(["allowed", "denied"]),
  addition_allowlist: writtenStringList.optional(),
} as const;

export const DependencyConstraintsInputSchema = z
  .strictObject(DEPENDENCY_CONSTRAINTS_INPUT_SHAPE)
  .refine((deps) => deps.additions === "denied" || deps.addition_allowlist === undefined, {
    message: "addition_allowlist is only meaningful when additions is 'denied'",
    path: ["addition_allowlist"],
  });

const SESSION_SCOPE_INPUT_SHAPE = {
  paths: ScopePathRulesInputSchema.optional(),
  limits: ScopeLimitsInputSchema.optional(),
  dependencies: DependencyConstraintsInputSchema.optional(),
} as const;

/**
 * A session scope contract as written.
 *
 * The "declares nothing" refusal is repeated here rather than left to the
 * authoritative schema, so the message names `session_scope` and arrives from
 * `loadConfig` where the author can act on it, instead of surfacing later as a
 * resolver failure about a different schema.
 */
export const SessionScopeInputSchema = z
  .strictObject(SESSION_SCOPE_INPUT_SHAPE)
  .refine(
    (scope) =>
      (scope.paths?.allowed?.length ?? 0) > 0 ||
      (scope.paths?.denied?.length ?? 0) > 0 ||
      (scope.paths?.protected?.length ?? 0) > 0 ||
      scope.limits !== undefined ||
      scope.dependencies !== undefined,
    {
      message:
        "declares nothing: a scope with no patterns, no limits and no dependency constraints must not exist. Omit session_scope instead",
    },
  );
export type SessionScopeInput = z.infer<typeof SessionScopeInputSchema>;

/** Input keys, derived for the classification invariant. */
export const SESSION_SCOPE_INPUT_KEYS: readonly string[] =
  Object.keys(SESSION_SCOPE_INPUT_SHAPE).sort();

function sortedCopy(values: readonly string[]): string[] {
  return [...values].sort();
}

/**
 * Resolves a written scope into the authoritative contract.
 *
 * TOTAL given a valid input, and it proves that rather than claiming it: the
 * return value is parsed through `SessionScopeContractSchema`, so a canonical
 * ordering mistake here becomes a loud failure instead of a contract whose
 * digest nothing can reproduce.
 *
 * Patterns are sorted and never trimmed. A leading space can name a real file,
 * so rewriting the author's own declaration is exactly what this codebase
 * refuses to do; duplicates were already refused by the input schema, so there
 * is nothing to collapse either.
 */
export function resolveSessionScopeContract(input: SessionScopeInput): SessionScopeContract {
  const paths = {
    allowed: sortedCopy(input.paths?.allowed ?? []),
    denied: sortedCopy(input.paths?.denied ?? []),
    protected: sortedCopy(input.paths?.protected ?? []),
  };
  // No hand-rolled sortedness check here. `SessionScopeContractSchema.parse`
  // below already enforces it through the authoritative atoms, and a second
  // check is a second thing that can disagree with the schema.
  return SessionScopeContractSchema.parse({
    paths,
    ...(input.limits !== undefined
      ? {
          limits: {
            ...(input.limits.max_files !== undefined ? { max_files: input.limits.max_files } : {}),
            ...(input.limits.max_change_groups !== undefined
              ? { max_change_groups: input.limits.max_change_groups }
              : {}),
            ...(input.limits.max_deletions !== undefined
              ? { max_deletions: input.limits.max_deletions }
              : {}),
            ...(input.limits.deletion_denied !== undefined
              ? { deletion_denied: sortedCopy(input.limits.deletion_denied) }
              : {}),
          },
        }
      : {}),
    ...(input.dependencies !== undefined
      ? {
          dependencies: {
            additions: input.dependencies.additions,
            ...(input.dependencies.addition_allowlist !== undefined
              ? { addition_allowlist: sortedCopy(input.dependencies.addition_allowlist) }
              : {}),
          },
        }
      : {}),
  });
}
