// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The scope evaluator: how a session's contribution stands against the
// authority it was started with.
//
// M 0.9.0 step 8.
//
// =============================================================================
// What this produces, and what it deliberately does NOT
// =============================================================================
//
// It produces an EVALUATION: per change group, how its paths classify, which
// rules matched, and what evidence supports each answer. It produces no
// decision, writes nothing, and names no guilty group.
//
// That boundary is not caution. Three things follow from it:
//
//   - A POLICY DECISION is step 9. `PolicyDecision` and `EnforcementEffect`
//     already exist, and mapping an evaluation onto them is a separate
//     operation with its own record.
//   - A SELECTION is step 9's too. An earlier draft of this module returned
//     `violating_change_group_ids`, ready to hand to `resolveChangeGroupSelection`.
//     That presumed decisions that had not happened: a group whose path is
//     outside the declared scope is a CANDIDATE, and whether removing it is the
//     right answer is a policy question. Aggregate budget violations make the
//     same point from the other side, since they deliberately do not identify a
//     guilty group.
//   - NOTHING IS WIRED. No command calls this yet, and `ReportFile` gains no
//     field. `authority-source-invariant.test.ts` states in-comment that its
//     ReportFile assertion is meant to fail at STEP 9; keeping step 8 unwired
//     is what keeps that seal meaningful.
//
// =============================================================================
// Why it sits here, beside the orchestrator, and not in `@viberevert/checks`
// =============================================================================
//
// `CheckContext` is `{ changedFiles, task?, detectedFrameworks, configChecks }`
// and a `Check` is `(ctx) => DetectorResult[]`. There is no change group in
// that domain: `change_group_id` exists only on a contribution, and the engine
// never sees one. There is no authority there either. So an evaluator confined
// to the checks engine could not express its own unit of judgement, and this
// package is the only one that sees the contribution, the authority, the
// matcher and the findings together.
//
// =============================================================================
// It is PURE
// =============================================================================
//
// No I/O, no clock, no configuration read, no mutation of its inputs. The
// authority it judges against is the one it is handed, which is the whole point
// of the session-start record: an evaluator that could reach live configuration
// would reintroduce exactly the drift the snapshot exists to prevent.

import {
  type DetectorResult,
  type FindingPolicyEligibility as FindingEligibility,
  policyEligibilityForRule,
  type RawFindingSet,
  registeredDetectorIds,
} from "@viberevert/checks";
import {
  compileScopePatterns,
  type InvalidScopePattern,
  rulesInPrecedenceOrder,
} from "@viberevert/core";
import {
  type AllowOnceBinding,
  type AuthoritySnapshot,
  type ContributionOperation,
  compareLevel,
  effectiveScopeDigest,
  initialAuthorityDigest,
  type PolicyDecision,
  type ProjectPolicyRule,
  type ReasonCode,
  type ResolvedProjectPolicy,
  type RiskLevel,
  type ScopeClassification,
  type SessionContributionFile,
  type SessionScopeContract,
} from "@viberevert/session-format";

import { buildGroupRelations } from "./selection-resolver.js";

// =============================================================================
// Input
// =============================================================================

export interface ScopeEvaluationInput {
  /** The verified contribution. The ONLY place change groups exist. */
  readonly contribution: SessionContributionFile;
  /**
   * The digest of the contribution's EXACT persisted bytes, already verified
   * against them by the loader.
   *
   * Accepted rather than computed, because it cannot be computed here: the
   * digest covers the bytes on disk, and re-serializing a parsed object is not
   * those bytes. It is carried into the result so a later producer cannot stamp
   * one report's binding onto an evaluation of a different contribution.
   */
  readonly contributionSha256: string;
  /** The session-start authority, read from the session record. */
  readonly authority: AuthoritySnapshot;
  /**
   * The RAW finding stream, pre-clustering and post-identity-normalization.
   *
   * Type-distinct on purpose: `ReportFindingSet` is not assignable here, so the
   * clustered stream cannot reach policy evaluation even by accident. A policy
   * outcome must not depend on whether a report crossed a noise threshold.
   */
  readonly findings: RawFindingSet<DetectorResult>;
  /**
   * The FOLDED effective scope, when the session's chain moved it.
   *
   * M 0.9.0 step 10b. The evaluator judges against this contract rather than
   * the one in `authority.scope`, which is what makes an applied
   * `EXPAND_SESSION_SCOPE` observable: a group that left the declared envelope
   * becomes `within_scope` once the envelope legitimately moved.
   *
   * `initial_authority_digest` is UNCHANGED by this. The binding stays to
   * session start, because that is what proves two readers saw the same
   * authority; the governing scope is reported separately.
   *
   * Omitted means "judge against the initial contract", which is the common
   * case and identical to passing a fold of an empty chain. Passing it on a
   * session with no declared scope is a typed failure, not a way to acquire
   * one.
   */
  readonly governingScope?: {
    readonly contract: SessionScopeContract;
    readonly digest: string;
  };
  /**
   * Verified `ALLOW_ONCE` waivers that apply to THIS contribution.
   *
   * The caller folds the chain and filters by contribution digest; this is not
   * the place that decides which waivers are valid. What it does here is
   * clear `scope_violation_candidate` for the named groups, which is the one
   * observable effect a waiver has, and record `waived_by_sequence` so the
   * cleared flag is never unexplained.
   *
   * It does NOT touch classification or reason codes, and it does not disturb
   * any policy rule that matched. See `AllowOnceBindingSchema`.
   */
  readonly waivers?: readonly {
    readonly sequence: number;
    readonly binding: AllowOnceBinding;
  }[];
}

// =============================================================================
// Failures
// =============================================================================

/**
 * Why an evaluation could not be produced.
 *
 * RETURNED, never thrown. The evaluator is total: a malformed programmatic
 * input is a refusal with evidence, not a crash. Every one of these means the
 * inputs disagree about something the evaluation would otherwise have to guess
 * about, and guessing in either direction is how authority gets manufactured.
 */
