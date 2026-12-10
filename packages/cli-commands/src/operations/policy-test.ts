// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// `viberevert policy test`: a hypothetical subject through the REAL evaluator.
//
// M 0.9.0 step 11.
//
// =============================================================================
// What this operation does and does not own
// =============================================================================
//
// It owns input handling: normalising paths, refusing duplicates, and turning
// three risk states into the one `GroupFacts.risk` value. It owns the JSON
// shape, where every unknown is explicit.
//
// It owns NO evaluation logic. `evaluateHypothetical` runs `evaluateRule` over
// `rulesInPrecedenceOrder`, and the classification precedence has exactly one
// owner inside the evaluator. Reproducing either here would create a second
// answer to "which rule governs", which is the defect the parity test exists to
// make impossible.
//
// =============================================================================
// Three risk states, and why the middle one needs a flag
// =============================================================================
//
//   omitted      UNKNOWN. Both risk predicates are `not_evaluable`.
//   --risk none  KNOWN AND EMPTY. `risk_at_or_above` is a definite
//                `not_matched`, which is what a real evaluation with no
//                eligible finding concludes.
//   --risk high  at-or-above.
//
// Without `none` the operator could not express "assume the finding stream is
// empty", which is the single most common real case, and omission would have
// had to stand in for it. Omission standing in for a definite answer is exactly
// what this milestone keeps refusing to ship.

import { loadConfig, resolveProjectPolicy, resolveSessionScopeContract } from "@viberevert/core";
import {
  type ContributionOperation,
  isSafeStoredRelativePath,
  type PolicyDecision,
  type RiskLevel,
  RiskLevelSchema,
  type ScopeClassification,
} from "@viberevert/session-format";

import {
  evaluateHypothetical,
  type HypotheticalVerdict,
  type PredicateFieldVerdict,
} from "../scope-evaluator.js";

/** Every change type a hypothetical subject may claim, from the contribution vocabulary. */
export const TESTABLE_CHANGE_TYPES: readonly ContributionOperation[] = [
  "added",
  "deleted",
  "modified",
  "renamed",
];

/** `none` is CLI-only and has no persisted spelling. See the header. */
export const RISK_INPUT_NONE = "none" as const;

export const POLICY_TEST_REFUSALS = [
  "no_project_policy",
  "no_paths",
  "duplicate_path",
  "invalid_path",
  "duplicate_change_type",
  "invalid_change_type",
  "invalid_risk",
  "invalid_pattern",
] as const;
export type PolicyTestRefusalCode = (typeof POLICY_TEST_REFUSALS)[number];

export interface PolicyTestRefusal {
  readonly code: PolicyTestRefusalCode;
  readonly detail?: string;
  readonly field?: string;
}

export interface PolicyTestInput {
  readonly repoRoot: string;
  /** Raw, as typed. Normalised and validated here. */
  readonly paths: readonly string[];
  readonly changeTypes: readonly string[];
  /** `undefined` means the flag was omitted, which means UNKNOWN. */
  readonly risk?: string;
}

export type PolicyTestOutcome =
  | {
      readonly outcome: "evaluated";
      readonly subject: {
        readonly paths: readonly string[];
        readonly change_types: readonly ContributionOperation[];
        /** `null` means unknown, `"none"` means known and empty. */
        readonly risk: RiskLevel | "none" | null;
      };
      readonly verdict: HypotheticalVerdict;
    }
  | { readonly outcome: "refused"; readonly refusal: PolicyTestRefusal };

function refuse(
  code: PolicyTestRefusalCode,
  extra: Omit<PolicyTestRefusal, "code"> = {},
): { readonly outcome: "refused"; readonly refusal: PolicyTestRefusal } {
  return { outcome: "refused", refusal: { code, ...extra } };
}

/**
 * Normalise one path the way a real contribution entry is normalised.
 *
 * Backslashes become forward slashes so a Windows operator can paste a path
 * they copied from their shell, and the result must satisfy the same
 * `isSafeStoredRelativePath` predicate the session schemas enforce. A subject
 * built from a path no contribution could contain would answer a question about
 * a session that cannot exist.
 */
function normalisePath(raw: string): string | undefined {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  return isSafeStoredRelativePath(trimmed) ? trimmed : undefined;
}

/**
 * Evaluate a hypothetical subject against the LIVE configuration.
 *
 * Live, and the renderer says so: this answers what a session started now
 * would be judged by, not what any existing session is judged by. A session's
 * own policy is `policy explain --session`.
 */
