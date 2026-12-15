// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// What a report's authority evaluation says, as one derived view that both
// human renderers consume.
//
// M 0.9.0 step 12.
//
// =============================================================================
// One derivation, two renderers
// =============================================================================
//
// The terminal and markdown renderers differ in layout and in escaping, and in
// nothing else. A report whose terminal output said one thing and whose
// markdown output said another would be two reports, so the FACTS are derived
// once here and each renderer only formats them.
//
// =============================================================================
// Three derivations, three statements, never collapsed
// =============================================================================
//
// Classification and violation candidacy are ORTHOGONAL axes, which was the
// sharpest thing the design review caught. An in-scope deletion of a path
// marked `deletion_denied` classifies `within_scope` and is nonetheless a
// scope violation: the first answers where the group sits in the envelope, the
// second answers whether the authority faulted it. A view that derived one
// from the other would both undercount violations and mislabel the groups it
// did count.
//
// So there are three separate derivations and three separate output
// statements:
//
//   1. `classificationCounts` partition the groups by where they sit. DISJOINT:
//      every group contributes to exactly one bucket, via the single severity
//      table in `worstScopeClassification`. A rename with one alias inside the
//      envelope and one outside counts ONCE, as the worse of the two.
//   2. `violationCount` counts groups the authority faulted and no waiver has
//      cleared, through `authorityViolationCandidacy`.
//   3. `waivedViolationCount` counts faulted groups a waiver HAS cleared.
//
// A group can appear in (1) and in (2). That is not double counting: they are
// answers to different questions, printed as different sentences.
//
// =============================================================================
// Bounded output, complete JSON
// =============================================================================
//
// A contribution can hold thousands of change groups, and a human section that
// printed a row for each would be unusable. Rows are capped and the remainder
// is reported as a count, ordered so the rows a reader needs come first. The
// JSON renderer is untouched and stays complete: bounding is a presentation
// decision and must never be a data loss.
//
// =============================================================================
// Threshold filtering cannot hide any of this
// =============================================================================
//
// `applyThreshold` rebuilds `report.results` and spreads the rest of the
// wrapper, so `integrity_events` and `authority_evaluation_binding` pass
// through untouched. The authority section is therefore threshold-immune by
// construction rather than by a guard, which is the stronger arrangement: a
// reader who raises the threshold to quieten findings does not thereby hide
// that the agent left its scope.

import type {
  EventFinding,
  EventSubject,
  IntegrityEvent,
  ReportFile,
  ScopeClassification,
} from "@viberevert/session-format";
import {
  appliedWideningCount,
  authorityViolationCandidacy,
  groupClassification,
} from "@viberevert/session-format";

import { CLASSIFICATION_COPY, DECISION_COPY, UNDECIDED_OUTCOME_COPY } from "./authority-copy.js";
import { type RecoveryAssessment, recoveryAssessment } from "./authority-selector.js";

/**
 * How many change-group rows a human section prints.
 *
 * A fixed constant rather than a terminal-height probe, matching the fixed
 * 80-column layout lock: a renderer that varies with the environment cannot
 * have a golden fixture.
 */
export const AUTHORITY_GROUP_DISPLAY_CAP = 20;

/** Why a row sorts where it does. Lower comes first. */
export type AuthorityRowRank = 0 | 1 | 2;

export interface AuthorityGroupRow {
  readonly changeGroupId: string;
  /** Every alias, so a rename shows both names. */
  readonly paths: readonly string[];
  /** `undefined` when no scope was declared, never defaulted to inside. */
  readonly classification: ScopeClassification | undefined;
  /** Plain English for `classification`, or the no-scope statement. */
  readonly classificationText: string;
  /** Whether the authority faulted this group, waiver or no waiver. */
  readonly faulted: boolean;
  /** The sequence of the waiver that cleared it, when one did. */
  readonly waivedBy: number | undefined;
  /** Plain English for what the policy concluded. */
  readonly outcomeText: string;
  /** Rule ids that could reach a policy predicate, sorted. */
  readonly eligibleRuleIds: readonly string[];
  /**
   * Rule ids deliberately excluded from policy evaluation, sorted.
   *
   * The step-8 control. Task-text drift is the live example: it reads the
   * intent string, and intent is never an authoritative policy input, so its
   * findings are carried as CONTEXT and must be shown as context. A reader who
   * saw them beside the eligible rules with no distinction would believe the
   * decision rested on them.
   */
  readonly contextOnlyRuleIds: readonly string[];
  readonly rank: AuthorityRowRank;
}

export interface AuthorityBudgetRow {
  readonly constraint: "max_files" | "max_change_groups" | "max_deletions";
  readonly limit: number;
  readonly actual: number;
  readonly contributingGroupCount: number;
}

export interface AuthorityView {
  /** Whether the bound authority declared a scope envelope at all. */
  readonly scopeDeclared: boolean;
  /** Applied authority records that governed this evaluation. */
  readonly appliedCount: number;
  /** Of those, how many WIDENED the declared scope. */
  readonly wideningCount: number;
  /** Of those, how many were waivers. */
  readonly waiverCount: number;
  /** Groups per class. Disjoint, and summing to `groupCount`. */
  readonly classificationCounts: Readonly<Record<ScopeClassification, number>>;
  /** Groups nothing classified, because no scope was declared. */
  readonly notClassifiedCount: number;
  readonly groupCount: number;
  /** Faulted groups with no waiver. */
  readonly violationCount: number;
  /** Faulted groups a waiver has cleared. */
  readonly waivedViolationCount: number;
  readonly rows: readonly AuthorityGroupRow[];
  /** Groups beyond the display cap. Named as a count, never dropped silently. */
  readonly hiddenRowCount: number;
  readonly budgets: readonly AuthorityBudgetRow[];
  readonly recovery: RecoveryAssessment;
}