export type ScopeEvaluationFailure =
  | {
      /**
       * A finding cites a rule that maps to no registered detector.
       *
       * Checked FIRST, before eligibility classification, because the evaluator
       * cannot know whether an unmappable rule is context-only. Treating it as
       * eligible would admit unknown evidence; treating it as context-only
       * would silently discard evidence that may be authoritative.
       */
      readonly code: "unknown_finding_rule";
      readonly rule_id: string;
    }
  | {
      /**
       * Two findings share `(rule id, affected paths)`, which is one finding's
       * persisted identity.
       *
       * The engine normalizes this away before the raw stream exists, so a
       * duplicate here means the findings did not come from the engine. Kept
       * because this module is reachable programmatically and a duplicate would
       * make per-group risk evidence double-counted.
       */
      readonly code: "duplicate_finding_identity";
      readonly rule_id: string;
      readonly affected_paths: readonly string[];
    }
  | {
      /**
       * A finding has no path, or names a path the contribution does not
       * contain.
       *
       * Fires when ANY path fails to map, not only when all of them do: a
       * partly unmappable path set means the findings and the contribution
       * describe different universes, which is the integrity condition itself.
       *
       * ELIGIBILITY DOES NOT DISCRIMINATE, which is why the code is not named
       * for it. An earlier shape failed only on an eligible finding and
       * recorded unattributable CONTEXT findings in a list. That list had
       * nowhere to go once the evaluation is persisted, so a context-only
       * finding would have been silently absent, breaking the promise that it
       * is explicitly excluded. Failing on both keeps the evidence universe
       * whole without making context authoritative.
       *
       * One realistic future trigger, recorded rather than discovered later:
       * `docs/risk-taxonomy.md` contemplates an advisory-only finding with an
       * EMPTY `affected_paths`, and no shipped detector emits one. The first
       * that does trips this deliberately, and the answer then is a decision
       * about how advisory findings participate, not a patch.
       */
      readonly code: "unattributed_finding";
      readonly rule_id: string;
      readonly unmapped_paths: readonly string[];
    }
  | {
      /**
       * A declared pattern cannot be compiled.
       *
       * The schemas enforce the same grammar, so this is unreachable through
       * configuration. It is reachable through `core.startSession`, which
       * accepts an authority snapshot programmatically.
       */
      readonly code: "invalid_scope_pattern";
      readonly field: string;
      readonly invalid: readonly InvalidScopePattern[];
    }
  | {
      /**
       * A governing scope was supplied that this authority cannot have.
       *
       * Either the session declares no scope, in which case there is nothing a
       * chain could have folded and a governing contract would be an authority
       * arriving from nowhere, or the supplied digest does not describe the
       * supplied contract, in which case the two disagree and guessing which
       * one is real is exactly how authority gets manufactured.
       */
      readonly code: "governing_scope_mismatch";
      readonly reason: "no_declared_scope" | "digest_mismatch";
    }
  | {
      /**
       * A waiver does not belong to this evaluation.
       *
       * Either it was granted against a different contribution, or it names a
       * change group this contribution does not contain. Ignoring it would
       * silently drop a human decision; applying it would clear candidacy for
       * something it never described.
       */
      readonly code: "unbound_waiver";
      readonly sequence: number;
      readonly reason: "contribution_mismatch" | "unknown_change_group";
    };

// =============================================================================
// Result
// =============================================================================

/** A three-valued verdict. See `andVerdicts` for the logic. */
export type PredicateVerdict = "matched" | "not_matched" | "not_evaluable";

/** What one predicate field concluded, with the values that made it conclude. */
export interface PredicateFieldVerdict {
  readonly field: string;
  readonly verdict: PredicateVerdict;
  /** The declared values that matched, sorted. Empty unless `matched`. */
  readonly matched_values: readonly string[];
}

/** One rule's verdict for one change group, with its per-field evidence. */
export interface RuleVerdict {
  readonly rule_id: string;
  readonly priority: number;
  readonly decision: PolicyDecision;
  readonly verdict: PredicateVerdict;
  readonly fields: readonly PredicateFieldVerdict[];
}

/** One alias of a change group, classified. */
export interface PathEvaluation {
  readonly path: string;
  /**
   * Absent when no scope was declared.
   *
   * Classification comes from the CONTRACT's pattern lists only. A policy's
   * protected groups are predicate inputs, recorded below, and deliberately do
   * not change a path's class: classification would otherwise depend on policy,
   * and the published classification table says it depends on the contract.
   */
  readonly classification?: ScopeClassification;
  readonly reason_codes: readonly ReasonCode[];
  /** Policy protected groups whose patterns this path matches, sorted. */
  readonly matched_protected_groups: readonly string[];
  /** True when this path is deleted and the contract forbids deleting it. */
  readonly deletion_denied: boolean;
}

/** The eligible-finding evidence available to a group's risk predicates. */
export interface GroupRisk {
  /** Maximum level over ELIGIBLE findings attributed to this group. */
  readonly level?: RiskLevel;
  /** Categories of eligible findings, sorted and deduplicated. */
  readonly categories: readonly string[];
  /** Eligible rule ids attributed to this group, sorted. */
  readonly rule_ids: readonly string[];
  /**
   * Context-only rule ids attributed to this group, sorted.
   *
   * Recorded rather than dropped, because obligation 6 of the policy contract
   * requires explanation to NAME context-only findings as excluded rather than
   * leaving them silently absent.
   */
  readonly excluded_context_rule_ids: readonly string[];
}

export interface ChangeGroupEvaluation {
  readonly change_group_id: string;
  /** Every alias of the group, sorted. */
  readonly paths: readonly PathEvaluation[];
  /** Absent when no scope was declared. The most severe alias classification. */
  readonly classification?: ScopeClassification;
  /**
   * A DIRECT per-group scope violation, which is not a decision.
   *
   * True when the group is `protected` or `outside_scope`, or when it deletes a
   * path the contract forbids deleting. `unclassified` is NOT a candidate: no
   * envelope was declared, so nothing was crossed.
   *
   * CLEARED by a verified `ALLOW_ONCE` waiver, which is the question this field
   * answers: should scope-driven recovery remove this group. Whether the
   * AUTHORITY faulted it is a different question, answered by the group's own
   * reason codes and by `authorityViolationCandidacy` over them, and a waiver
   * never changes that answer.
   */
  readonly scope_violation_candidate: boolean;
  /**
   * The expansion sequence of the waiver that cleared the flag above.
   *
   * M 0.9.0 step 10b. Present exactly when a waiver applied, so a `false`
   * candidacy on a faulted group is always attributable to a record.
   */
  readonly waived_by_sequence?: number;
  /** The group's operations, sorted and deduplicated. */
  readonly change_types: readonly ContributionOperation[];
  readonly risk: GroupRisk;
  /** Every rule, in precedence order, each with a verdict. */
  readonly rules: readonly RuleVerdict[];
  /**
   * The first matched rule in precedence order, under first-match-wins.
   *
   * NOT called the winner, and the distinction is load-bearing. When
   * `undetermined_by` is non-empty, a higher-precedence rule could not be
   * evaluated, so this rule is not proven to govern. Step 9 must treat that as
   * unresolved authority rather than permitting on this rule.
   */
  readonly first_matched_rule_id?: string;
  /**
   * Rules that could not be evaluated and could have governed, sorted.
   *
   * With a first match, these are the not-evaluable rules of HIGHER precedence.
   * With no match, every not-evaluable rule qualifies, because any of them
   * could have been the one that matched.
   */
  readonly undetermined_by: readonly string[];
  readonly reason_codes: readonly ReasonCode[];
}