export async function runPolicyTest(input: PolicyTestInput): Promise<PolicyTestOutcome> {
  // ---- paths: normalise, refuse duplicates, sort ---------------------------
  if (input.paths.length === 0) {
    return refuse("no_paths");
  }
  const paths: string[] = [];
  for (const raw of input.paths) {
    const path = normalisePath(raw);
    if (path === undefined) {
      return refuse("invalid_path", { detail: raw });
    }
    // REFUSED rather than deduped. Repeating a path is a mistake worth naming,
    // and silently swallowing it would teach the operator that the flag unions
    // when here it does not.
    if (paths.includes(path)) {
      return refuse("duplicate_path", { detail: path });
    }
    paths.push(path);
  }
  paths.sort();

  // ---- change types: same discipline ---------------------------------------
  const changeTypes: ContributionOperation[] = [];
  for (const raw of input.changeTypes) {
    const value = raw.trim();
    if (!TESTABLE_CHANGE_TYPES.includes(value as ContributionOperation)) {
      return refuse("invalid_change_type", { detail: raw });
    }
    const typed = value as ContributionOperation;
    if (changeTypes.includes(typed)) {
      return refuse("duplicate_change_type", { detail: typed });
    }
    changeTypes.push(typed);
  }
  if (changeTypes.length === 0) {
    // `modified` is the default because it is the only operation every subject
    // can have without also implying a before or after state.
    changeTypes.push("modified");
  }
  changeTypes.sort();

  // ---- risk: three states --------------------------------------------------
  let risk: RiskLevel | "none" | null;
  if (input.risk === undefined) {
    risk = null;
  } else if (input.risk === RISK_INPUT_NONE) {
    risk = RISK_INPUT_NONE;
  } else {
    const parsed = RiskLevelSchema.safeParse(input.risk);
    if (!parsed.success) {
      return refuse("invalid_risk", { detail: input.risk });
    }
    risk = parsed.data;
  }

  const config = await loadConfig(input.repoRoot);
  if (config.project_policy === undefined) {
    // No invented decision. The zero-configuration path answers this question
    // by saying there is no policy, not by producing an ALLOW.
    return refuse("no_project_policy");
  }
  const policy = resolveProjectPolicy(config.project_policy);
  const contract =
    config.session_scope === undefined
      ? undefined
      : resolveSessionScopeContract(config.session_scope);

  const evaluated = evaluateHypothetical({
    subject: {
      paths,
      changeTypes,
      // `null` is unknown and reaches the evaluator as `undefined`. `"none"` is
      // a known-empty stream, which is a concrete `GroupRisk` with no level and
      // no categories, exactly what a real evaluation of a finding-free group
      // produces.
      risk:
        risk === null
          ? undefined
          : {
              categories: [],
              rule_ids: [],
              excluded_context_rule_ids: [],
              ...(risk === RISK_INPUT_NONE ? {} : { level: risk }),
            },
    },
    policy,
    contract,
  });
  if (evaluated.outcome === "failed") {
    return refuse("invalid_pattern", {
      detail: evaluated.failure.code === "invalid_scope_pattern" ? evaluated.failure.field : "",
    });
  }

  return {
    outcome: "evaluated",
    subject: { paths, change_types: changeTypes, risk },
    verdict: evaluated.verdict,
  };
}

// =============================================================================
// The JSON surface: every unknown is EXPLICIT
// =============================================================================

/**
 * One field verdict, serialised.
 *
 * `matched_values` is always present, including empty, because an omitted list
 * beside a `not_evaluable` verdict could be read as "nothing matched" when the
 * truth is that nothing was evaluated.
 */
interface FieldVerdictJson {
  readonly field: string;
  readonly verdict: PredicateFieldVerdict["verdict"];
  readonly matched_values: readonly string[];
}

export interface PolicyTestJson {
  readonly subject: {
    readonly paths: readonly string[];
    readonly change_types: readonly string[];
    readonly risk: RiskLevel | "none" | null;
  };
  /** `null`, never omitted, when no rule matched. */
  readonly first_matched_rule_id: string | null;
  /** `null`, never omitted, when no rule matched. */
  readonly provisional_decision: PolicyDecision | null;
  /** `[]`, never omitted. */
  readonly undetermined_by: readonly string[];
  /** `null`, never omitted, when no scope is declared. */
  readonly classification: ScopeClassification | null;
  readonly matched_protected_groups: readonly string[];
  readonly governing_rule_proven: boolean;
  readonly rules: readonly {
    readonly rule_id: string;
    readonly priority: number;
    readonly decision: PolicyDecision;
    readonly verdict: PredicateFieldVerdict["verdict"];
    readonly fields: readonly FieldVerdictJson[];
  }[];
}

/**
 * Map the internal model onto the JSON contract, in ONE place.
 *
 * The internal model uses ABSENCE, matching the shipped evaluator's
 * `first_matched_rule_id?`, where `exactOptionalPropertyTypes` makes absence
 * meaningful. The JSON surface uses EXPLICIT NULL, because a client that sees a
 * missing key cannot tell "no rule matched" from "this version does not report
 * it". Two spellings of one fact are tolerable only while exactly one function
 * owns the mapping between them, which is this one.
 *
 * `governing_rule_proven` is derived rather than left to the client: a match
 * behind an unevaluable higher-precedence rule is not proven to govern, and
 * making the client recompute that from `undetermined_by` would invite half of
 * them to get it wrong.
 */
export function policyTestJson(
  result: Extract<PolicyTestOutcome, { outcome: "evaluated" }>,
): PolicyTestJson {
  const v = result.verdict;
  return {
    subject: {
      paths: result.subject.paths,
      change_types: result.subject.change_types,
      risk: result.subject.risk,
    },
    first_matched_rule_id: v.first_matched_rule_id ?? null,
    provisional_decision: v.provisional_decision ?? null,
    undetermined_by: v.undetermined_by,
    classification: v.classification ?? null,
    matched_protected_groups: v.matched_protected_groups,
    governing_rule_proven: v.first_matched_rule_id !== undefined && v.undetermined_by.length === 0,
    rules: v.rules.map((rule) => ({
      rule_id: rule.rule_id,
      priority: rule.priority,
      decision: rule.decision,
      verdict: rule.verdict,
      fields: rule.fields.map((field) => ({
        field: field.field,
        verdict: field.verdict,
        matched_values: field.matched_values,
      })),
    })),
  };
}
