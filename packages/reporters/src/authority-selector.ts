// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Whether a suggested next action can be printed, and what it is.
//
// M 0.9.0 step 12.
//
// =============================================================================
// A printed command is a PROMISE, so it is offered only when it is exact
// =============================================================================
//
// `--only` matches through picomatch (`PICOMATCH_OPTIONS` in
// `check-orchestration.ts`), with `nonegate: true` and everything else live:
// braces, extglob, character classes, `*` and `?` all have meaning. So a path
// pasted into a `--only` selector is a GLOB, not a literal, and a path
// containing `[` or `*` would select something other than itself.
//
// A rollback command that removes the wrong changes is worse than no command,
// so the renderer offers one only when it can prove the selector is exact:
//
//   1. The alias matches a narrow allowlist with NO glob metacharacter in it,
//      so picomatch reads the whole string literally.
//   2. The alias belongs to exactly ONE group in this report. The allowlist
//      alone does not establish this: `GroupEvidenceSchema` refines path
//      uniqueness WITHIN a group, and nothing forbids the same alias appearing
//      in two groups, so a schema-valid report can carry an ambiguous alias.
//   3. The report says rollback is available at all.
//
// When any of those fails, the section still NAMES the groups. It just does
// not print a command, and it says why. Naming a group is a fact from the
// report; printing a command is a claim about what will happen.
//
// =============================================================================
// Why the allowlist, and not shell quoting
// =============================================================================
//
// Quoting was tried and rejected. Single quotes are not argument quoting in
// Windows `cmd.exe`, so a printed `--only 'src/a[1].ts'` is correct on a POSIX
// shell and passes the quotes through as literal characters on `cmd.exe`. The
// renderer does not know which shell the reader uses, and printing a command
// that is right on one and wrong on another is the failure this guard exists
// to prevent. A narrow space-free allowlist is shell-neutral, so the selector
// is printed UNQUOTED and means the same thing everywhere.

import type { ReportFile } from "@viberevert/session-format";
import { reportChangeGroups, unwaivedScopeViolationGroups } from "@viberevert/session-format";

/**
 * Aliases that are safe to print unquoted as an exact `--only` selector.
 *
 * Deliberately narrower than "a valid path". It admits no space (shell
 * splitting), no quote, no shell metacharacter, and no glob metacharacter:
 * `*`, `?`, `[`, `]`, `{`, `}`, `!`, `(`, `)`, `+` and `@` are all absent, so
 * picomatch has nothing to interpret. `-` is glob-significant only inside a
 * character class, which cannot form without `[`, and the first character may
 * not be `-` or `/` so the string can never be read as an option or an
 * absolute path.
 */
const EXACT_SELECTOR_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

/** Whether this alias is safe to print unquoted and is read literally. */
export function isExactSelector(alias: string): boolean {
  return EXACT_SELECTOR_PATTERN.test(alias);
}

/**
 * Every alias that names exactly one change group in this report.
 *
 * Built once per render. A group's aliases are unique within the group, so an
 * alias seen twice came from two groups and is excluded.
 */
function aliasesNamingOneGroup(report: ReportFile): ReadonlyMap<string, string> {
  const owner = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const event of report.integrity_events ?? []) {
    if (event.subject.kind !== "change_groups") continue;
    for (const group of event.subject.groups) {
      for (const path of group.paths) {
        const seen = owner.get(path.path);
        if (seen !== undefined && seen !== group.change_group_id) ambiguous.add(path.path);
        else owner.set(path.path, group.change_group_id);
      }
    }
  }
  for (const alias of ambiguous) owner.delete(alias);
  return owner;
}

/**
 * What the reader can be offered, as four distinct states.
 *
 * `not_exact` is NOT a degraded `offerable`. It means the groups are known and
 * named but no selector reaches them unambiguously, and the honest output says
 * so rather than printing a command that might select the wrong thing.
 */
export type RecoveryAssessment =
  | {
      /** No group carries an unresolved scope violation. */
      readonly kind: "nothing_to_recover";
    }
  | {
      /** The report itself says recovery is not available for this base. */
      readonly kind: "rollback_unavailable";
      readonly groups: readonly string[];
    }
  | {
      /** Known groups, but no alias is both exact and unambiguous. */
      readonly kind: "not_exact";
      readonly groups: readonly string[];
    }
  | {
      readonly kind: "offerable";
      readonly groups: readonly string[];
      /** One safely printable alias per group, sorted, selecting exactly it. */
      readonly selectors: readonly string[];
    };

/**
 * What to offer the reader, derived from this report alone.
 *
 * Consumes `unwaivedScopeViolationGroups`, which is the set still carrying an
 * unresolved violation. That set is deliberately not called "recoverable": the
 * three further conditions above are what turn a violation into an offer, and
 * they are answered here.
 *
 * A group is offerable only when it has at least one alias that is exact AND
 * unambiguous. A group whose every alias is unsafe makes the whole assessment
 * `not_exact`, rather than silently dropping that group from a command that
 * claims to cover the violations: a partial command presented as the fix is
 * the worse failure.
 */
export function recoveryAssessment(report: ReportFile): RecoveryAssessment {
  const violating = [...unwaivedScopeViolationGroups(report)].sort();
  if (violating.length === 0) return { kind: "nothing_to_recover" };
  if (!report.report.rollback_available) {
    return { kind: "rollback_unavailable", groups: violating };
  }

  const owner = aliasesNamingOneGroup(report);
  const byGroup = new Map<string, string[]>();
  for (const [alias, groupId] of owner) {
    if (!isExactSelector(alias)) continue;
    const existing = byGroup.get(groupId);
    if (existing === undefined) byGroup.set(groupId, [alias]);
    else existing.push(alias);
  }

  const selectors: string[] = [];
  for (const groupId of violating) {
    const candidates = byGroup.get(groupId);
    if (candidates === undefined || candidates.length === 0) {
      return { kind: "not_exact", groups: violating };
    }
    // The first in sort order, deterministically. Any one of them selects the
    // whole group, because selection is group-atomic.
    selectors.push([...candidates].sort()[0] as string);
  }
  return { kind: "offerable", groups: violating, selectors: selectors.sort() };
}

/**
 * Whether this report names any change group at all.
 *
 * Used to tell "authority was evaluated and had nothing to judge" apart from
 * "no authority was bound", which the binding's presence answers separately.
 */
export function reportNamesAnyGroup(report: ReportFile): boolean {
  return reportChangeGroups(report).size > 0;
}