/** An authority-wide budget violation. It identifies no guilty group. */
export interface AggregateViolation {
  readonly constraint: "max_files" | "max_change_groups" | "max_deletions";
  readonly limit: number;
  readonly actual: number;
  readonly reason_code: ReasonCode;
  /**
   * The groups whose entries counted toward the exceeded budget, in canonical
   * order.
   *
   * Carried because step 9 would otherwise have to recompute what this module
   * already knew. It is attribution WITHOUT blame: for `max_files` every group
   * contributed, and naming them all is the honest statement rather than
   * labelling whichever group canonical order happened to put last.
   */
  readonly contributing_change_group_ids: readonly string[];
}

export interface ScopeEvaluationResult {
  /**
   * The contribution this evaluation was computed from, as handed in.
   *
   * Carried so a consumer must MATCH it rather than assume it. Step 9's
   * producer refuses unless its own binding equals this value, which is what
   * stops an evaluation of one contribution being published as another's.
   */
  readonly source_contribution_sha256: string;
  /**
   * The authority this evaluation was judged against, DERIVED here.
   *
   * Derived rather than accepted: `initialAuthorityDigest` needs only the
   * session id, which the contribution carries, and the snapshot, which is the
   * input. Accepting it would add a value a caller could get wrong, and the
   * producer compares this against the digest it derives from the snapshot IT
   * was handed, which is what proves the two saw the same authority.
   */
  readonly initial_authority_digest: string;
  /** Which halves of the authority were present, and therefore evaluated. */
  readonly evaluated: { readonly scope: boolean; readonly policy: boolean };
  /**
   * The digest of the scope actually in force, folded chain included.
   *
   * Absent exactly when no scope was declared, so presence matches
   * `evaluated.scope`. Equal to the initial scope digest when nothing expanded.
   */
  readonly governing_scope_digest?: string;
  /** The waiver sequences that cleared a candidacy, sorted. */
  readonly applied_waiver_sequences: readonly number[];
  /** One per change group, in the contribution's canonical group order. */
  readonly groups: readonly ChangeGroupEvaluation[];
  readonly aggregate_violations: readonly AggregateViolation[];
  /** Every reason code the evaluation produced, sorted and deduplicated. */
  readonly reason_codes: readonly ReasonCode[];
  /**
   * Every finding once, attributed to its groups, in canonical order.
   *
   * The normalized evidence table a persisted event slices per subject. It is
   * computed here rather than derived later because the report persists the
   * CLUSTERED stream: a finding absorbed into a summary has no counterpart
   * there, so a consumer could not reconstruct this from the artifact.
   */
  readonly findings: readonly AttributedFinding[];
}

export type ScopeEvaluation =
  | { readonly outcome: "evaluated"; readonly result: ScopeEvaluationResult }
  | { readonly outcome: "failed"; readonly failure: ScopeEvaluationFailure };

// =============================================================================
// Three-valued logic
// =============================================================================

/**
 * AND over predicate fields, as Kleene logic with `not_evaluable` as unknown.
 *
 * `not_matched` DOMINATES `not_evaluable`: a rule with one definitively failed
 * field cannot match whatever the unknown field would have said, so reporting
 * uncertainty there would overstate it. `not_evaluable` dominates `matched` for
 * the mirror reason: a rule whose other fields all matched is not known to
 * match while one field is unknown.
 */
function andVerdicts(verdicts: readonly PredicateVerdict[]): PredicateVerdict {
  if (verdicts.some((v) => v === "not_matched")) return "not_matched";
  if (verdicts.some((v) => v === "not_evaluable")) return "not_evaluable";
  return "matched";
}

/**
 * The scope-violation candidacy RULE, in one place.
 *
 * Called by `evaluateScope` and by `classifyChangeGroups`, so the two cannot
 * drift: the `ALLOW_ONCE` writer asks whether a group would still violate under
 * a proposed contract, and that question has to be answered by the same rule
 * the evaluation itself used.
 *
 * `unclassified` is deliberately NOT a candidate: no envelope was declared, so
 * nothing was crossed.
 */
/**
 * The per-group classification, as the WORST of its aliases.
 *
 * ONE owner of the protected-beats-outside-beats-unclassified-beats-inside
 * reduce. It had two copies before M 0.9.0 step 11, in `evaluateScope` and in
 * `classifyChangeGroups`, and the hypothetical-subject builder would have been
 * a third. Three implementations of a precedence rule is three chances for them
 * to disagree about which classification governs a rename group.
 *
 * A group with no alias cannot exist, because a group exists because an entry
 * names it, so the `within_scope` seed is never the answer on its own.
 */
function worstClassification(classifications: readonly ScopeClassification[]): ScopeClassification {
  return classifications.reduce<ScopeClassification>(
    (worst, current) =>
      CLASSIFICATION_SEVERITY[current] > CLASSIFICATION_SEVERITY[worst] ? current : worst,
    "within_scope",
  );
}

export function violationCandidacyFrom(
  classification: ScopeClassification | undefined,
  anyDeletionDenied: boolean,
): boolean {
  return classification === "protected" || classification === "outside_scope" || anyDeletionDenied;
}

function sortedUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

function sortedUniqueCodes(codes: readonly ReasonCode[]): readonly ReasonCode[] {
  return [...new Set(codes)].sort() as readonly ReasonCode[];
}

// =============================================================================
// Compiled authority
// =============================================================================

interface CompiledMatchers {
  readonly allowed: (path: string) => boolean;
  readonly denied: (path: string) => boolean;
  readonly protectedPaths: (path: string) => boolean;
  readonly deletionDenied: (path: string) => boolean;
  readonly hasPositiveEnvelope: boolean;
}

type CompileOutcome =
  | { readonly ok: true; readonly matchers: CompiledMatchers }
  | { readonly ok: false; readonly failure: ScopeEvaluationFailure };

/** One compiled pattern list, or the typed failure that stopped it. */
type FieldCompileOutcome =
  | { readonly ok: true; readonly match: (path: string) => boolean }
  | { readonly ok: false; readonly failure: ScopeEvaluationFailure };