const EMPTY_COUNTS: Readonly<Record<ScopeClassification, number>> = {
  within_scope: 0,
  outside_scope: 0,
  protected: 0,
  unclassified: 0,
};

function outcomeText(event: IntegrityEvent): string {
  const outcome = event.outcome;
  if (outcome.kind === "decided") {
    // Composed rather than looked up: the wording depends on the decision AND
    // the rule that produced it, and the rule id is the user's own string.
    return `${DECISION_COPY[outcome.decision]} (rule ${outcome.rule.rule_id})`;
  }
  return UNDECIDED_OUTCOME_COPY[outcome.kind];
}

function findingsForGroup(
  findings: readonly EventFinding[],
  groupId: string,
): { readonly eligible: readonly string[]; readonly contextOnly: readonly string[] } {
  const eligible = new Set<string>();
  const contextOnly = new Set<string>();
  for (const finding of findings) {
    if (!finding.attributed_change_group_ids.includes(groupId)) continue;
    if (finding.eligibility === "authoritative_policy_eligible") eligible.add(finding.rule_id);
    else contextOnly.add(finding.rule_id);
  }
  return { eligible: [...eligible].sort(), contextOnly: [...contextOnly].sort() };
}

/**
 * Rank a row so the rows a reader needs are the ones that survive the cap.
 *
 * Unresolved violations first, then waived ones, then everything else. Within
 * a rank, change-group id ascending, which is deterministic and matches the
 * order every other set in these artifacts uses.
 */
function rankOf(faulted: boolean, waived: boolean): AuthorityRowRank {
  if (faulted && !waived) return 0;
  if (faulted) return 1;
  return 2;
}

function budgetRow(
  subject: Extract<EventSubject, { kind: "authority_budget" }>,
): AuthorityBudgetRow {
  return {
    constraint: subject.constraint,
    limit: subject.limit,
    actual: subject.actual,
    contributingGroupCount: subject.contributing_change_group_ids.length,
  };
}

/**
 * Derive the authority view, or `undefined` when there is no authority.
 *
 * `undefined` means no bound authority OR no evaluation, which the report
 * spells as both `integrity_events` and `authority_evaluation_binding` absent.
 * It is NOT the same as an evaluation that found nothing: that spells itself as
 * a binding present with `integrity_events: []`, and produces a view whose
 * `groupCount` is zero. The renderers print a section in the second case and
 * no section at all in the first, because a session with no authority has
 * nothing to disclose and a zero-config user must not be shown an empty
 * authority heading (release gate 9).
 */
export function buildAuthorityView(file: ReportFile): AuthorityView | undefined {
  const binding = file.authority_evaluation_binding;
  const events = file.integrity_events;
  if (binding === undefined || events === undefined) return undefined;

  const counts: Record<ScopeClassification, number> = { ...EMPTY_COUNTS };
  let notClassifiedCount = 0;
  let violationCount = 0;
  let waivedViolationCount = 0;
  const rows: AuthorityGroupRow[] = [];
  const budgets: AuthorityBudgetRow[] = [];

  for (const event of events) {
    if (event.subject.kind === "authority_budget") {
      budgets.push(budgetRow(event.subject));
      continue;
    }
    const text = outcomeText(event);
    for (const group of event.subject.groups) {
      // THREE independent derivations. See the module header for why none of
      // them is computed from another.
      const classification = groupClassification(group);
      const faulted = authorityViolationCandidacy(group);
      const waived = group.waived_by_sequence !== undefined;

      if (classification === undefined) notClassifiedCount += 1;
      else counts[classification] += 1;
      if (faulted && waived) waivedViolationCount += 1;
      else if (faulted) violationCount += 1;

      const attributed = findingsForGroup(event.findings, group.change_group_id);
      rows.push({
        changeGroupId: group.change_group_id,
        paths: group.paths.map((p) => p.path),
        classification,
        classificationText:
          classification === undefined
            ? "not classified, because this session declared no scope"
            : CLASSIFICATION_COPY[classification],
        faulted,
        waivedBy: group.waived_by_sequence,
        outcomeText: text,
        eligibleRuleIds: attributed.eligible,
        contextOnlyRuleIds: attributed.contextOnly,
        rank: rankOf(faulted, waived),
      });
    }
  }

  rows.sort((a, b) =>
    a.rank !== b.rank
      ? a.rank - b.rank
      : a.changeGroupId < b.changeGroupId
        ? -1
        : a.changeGroupId > b.changeGroupId
          ? 1
          : 0,
  );

  const applied = binding.applied_authority_events;
  const wideningCount = appliedWideningCount(binding);
  return {
    // Presence of the governing digest is exactly "the authority declared a
    // scope", which the schema refines against the snapshot. A reader never
    // sees the digest itself.
    scopeDeclared: binding.governing_scope_digest !== undefined,
    appliedCount: applied.length,
    wideningCount,
    // Derived by SUBTRACTION from the complete list, which is sound only
    // because every applied record now states its mode: the two modes
    // partition the list. The groups' own `waived_by_sequence` values are a
    // LOWER bound and would have understated this, because a waiver covering
    // groups absent from this report leaves no trace in it.
    waiverCount: applied.length - wideningCount,
    classificationCounts: counts,
    notClassifiedCount,
    groupCount: rows.length,
    violationCount,
    waivedViolationCount,
    rows: rows.slice(0, AUTHORITY_GROUP_DISPLAY_CAP),
    hiddenRowCount: Math.max(0, rows.length - AUTHORITY_GROUP_DISPLAY_CAP),
    budgets,
    recovery: recoveryAssessment(file),
  };
}