function compileField(field: string, patterns: readonly string[]): FieldCompileOutcome {
  const compiled = compileScopePatterns(patterns);
  if (!compiled.ok) {
    return {
      ok: false,
      failure: { code: "invalid_scope_pattern", field, invalid: compiled.invalid },
    };
  }
  return { ok: true, match: compiled.match };
}

function compileContract(contract: SessionScopeContract): CompileOutcome {
  const allowed = compileField("paths.allowed", contract.paths.allowed);
  if (!allowed.ok) return allowed;
  const denied = compileField("paths.denied", contract.paths.denied);
  if (!denied.ok) return denied;
  const protectedPaths = compileField("paths.protected", contract.paths.protected);
  if (!protectedPaths.ok) return protectedPaths;
  const deletionDenied = compileField(
    "limits.deletion_denied",
    contract.limits?.deletion_denied ?? [],
  );
  if (!deletionDenied.ok) return deletionDenied;
  return {
    ok: true,
    matchers: {
      allowed: allowed.match,
      denied: denied.match,
      protectedPaths: protectedPaths.match,
      deletionDenied: deletionDenied.match,
      hasPositiveEnvelope: contract.paths.allowed.length > 0,
    },
  };
}

// =============================================================================
// Classification
// =============================================================================

/**
 * Severity order for aggregating alias classifications into a group's.
 *
 * `protected` beats everything, which the published classification table
 * already states. `unclassified` ranks ABOVE `within_scope` because an alias
 * that was never declared must not let the group read as fully declared: the
 * group is the atomic unit recovery acts on, so its class has to be the most
 * severe thing in it.
 */
const CLASSIFICATION_SEVERITY: Readonly<Record<ScopeClassification, number>> = {
  within_scope: 0,
  unclassified: 1,
  outside_scope: 2,
  protected: 3,
};

function classifyPath(path: string, matchers: CompiledMatchers): ScopeClassification {
  if (matchers.protectedPaths(path)) return "protected";
  if (matchers.denied(path)) return "outside_scope";
  if (matchers.allowed(path)) return "within_scope";
  return matchers.hasPositiveEnvelope ? "outside_scope" : "unclassified";
}

function codeForClassification(
  classification: ScopeClassification,
  path: string,
  matchers: CompiledMatchers,
): ReasonCode {
  switch (classification) {
    case "protected":
      return "scope.path_protected";
    case "within_scope":
      return "scope.path_within_declared_scope";
    case "unclassified":
      return "scope.path_unclassified";
    default:
      // Denied and "outside the declared envelope" are both `outside_scope`,
      // and the published contract keeps them distinct through the CODE rather
      // than through a fifth class.
      return matchers.denied(path) ? "scope.path_denied" : "scope.path_outside_declared_scope";
  }
}

// =============================================================================
// Finding attribution
// =============================================================================

/**
 * One raw finding, attributed to the change groups its paths belong to.
 *
 * The NORMALIZED form, computed once. An earlier shape put finding references
 * inside each group's evidence, which is quadratic: a finding touching N groups
 * carries N paths and would be copied into all N groups, persisting N squared
 * path entries. Task-text-drift is a realistic trigger, because one of its
 * findings spans every risky file it matched.
 *
 * `affected_paths` is the finding's COMPLETE set rather than a per-group
 * projection, because `(rule_id, affected_paths)` is its identity and
 * truncating it would name a different finding.
 */
export interface AttributedFinding {
  readonly rule_id: string;
  readonly affected_paths: readonly string[];
  readonly eligibility: FindingEligibility;
  /** Sorted, non-empty: an unattributed finding is a typed failure. */
  readonly change_group_ids: readonly string[];
}

interface AttributedFindings {
  /** Group id to the eligible findings attributed to it. */
  readonly eligibleByGroup: ReadonlyMap<string, readonly DetectorResult[]>;
  /** Group id to the context-only rule ids attributed to it. */
  readonly contextByGroup: ReadonlyMap<string, readonly string[]>;
  /** Every finding once, in canonical order. */
  readonly normalized: readonly AttributedFinding[];
}

type AttributionOutcome =
  | { readonly ok: true; readonly attributed: AttributedFindings }
  | { readonly ok: false; readonly failure: ScopeEvaluationFailure };

function findingIdentityKey(ruleId: string, paths: readonly string[]): string {
  return JSON.stringify([ruleId, paths]);
}

/**
 * Attributes findings to change groups, in the order the integrity checks have
 * to run.
 *
 *   1. RULE MAPPING, before anything else, because eligibility is unknowable
 *      for a rule that maps to no detector. Classifying it either way would
 *      admit unknown evidence or discard authoritative evidence.
 *   2. IDENTITY UNIQUENESS over the whole stream, because duplicated evidence
 *      would double-count a group's risk.
 *   3. ATTRIBUTION, which fails for ANY finding whose paths do not map,
 *      eligible or not. See the `unattributed_finding` arm for why eligibility
 *      stopped discriminating here.
 *
 * A finding is attributed by its `affected_paths`, which are current
 * changed-file identities, so the lookup is the contribution's current-path
 * index rather than the alias set. The alias set is for PATTERN matching, where
 * a previous name must still be judged; a finding's machine identity names
 * where the file is now.
 */
function attributeFindings(
  findings: readonly DetectorResult[],
  groupByCurrentPath: ReadonlyMap<string, string>,
): AttributionOutcome {
  const detectorIds = registeredDetectorIds();

  for (const finding of findings) {
    if (policyEligibilityForRule(finding.id, detectorIds) === undefined) {
      return { ok: false, failure: { code: "unknown_finding_rule", rule_id: finding.id } };
    }
  }

  const seen = new Set<string>();
  for (const finding of findings) {
    const key = findingIdentityKey(finding.id, finding.affected_paths);
    if (seen.has(key)) {
      return {
        ok: false,
        failure: {
          code: "duplicate_finding_identity",
          rule_id: finding.id,
          affected_paths: [...finding.affected_paths],
        },
      };
    }
    seen.add(key);
  }

  const eligibleByGroup = new Map<string, DetectorResult[]>();
  const contextByGroup = new Map<string, string[]>();
  const normalized: AttributedFinding[] = [];

  for (const finding of findings) {
    const eligibility = policyEligibilityForRule(finding.id, detectorIds);
    if (eligibility === undefined) {
      // Unreachable: the pass above returned on exactly this condition. Kept so
      // the narrowing is a fact rather than a cast.
      return { ok: false, failure: { code: "unknown_finding_rule", rule_id: finding.id } };
    }
    const unmapped = finding.affected_paths.filter((path) => !groupByCurrentPath.has(path));
    if (finding.affected_paths.length === 0 || unmapped.length > 0) {
      return {
        ok: false,
        failure: { code: "unattributed_finding", rule_id: finding.id, unmapped_paths: unmapped },
      };
    }
    const groupIds = new Set<string>();
    for (const path of finding.affected_paths) {
      const groupId = groupByCurrentPath.get(path);
      if (groupId === undefined) continue;
      groupIds.add(groupId);
      if (eligibility === "authoritative_policy_eligible") {
        const list = eligibleByGroup.get(groupId);
        if (list === undefined) eligibleByGroup.set(groupId, [finding]);
        else list.push(finding);
      } else {
        const list = contextByGroup.get(groupId);
        if (list === undefined) contextByGroup.set(groupId, [finding.id]);
        else list.push(finding.id);
      }
    }
    normalized.push({
      rule_id: finding.id,
      affected_paths: [...finding.affected_paths],
      eligibility,
      change_group_ids: [...groupIds].sort(),
    });
  }

  normalized.sort((a, b) => {
    const ka = findingIdentityKey(a.rule_id, a.affected_paths);
    const kb = findingIdentityKey(b.rule_id, b.affected_paths);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  return { ok: true, attributed: { eligibleByGroup, contextByGroup, normalized } };
}

// =============================================================================
// Predicate evaluation
// =============================================================================

/**
 * One subject for rule evaluation.
 *
 * PACKAGE-INTERNAL and deliberately not barrel-exported, with its name in
 * `D99.M.19b`'s forbidden list so a later commit cannot quietly publish it. A
 * public predicate-evaluation API would invite a second caller to build a
 * subject the real evaluator would never produce.
 *
 * ## `risk: undefined` means UNKNOWN, not empty
 *
 * M 0.9.0 step 11. The real evaluator ALWAYS supplies a concrete `GroupRisk`,
 * including the known-empty case, so its behaviour is unchanged by
 * construction. Only the hypothetical subject behind `viberevert policy test`
 * passes `undefined`, and only when the operator did not say what the risk was.
 *
 * The distinction is not pedantry. `risk_at_or_above` treats an empty eligible
 * set as a DEFINITE `not_matched`, which is correct when the finding stream
 * exists and is empty, and wrong when nobody looked. Reporting a rule as
 * definitively not matching because the operator was silent would answer a
 * question they did not ask.
 */
interface GroupFacts {
  readonly aliases: readonly string[];
  readonly classification: ScopeClassification | undefined;
  readonly changeTypes: readonly ContributionOperation[];
  readonly risk: GroupRisk | undefined;
  readonly protectedGroupMatches: readonly string[];
}

function matchedValues(
  values: readonly string[],
  predicate: (value: string) => boolean,
): readonly string[] {
  return values.filter(predicate).sort();
}

function evaluateRule(
  rule: ProjectPolicyRule,
  facts: GroupFacts,
  patternMatchers: ReadonlyMap<string, (path: string) => boolean>,
): RuleVerdict {
  const fields: PredicateFieldVerdict[] = [];
  const predicate = rule.predicate;

  if (predicate.match_all === true) {
    fields.push({ field: "match_all", verdict: "matched", matched_values: [] });
  }

  if (predicate.paths !== undefined) {
    const hits = matchedValues(predicate.paths, (pattern) => {
      const match = patternMatchers.get(`${rule.provenance.rule_id}:${pattern}`);
      return match !== undefined && facts.aliases.some((alias) => match(alias));
    });
    fields.push({
      field: "paths",
      verdict: hits.length > 0 ? "matched" : "not_matched",
      matched_values: hits,
    });
  }

  if (predicate.scope_classification !== undefined) {
    // The ONLY scope-dependent field. With no bound scope it is not evaluable
    // and is never read as satisfied, which is the middle evaluation mode.
    if (facts.classification === undefined) {
      fields.push({ field: "scope_classification", verdict: "not_evaluable", matched_values: [] });
    } else {
      const current = facts.classification;
      const hits = matchedValues(predicate.scope_classification, (value) => value === current);
      fields.push({
        field: "scope_classification",
        verdict: hits.length > 0 ? "matched" : "not_matched",
        matched_values: hits,
      });
    }
  }

  if (predicate.change_types !== undefined) {
    const present = new Set<string>(facts.changeTypes);
    const hits = matchedValues(predicate.change_types, (value) => present.has(value));
    fields.push({
      field: "change_types",
      verdict: hits.length > 0 ? "matched" : "not_matched",
      matched_values: hits,
    });
  }

  if (predicate.risk_categories !== undefined) {
    if (facts.risk === undefined) {
      // Unknown risk, not empty risk. See `GroupFacts`.
      fields.push({ field: "risk_categories", verdict: "not_evaluable", matched_values: [] });
    } else {
      const present = new Set(facts.risk.categories);
      const hits = matchedValues(predicate.risk_categories, (value) => present.has(value));
      fields.push({
        field: "risk_categories",
        verdict: hits.length > 0 ? "matched" : "not_matched",
        matched_values: hits,
      });
    }
  }

  if (predicate.risk_at_or_above !== undefined) {
    // An empty eligible set is NOT_MATCHED rather than not_evaluable: the
    // stream exists and contains nothing at or above the threshold, which is a
    // definite answer. The threshold reuses `compareLevel`, the one severity
    // ordering, so the evaluator cannot disagree with the gate or a selector.
    if (facts.risk === undefined) {
      // Unknown risk, not empty risk. See `GroupFacts`.
      fields.push({ field: "risk_at_or_above", verdict: "not_evaluable", matched_values: [] });
    } else {
      const level = facts.risk.level;
      const met = level !== undefined && compareLevel(level, predicate.risk_at_or_above) >= 0;
      fields.push({
        field: "risk_at_or_above",
        verdict: met ? "matched" : "not_matched",
        matched_values: met ? [predicate.risk_at_or_above] : [],
      });
    }
  }

  if (predicate.protected_groups !== undefined) {
    const matchedGroups = new Set(facts.protectedGroupMatches);
    const hits = matchedValues(predicate.protected_groups, (value) => matchedGroups.has(value));
    fields.push({
      field: "protected_groups",
      verdict: hits.length > 0 ? "matched" : "not_matched",
      matched_values: hits,
    });
  }

  return {
    rule_id: rule.provenance.rule_id,
    priority: rule.provenance.priority,
    decision: rule.decision,
    verdict: andVerdicts(fields.map((f) => f.verdict)),
    fields,
  };
}

// =============================================================================
// The evaluator
// =============================================================================

/**
 * Evaluates a contribution against the authority its session was started with.
 *
 * Total: every refusal is a returned `ScopeEvaluationFailure`. Deterministic:
 * groups in the contribution's canonical order, aliases sorted, rules in
 * precedence order, every code list sorted and deduplicated.
 */
export function evaluateScope(input: ScopeEvaluationInput): ScopeEvaluation {
  const { contribution, authority, findings, contributionSha256 } = input;
  const declaredContract = authority.scope?.contract;
  const policy = authority.policy;

  // The GOVERNING contract: the declared one folded with every applied
  // expansion. `initial_authority_digest` below is unaffected, which is the
  // split that lets a report say both what it was bound to and what it was
  // judged against.
  if (input.governingScope !== undefined) {
    if (declaredContract === undefined) {
      return {
        outcome: "failed",
        failure: { code: "governing_scope_mismatch", reason: "no_declared_scope" },
      };
    }
    if (effectiveScopeDigest(input.governingScope.contract) !== input.governingScope.digest) {
      return {
        outcome: "failed",
        failure: { code: "governing_scope_mismatch", reason: "digest_mismatch" },
      };
    }
  }
  const contract = input.governingScope?.contract ?? declaredContract;

  const relations = buildGroupRelations(contribution);

  // ---- waivers, bound to this contribution and its groups -----------------
  const waivedBySequence = new Map<string, number>();
  for (const waiver of input.waivers ?? []) {
    if (waiver.binding.source_contribution_sha256 !== contributionSha256) {
      return {
        outcome: "failed",
        failure: {
          code: "unbound_waiver",
          sequence: waiver.sequence,
          reason: "contribution_mismatch",
        },
      };
    }
    for (const groupId of waiver.binding.change_group_ids) {
      if (!relations.universe.includes(groupId)) {
        return {
          outcome: "failed",
          failure: {
            code: "unbound_waiver",
            sequence: waiver.sequence,
            reason: "unknown_change_group",
          },
        };
      }
      // Lowest sequence wins when two waivers name one group, so the recorded
      // explanation is the record that FIRST cleared it. The writer refuses a
      // group an earlier waiver already covers, so this is defensive.
      const existing = waivedBySequence.get(groupId);
      if (existing === undefined || waiver.sequence < existing) {
        waivedBySequence.set(groupId, waiver.sequence);
      }
    }
  }

  // ---- compile the declared patterns once ---------------------------------
  let matchers: CompiledMatchers | undefined;
  if (contract !== undefined) {
    const compiled = compileContract(contract);
    if (!compiled.ok) return { outcome: "failed", failure: compiled.failure };
    matchers = compiled.matchers;
  }

  const protectedGroupMatchers = new Map<string, (path: string) => boolean>();
  for (const group of policy?.protected_path_groups ?? []) {
    const compiled = compileScopePatterns(group.patterns);
    if (!compiled.ok) {
      return {
        outcome: "failed",
        failure: {
          code: "invalid_scope_pattern",
          field: `protected_path_groups.${group.group_id}`,
          invalid: compiled.invalid,
        },
      };
    }
    protectedGroupMatchers.set(group.group_id, compiled.match);
  }

  const rules = policy === undefined ? [] : rulesInPrecedenceOrder(policy);
  const patternMatchers = new Map<string, (path: string) => boolean>();
  for (const rule of rules) {
    for (const pattern of rule.predicate.paths ?? []) {
      const key = `${rule.provenance.rule_id}:${pattern}`;
      if (patternMatchers.has(key)) continue;
      const compiled = compileScopePatterns([pattern]);
      if (!compiled.ok) {
        return {
          outcome: "failed",
          failure: {
            code: "invalid_scope_pattern",
            field: `rules.${rule.provenance.rule_id}.when.paths`,
            invalid: compiled.invalid,
          },
        };
      }
      patternMatchers.set(key, compiled.match);
    }
  }

  // ---- attribute findings, integrity checks first -------------------------
  const attribution = attributeFindings(findings.findings, relations.groupByCurrentPath);
  if (!attribution.ok) return { outcome: "failed", failure: attribution.failure };
  const { eligibleByGroup, contextByGroup, normalized } = attribution.attributed;

  // ---- per-group evaluation ----------------------------------------------
  const entriesByGroup = new Map<string, (typeof contribution.entries)[number][]>();
  for (const entry of contribution.entries) {
    const list = entriesByGroup.get(entry.change_group_id);
    if (list === undefined) entriesByGroup.set(entry.change_group_id, [entry]);
    else list.push(entry);
  }

  const allCodes: ReasonCode[] = [];
  const groups: ChangeGroupEvaluation[] = relations.universe.map((groupId) => {
    const aliases = [...(relations.aliasesByGroup.get(groupId) ?? [])].sort();
    const entries = entriesByGroup.get(groupId) ?? [];
    const deletedPaths = new Set(
      entries.filter((e) => e.operation === "deleted").map((e) => e.path),
    );

    const groupCodes: ReasonCode[] = [];
    const protectedGroupMatches: string[] = [];
    const paths: PathEvaluation[] = aliases.map((path) => {
      const pathCodes: ReasonCode[] = [];
      let classification: ScopeClassification | undefined;
      if (matchers !== undefined) {
        classification = classifyPath(path, matchers);
        pathCodes.push(codeForClassification(classification, path, matchers));
      }
      const deletionDenied =
        matchers !== undefined && deletedPaths.has(path) && matchers.deletionDenied(path);
      if (deletionDenied) {
        pathCodes.push("scope.deletion_denied_path");
      }
      const groupHits: string[] = [];
      for (const [groupName, match] of protectedGroupMatchers) {
        if (match(path)) {
          groupHits.push(groupName);
          protectedGroupMatches.push(groupName);
        }
      }
      groupCodes.push(...pathCodes);
      return {
        path,
        ...(classification !== undefined ? { classification } : {}),
        reason_codes: sortedUniqueCodes(pathCodes),
        matched_protected_groups: [...groupHits].sort(),
        deletion_denied: deletionDenied,
      };
    });

    const classification =
      matchers === undefined
        ? undefined
        : worstClassification(paths.map((p) => p.classification ?? "within_scope"));

    const eligible = eligibleByGroup.get(groupId) ?? [];
    const level = eligible.reduce<RiskLevel | undefined>(
      (max, f) => (max === undefined || compareLevel(f.level, max) > 0 ? f.level : max),
      undefined,
    );
    const risk: GroupRisk = {
      ...(level !== undefined ? { level } : {}),
      categories: sortedUnique(eligible.map((f) => f.category)),
      rule_ids: sortedUnique(eligible.map((f) => f.id)),
      excluded_context_rule_ids: sortedUnique(contextByGroup.get(groupId) ?? []),
    };

    const facts: GroupFacts = {
      aliases,
      classification,
      changeTypes: sortedUnique(
        entries.map((e) => e.operation),
      ) as readonly ContributionOperation[],
      risk,
      protectedGroupMatches: sortedUnique(protectedGroupMatches),
    };

    const verdicts = rules.map((rule) => evaluateRule(rule, facts, patternMatchers));
    const firstMatchedIndex = verdicts.findIndex((v) => v.verdict === "matched");
    const notEvaluable = verdicts.filter((v) => v.verdict === "not_evaluable");
    const undeterminedBy =
      firstMatchedIndex === -1
        ? notEvaluable.map((v) => v.rule_id)
        : verdicts
            .slice(0, firstMatchedIndex)
            .filter((v) => v.verdict === "not_evaluable")
            .map((v) => v.rule_id);

    if (firstMatchedIndex !== -1) groupCodes.push("policy.rule_matched");
    if (notEvaluable.length > 0) groupCodes.push("policy.not_evaluable_without_scope");

    const authorityFaulted = violationCandidacyFrom(
      classification,
      paths.some((p) => p.deletion_denied),
    );
    const waivedAt = waivedBySequence.get(groupId);
    // A waiver clears the RECOVERY question only, and only for a group the
    // authority actually faulted: clearing an unfaulted group would record an
    // explanation for a `false` that was already false.
    const waiverApplies = authorityFaulted && waivedAt !== undefined;
    const violationCandidate = authorityFaulted && !waiverApplies;

    allCodes.push(...groupCodes);
    const firstMatched = verdicts[firstMatchedIndex];
    return {
      change_group_id: groupId,
      paths,
      ...(classification !== undefined ? { classification } : {}),
      scope_violation_candidate: violationCandidate,
      ...(waiverApplies && waivedAt !== undefined ? { waived_by_sequence: waivedAt } : {}),
      change_types: facts.changeTypes,
      risk,
      rules: verdicts,
      ...(firstMatched !== undefined ? { first_matched_rule_id: firstMatched.rule_id } : {}),
      undetermined_by: [...undeterminedBy].sort(),
      reason_codes: sortedUniqueCodes(groupCodes),
    };
  });

  // ---- authority-wide budgets --------------------------------------------
  const aggregates: AggregateViolation[] = [];
  const limits = contract?.limits;
  if (limits !== undefined) {
    if (limits.max_files !== undefined && contribution.entries.length > limits.max_files) {
      aggregates.push({
        constraint: "max_files",
        limit: limits.max_files,
        actual: contribution.entries.length,
        reason_code: "scope.budget_files_exceeded",
        // Every group contributed an entry to the count, so every group is
        // named. Labelling a subset would be a guess about blame.
        contributing_change_group_ids: relations.universe,
      });
    }
    if (
      limits.max_change_groups !== undefined &&
      relations.universe.length > limits.max_change_groups
    ) {
      aggregates.push({
        constraint: "max_change_groups",
        limit: limits.max_change_groups,
        actual: relations.universe.length,
        reason_code: "scope.budget_change_groups_exceeded",
        contributing_change_group_ids: relations.universe,
      });
    }
    if (limits.max_deletions !== undefined) {
      const deletions = contribution.entries.filter((e) => e.operation === "deleted");
      if (deletions.length > limits.max_deletions) {
        const deletingGroups = new Set(deletions.map((e) => e.change_group_id));
        aggregates.push({
          constraint: "max_deletions",
          limit: limits.max_deletions,
          actual: deletions.length,
          reason_code: "scope.deletion_limit_exceeded",
          // Only the groups that actually deleted something, which is narrower
          // than "every group" and still not an accusation.
          contributing_change_group_ids: relations.universe.filter((id) => deletingGroups.has(id)),
        });
      }
    }
  }
  allCodes.push(...aggregates.map((a) => a.reason_code));

  return {
    outcome: "evaluated",
    result: {
      source_contribution_sha256: contributionSha256,
      // Derived from the session id the contribution carries, so there is no
      // caller-supplied digest to get wrong.
      initial_authority_digest: initialAuthorityDigest(contribution.session_id, authority),
      evaluated: { scope: contract !== undefined, policy: policy !== undefined },
      ...(contract !== undefined ? { governing_scope_digest: effectiveScopeDigest(contract) } : {}),
      applied_waiver_sequences: [
        ...new Set(
          groups.flatMap((g) => (g.waived_by_sequence === undefined ? [] : [g.waived_by_sequence])),
        ),
      ].sort((a, b) => a - b),
      groups,
      aggregate_violations: aggregates,
      reason_codes: sortedUniqueCodes(allCodes),
      findings: normalized,
    },
  };
}

// =============================================================================
// Candidacy against a hypothetical contract
// =============================================================================

export type ClassifyChangeGroupsOutcome =
  | {
      readonly ok: true;
      /** Group id to whether that group violates the given contract. */
      readonly candidacy: ReadonlyMap<string, boolean>;
    }
  | { readonly ok: false; readonly failure: ScopeEvaluationFailure };

/**
 * Whether each change group violates ONE given contract.
 *
 * M 0.9.0 step 10b. The `ALLOW_ONCE` writer needs two answers about a proposed
 * contract that is not any session's authority: does each named group violate
 * the BASE, and does it stop violating the PROPOSAL. Without those, a waiver's
 * `proposed_scope` would carry no force at all, and the waiver would be a bare
 * assertion about group ids.
 *
 * Narrow on purpose. It takes a contract rather than an authority snapshot,
 * because a hypothetical contract has no snapshot; it needs no findings,
 * because candidacy reads classification and deletion rules only and never
 * risk; and it returns candidacy rather than a full evaluation, because
 * anything more would invite a caller to treat its output as an authoritative
 * judgement, which it is not.
 *
 * Shares `violationCandidacyFrom` with `evaluateScope`, so the two answer the
 * candidacy question identically by construction.
 */
export function classifyChangeGroups(
  contract: SessionScopeContract,
  contribution: SessionContributionFile,
): ClassifyChangeGroupsOutcome {
  const compiled = compileContract(contract);
  if (!compiled.ok) return { ok: false, failure: compiled.failure };
  const matchers = compiled.matchers;

  const relations = buildGroupRelations(contribution);
  const deletedByGroup = new Map<string, Set<string>>();
  for (const entry of contribution.entries) {
    if (entry.operation !== "deleted") continue;
    const set = deletedByGroup.get(entry.change_group_id);
    if (set === undefined) deletedByGroup.set(entry.change_group_id, new Set([entry.path]));
    else set.add(entry.path);
  }

  const candidacy = new Map<string, boolean>();
  for (const groupId of relations.universe) {
    const aliases = [...(relations.aliasesByGroup.get(groupId) ?? [])].sort();
    const deleted = deletedByGroup.get(groupId) ?? new Set<string>();
    const worst = worstClassification(aliases.map((path) => classifyPath(path, matchers)));
    const anyDeletionDenied = aliases.some(
      (path) => deleted.has(path) && matchers.deletionDenied(path),
    );
    candidacy.set(groupId, violationCandidacyFrom(worst, anyDeletionDenied));
  }

  return { ok: true, candidacy };
}

// =============================================================================
// A hypothetical subject
// =============================================================================

/**
 * What `viberevert policy test` asks about: a subject that is not a session.
 *
 * PACKAGE-INTERNAL, like `GroupFacts` and `evaluateRule`, and named in
 * `D99.M.19b`'s forbidden list. The operation that renders this imports it
 * relatively from inside this package, so nothing needs barrel exposure.
 */
export interface HypotheticalSubject {
  /** Every path of the hypothetical group. Sorted, deduped, non-empty. */
  readonly paths: readonly string[];
  readonly changeTypes: readonly ContributionOperation[];
  /** `undefined` means UNKNOWN. See `GroupFacts`. */
  readonly risk: GroupRisk | undefined;
}

export interface HypotheticalVerdict {
  /** Absent when nothing matched. The JSON surface renders absence as `null`. */
  readonly first_matched_rule_id?: string;
  /**
   * The decision of the first matched rule, and PROVISIONAL on purpose.
   *
   * With a non-empty `undetermined_by` a higher-precedence rule could not be
   * evaluated, so this rule is not proven to govern. Nothing here is called a
   * winner, which is the same discipline `ChangeGroupEvaluation` follows.
   */
  readonly provisional_decision?: PolicyDecision;
  /** Rules that could not be evaluated and could have governed, sorted. */
  readonly undetermined_by: readonly string[];
  /** Every rule in precedence order, each with its field verdicts. */
  readonly rules: readonly RuleVerdict[];
  /** The worst classification across the subject's paths, when a scope exists. */
  readonly classification?: ScopeClassification;
  /** Protected path groups the subject's paths matched, sorted. */
  readonly matched_protected_groups: readonly string[];
}

export type HypotheticalOutcome =
  | { readonly outcome: "evaluated"; readonly verdict: HypotheticalVerdict }
  | { readonly outcome: "failed"; readonly failure: ScopeEvaluationFailure };

/**
 * Evaluate a hypothetical subject against a resolved policy and optional scope.
 *
 * Runs `evaluateRule` ITSELF over `rulesInPrecedenceOrder`, which is the whole
 * point: a second predicate evaluator that could disagree with the one deciding
 * real sessions would be worse than no command at all. A parity test pins the
 * two to the same `first_matched_rule_id`, provisional decision,
 * `undetermined_by` and field verdicts for an equivalent real contribution.
 *
 * `classification` and `matched_protected_groups` are DERIVED from the contract
 * and the policy against the subject's paths. No caller can assert them, so a
 * user cannot ask "assume this is outside scope" and get an answer their own
 * configuration contradicts.
 */
export function evaluateHypothetical(input: {
  readonly subject: HypotheticalSubject;
  readonly policy: ResolvedProjectPolicy;
  readonly contract: SessionScopeContract | undefined;
}): HypotheticalOutcome {
  const { subject, policy, contract } = input;

  let matchers: CompiledMatchers | undefined;
  if (contract !== undefined) {
    const compiled = compileContract(contract);
    if (!compiled.ok) return { outcome: "failed", failure: compiled.failure };
    matchers = compiled.matchers;
  }

  const protectedGroupMatches: string[] = [];
  for (const group of policy.protected_path_groups) {
    const compiled = compileScopePatterns(group.patterns);
    if (!compiled.ok) {
      return {
        outcome: "failed",
        failure: {
          code: "invalid_scope_pattern",
          field: `protected_path_groups.${group.group_id}`,
          invalid: compiled.invalid,
        },
      };
    }
    if (subject.paths.some((path) => compiled.match(path))) {
      protectedGroupMatches.push(group.group_id);
    }
  }

  const rules = rulesInPrecedenceOrder(policy);
  const patternMatchers = new Map<string, (path: string) => boolean>();
  for (const rule of rules) {
    for (const pattern of rule.predicate.paths ?? []) {
      const key = `${rule.provenance.rule_id}:${pattern}`;
      if (patternMatchers.has(key)) continue;
      const compiled = compileScopePatterns([pattern]);
      if (!compiled.ok) {
        return {
          outcome: "failed",
          failure: {
            code: "invalid_scope_pattern",
            field: `rules.${rule.provenance.rule_id}.when.paths`,
            invalid: compiled.invalid,
          },
        };
      }
      patternMatchers.set(key, compiled.match);
    }
  }

  // The SAME aggregation the real evaluator uses, through the one owner.
  const classification =
    matchers === undefined
      ? undefined
      : worstClassification(subject.paths.map((path) => classifyPath(path, matchers)));

  const facts: GroupFacts = {
    aliases: subject.paths,
    classification,
    changeTypes: subject.changeTypes,
    risk: subject.risk,
    protectedGroupMatches: sortedUnique(protectedGroupMatches),
  };

  const verdicts = rules.map((rule) => evaluateRule(rule, facts, patternMatchers));
  const firstMatchedIndex = verdicts.findIndex((v) => v.verdict === "matched");
  const notEvaluable = verdicts.filter((v) => v.verdict === "not_evaluable");
  // Identical rule to the real evaluator's: with a first match, only the
  // not-evaluable rules of HIGHER precedence could have governed; with no
  // match, any of them could have been the one that matched.
  const undeterminedBy =
    firstMatchedIndex === -1
      ? notEvaluable.map((v) => v.rule_id)
      : verdicts
          .slice(0, firstMatchedIndex)
          .filter((v) => v.verdict === "not_evaluable")
          .map((v) => v.rule_id);
  const firstMatched = verdicts[firstMatchedIndex];

  return {
    outcome: "evaluated",
    verdict: {
      ...(firstMatched !== undefined
        ? {
            first_matched_rule_id: firstMatched.rule_id,
            provisional_decision: firstMatched.decision,
          }
        : {}),
      undetermined_by: [...undeterminedBy].sort(),
      rules: verdicts,
      ...(classification !== undefined ? { classification } : {}),
      matched_protected_groups: sortedUnique(protectedGroupMatches),
    },
  };
}
