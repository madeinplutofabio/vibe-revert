// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Public API of @viberevert/session-format.
//
// Consumers import schemas, type aliases, and helpers from here only — not
// from internal module paths. Internal module reorganization is allowed
// without a major version bump as long as this surface stays stable.
//
// Naming convention:
//   - <Thing>Schema is the runtime zod value (use for .parse(), .safeParse(),
//     .partial(), etc.).
//   - <Thing> is the inferred TypeScript type (use for type annotations and
//     generic parameters).
//   - <Thing>JsonSchema is the derived JSON Schema object (use for tooling /
//     external publication).
//
// Note the risk level and its ordering (`RiskLevel`, `RiskLevelSchema`,
// `compareLevel`, `riskLevelAtOrAbove`) are exported through `./schemas.js`,
// which re-exports them from `./risk-level.js`. That keeps exactly one public
// path for them even though the implementation moved.

// JSON Schema exports. ALL of them live in this one block, including the M
// 0.8.0 artifacts declared further down, so the D21 invariant has a single
// place to check.
export {
  ActiveSessionLockJsonSchema,
  ChangedFileJsonSchema,
  CheckResultJsonSchema,
  EvidenceJsonSchema,
  ManifestJsonSchema,
  ReceiptFileJsonSchema,
  ReportFileJsonSchema,
  RollbackAttemptJsonSchema,
  SelectiveRollbackReceiptJsonSchema,
  SessionContributionFileJsonSchema,
  SessionReportJsonSchema,
  SessionStateJsonSchema,
} from "./json-schema.js";
// Inferred TypeScript types.
export type {
  ActiveSessionLock,
  ChangedFile,
  ChangedFileStatus,
  CheckResult,
  Confidence,
  DetectorResult,
  DirtyTreeCheckOutcome,
  Evidence,
  Manifest,
  NormalizedReportFile,
  ReceiptFile,
  ReceiptFileSchemaVersion,
  ReportFile,
  ReportFileKind,
  ReportFileSchemaVersion,
  RiskLevel,
  RollbackFailure,
  RollbackFileOutcome,
  RollbackFileResult,
  RollbackMode,
  SessionReport,
  SessionState,
  SessionStateSchemaVersion,
  SinceKind,
} from "./schemas.js";

// Runtime zod schema values + helpers.
export {
  ActiveSessionLockAnyVersionSchema,
  ActiveSessionLockSchema,
  ChangedFileSchema,
  ChangedFileStatusSchema,
  CheckResultSchema,
  ConfidenceSchema,
  compareLevel,
  DetectorResultSchema,
  DirtyTreeCheckOutcomeSchema,
  EvidenceSchema,
  isSafeStoredRelativePath,
  isSortedUniqueStringArray,
  ManifestSchema,
  NOISE_BUDGET_MAX_LOW,
  NOISE_BUDGET_MAX_PER_CATEGORY,
  NOISE_BUDGET_MAX_TOTAL,
  normalizePathArray,
  normalizeRelativePath,
  normalizeStringArray,
  RECEIPT_FILE_SCHEMA_VERSION,
  REPORT_FILE_SCHEMA_VERSION,
  ReceiptFileSchema,
  ReportFileAnyVersionSchema,
  ReportFileKindSchema,
  ReportFileSchema,
  RiskLevelSchema,
  ROLLBACK_OUT_OF_SCOPE_NOTICE,
  RollbackFailureSchema,
  RollbackFileOutcomeSchema,
  RollbackFileResultSchema,
  RollbackModeSchema,
  riskLevelAtOrAbove,
  SESSION_STATE_SCHEMA_VERSION,
  SessionReportSchema,
  SessionStateAnyVersionSchema,
  SessionStateSchema,
  SinceKindSchema,
} from "./schemas.js";

// -----------------------------------------------------------------------------
// M 0.8.0 -- the durable session-history substrate.
//
// Five artifact families land here: the session contribution and its PathState,
// finding identity, the session-start evaluation snapshot, the pre-mutation
// rollback attempt marker, and the selective rollback receipt.
//
// The two DERIVATION helpers are exported deliberately. `deriveChangeGroupId`
// and `deriveFindingId` are persisted-format CONTRACTS, not conveniences:
// exporting the single implementation is what stops a producer reimplementing
// the byte algorithm and drifting from what the schemas verify.
//
// Their derived JSON Schema exports (`SessionContributionFileJsonSchema`,
// `RollbackAttemptJsonSchema`, `SelectiveRollbackReceiptJsonSchema`) are NOT
// repeated in this section; they are grouped with every other `*JsonSchema` at
// the top of this file.
// -----------------------------------------------------------------------------

// Inferred TypeScript types.
export type {
  ContentDelta,
  ContributionFacet,
  ContributionFileSchemaVersion,
  ContributionOperation,
  DiffHunk,
  DiffLine,
  DiffLineKind,
  SessionContributionEntry,
  SessionContributionFile,
} from "./contribution.js";
// Runtime zod schema values + the normative change-group derivation.
export {
  ChangeGroupIdSchema,
  CONTRIBUTION_FILE_SCHEMA_VERSION,
  ContentDeltaSchema,
  ContributionFacetSchema,
  ContributionOperationSchema,
  DiffHunkSchema,
  DiffLineKindSchema,
  DiffLineSchema,
  deriveChangeGroupId,
  SessionContributionEntrySchema,
  SessionContributionFileAnyVersionSchema,
  SessionContributionFileSchema,
} from "./contribution.js";
// Inferred TypeScript types.
export type {
  EvaluationSnapshot,
  ResolvedChecks,
  SnapshotFrameworks,
  VerifyCommand,
} from "./evaluation-snapshot.js";
// Runtime zod schema values.
export {
  EvaluationSnapshotSchema,
  ResolvedChecksSchema,
  SnapshotFrameworksSchema,
  VerifyCommandSchema,
} from "./evaluation-snapshot.js";

// Finding identity: the shape validator and the normative derivation.
export { deriveFindingId, FindingIdSchema } from "./finding-identity.js";
// Inferred TypeScript types.
export type {
  IndexEntryMode,
  IndexState,
  PathState,
  UnmergedStage,
  UnsupportedFsKind,
  WorktreeState,
} from "./path-state.js";
// Runtime zod schema values.
export {
  IndexEntryModeSchema,
  IndexStateSchema,
  indexPresent,
  PathStateSchema,
  UnmergedStageSchema,
  UnsupportedFsKindSchema,
  WorktreeStateSchema,
  worktreePresent,
} from "./path-state.js";

// Inferred TypeScript types.
export type {
  RollbackAttempt,
  RollbackAttemptSchemaVersion,
  RollbackAttemptState,
  RollbackSelection,
  RollbackSelectionSource,
  RollbackSelectors,
} from "./rollback-attempt.js";
// Runtime zod schema values.
export {
  ROLLBACK_ATTEMPT_SCHEMA_VERSION,
  RollbackAttemptAnyVersionSchema,
  RollbackAttemptSchema,
  RollbackAttemptStateSchema,
  RollbackSelectionSchema,
  RollbackSelectionSourceSchema,
  RollbackSelectorsSchema,
} from "./rollback-attempt.js";

// Inferred TypeScript types.
export type {
  ApplyPathOutcome,
  ApplyPathResult,
  AssessmentBasis,
  CommandsSkippedReason,
  DryRunEligibility,
  DryRunPathOutcome,
  DryRunPathResult,
  FailureSummary,
  FirstVerification,
  IntegrityAssessment,
  PostCommandIntegrity,
  PostCommandIntegrityNotRunReason,
  PreflightPathOutcome,
  PreflightPathResult,
  ProjectVerification,
  ResolvedTargetKind,
  SelectiveRollbackReceipt,
  SelectiveRollbackReceiptSchemaVersion,
  VerifyCommandRecord,
  VerifyCommandResult,
} from "./selective-rollback-receipt.js";
// Runtime zod schema values.
export {
  ApplyPathOutcomeSchema,
  ApplyPathResultSchema,
  AssessmentBasisSchema,
  CommandsSkippedReasonSchema,
  DryRunEligibilitySchema,
  DryRunPathOutcomeSchema,
  DryRunPathResultSchema,
  FAILURE_SUMMARY_MESSAGE_MAX,
  FailureSummarySchema,
  FirstVerificationSchema,
  firstVerificationCompletedCleanly,
  IntegrityAssessmentSchema,
  PostCommandIntegrityNotRunReasonSchema,
  PostCommandIntegritySchema,
  PreflightPathOutcomeSchema,
  PreflightPathResultSchema,
  ProjectVerificationSchema,
  projectVerificationPassed,
  ResolvedTargetKindSchema,
  SELECTIVE_ROLLBACK_RECEIPT_SCHEMA_VERSION,
  SelectiveRollbackReceiptAnyVersionSchema,
  SelectiveRollbackReceiptSchema,
  summarizeFailure,
  VerifyCommandRecordSchema,
  VerifyCommandResultSchema,
} from "./selective-rollback-receipt.js";

export { VIBEREVERT_TEST_FIXED_NOW, VIBEREVERT_TEST_FIXED_ULID_SEED } from "./test-env-names.js";
export { toIsoSecondString } from "./time.js";
export type { SchemaVersion } from "./version.js";
export { SCHEMA_VERSION } from "./version.js";

// =============================================================================
// M 0.9.0 step 0A foundation (step 0B vocabulary is held)
// =============================================================================

// M 0.9.0 step 9: the bounded integrity event, persisted on the report wrapper.
export type {
  AppliedAuthorityEvent,
  AuthorityEvaluationBinding,
  EventFinding,
  EventOutcome,
  EventOutcomeKind,
  EventSubject,
  EventSubjectKind,
  FindingEligibility,
  GroupEvidence,
  IntegrityEvent,
  IntegrityEvents,
  PathEvidence,
  SubjectOutcomeCell,
} from "./authority-decision.js";
export {
  AppliedAuthorityEventSchema,
  AuthorityEvaluationBindingSchema,
  authorityViolationCandidacy,
  EVENT_CAPABILITY_TIMING,
  EVENT_ENFORCEMENT_EFFECT,
  EventFindingSchema,
  EventOutcomeSchema,
  EventSubjectSchema,
  FindingEligibilitySchema,
  GroupEvidenceSchema,
  INTEGRITY_EVENT_KEYS,
  IntegrityEventSchema,
  IntegrityEventsSchema,
  PathEvidenceSchema,
  SUBJECT_OUTCOME_CELLS,
  subjectPermitsOutcome,
  VIOLATION_IMPLYING_CODES,
  VIOLATION_NEUTRAL_SCOPE_CODES,
} from "./authority-decision.js";
// Inferred TypeScript types.
export type { DigestDomain } from "./domain-digest.js";
// Runtime values and zod schemas.
export {
  CHANGE_GROUP_DOMAIN,
  digestDomainTag,
  domainSeparatedDigest,
  FINDING_DOMAIN,
} from "./domain-digest.js";
export type {
  EnforcementEffect,
  PolicyDecision,
  ResolvedRuleProvenance,
  RuleLayer,
  RuleOrigin,
} from "./policy-decision.js";
export {
  EnforcementEffectSchema,
  PolicyDecisionSchema,
  PROHIBITED_EFFECT_TERMS,
  ResolvedRuleProvenanceSchema,
  RuleLayerSchema,
  RuleOriginSchema,
} from "./policy-decision.js";
// M 0.9.0 step 13: rule provenance on the report wrapper.
// M 0.9.0 step 12: where `report.task` came from, so an explicit check-time
// task is never presented as the session's own recorded intent.
export type {
  DerivationSource,
  RuleProvenance,
  RuleProvenanceEntry,
  TaskProvenance,
} from "./schemas.js";
export {
  DerivationSourceSchema,
  RuleProvenanceEntrySchema,
  RuleProvenanceSchema,
  TaskProvenanceSchema,
} from "./schemas.js";
// M 0.9.0 step 5b: stored session intent, replacing `SessionState.task`.
//
// Intent is CONTEXT, never authority: it is not in `authority_snapshot` and
// `initialAuthorityDigest` does not cover it. The `channel` and
// `integration_id` are CALLER-DECLARED and unverified, so they describe a
// capture route and must never be read as provenance.
export type { FreshSessionIntent, SessionIntent } from "./session-intent.js";
export {
  FRESH_SESSION_INTENT_CHANNELS,
  FreshSessionIntentSchema,
  LIFT_ONLY_INTENT_CHANNEL,
  liftLegacyTaskToIntent,
  SESSION_INTENT_CHANNELS,
  SessionIntentSchema,
} from "./session-intent.js";

// =============================================================================
// M 0.9.0 step 0B: the scope and project-policy vocabulary
//
// PROVISIONAL FOR THE 0.9 BETA SERIES. The bounded discovery gate was amended
// 2026-11-30 (roadmap section 17) so that it holds the FREEZE of this
// vocabulary rather than its implementation. The discovery finding may revise
// these names and shapes before the 1.0.0 compatibility freeze, and a revision
// bumps EVERY affected persisted artifact family, each with its own any-version
// reader and its own `MIGRATIONS.md` note. It may affect more than one
// constant.
//
// Nothing produces or consumes these yet. Steps 5 through 10 do.
// =============================================================================

// Authority digests: domains, framing, declared coverage.
export type { DigestCoverage, DigestPartValue, DigestPrimitive } from "./authority-digest.js";
export {
  AUTHORITY_SNAPSHOT_COVERAGE,
  AUTHORITY_SNAPSHOT_DOMAIN,
  DIGEST_COVERAGE,
  EFFECTIVE_SCOPE_COVERAGE,
  EFFECTIVE_SCOPE_DOMAIN,
  EXPANSION_EVENT_COVERAGE,
  EXPANSION_EVENT_DOMAIN,
  effectiveScopeDigest,
  expansionEventDigest,
  expansionEventParts,
  framedPart,
  PROJECT_POLICY_COVERAGE,
  PROJECT_POLICY_DOMAIN,
  projectPolicyDigest,
  projectPolicyParts,
  SCOPE_CONTRACT_COVERAGE,
  SCOPE_CONTRACT_DOMAIN,
  scopeContractDigest,
  scopeContractParts,
} from "./authority-digest.js";
// Scope expansion as three chained events.
// The expansion request source (M 0.9.0 step 7: moved and renamed out of
// scope-contract.ts, whose initial-scope proposal no longer exists).
export type {
  AllowOnceBinding,
  AuthorityExpansionEvent,
  AuthorityExpansionSchemaVersion,
  DecisionSource,
  ExpansionApplication,
  ExpansionDecisionCell,
  ExpansionEvent,
  ExpansionRequestSource,
  IntendedApplication,
} from "./authority-expansion.js";
export {
  AllowOnceBindingSchema,
  AUTHORITY_EXPANSION_EVENT_KEYS,
  AUTHORITY_EXPANSION_SCHEMA_VERSION,
  AuthorityExpansionEventSchema,
  DecisionSourceSchema,
  EXPANSION_DECISION_CELLS,
  ExpansionApplicationSchema,
  ExpansionEventSchema,
  ExpansionRequestSourceSchema,
  IntendedApplicationSchema,
  requiredExpansionCode,
} from "./authority-expansion.js";
// The session-start authority. Wired into SessionState by step 5, not here.
export type { AuthoritySnapshot } from "./authority-snapshot.js";
export {
  AUTHORITY_SNAPSHOT_KEYS,
  AuthoritySnapshotSchema,
  initialAuthorityDigest,
} from "./authority-snapshot.js";
// M 0.9.0 step 10a: the effective scope, derived from the initial contract plus
// the accepted expansion chain. Never stored.
export type { EffectiveScopeFold, EffectiveScopeFoldInvalidReason } from "./effective-scope.js";
export {
  EFFECTIVE_SCOPE_FOLD_INVALID_REASONS,
  foldEffectiveScope,
} from "./effective-scope.js";
// Chain coherence: the couplings one record cannot enforce.
export type {
  ExpansionChainInvalidReason,
  ExpansionChainValidation,
  IndexedExpansionEvent,
} from "./expansion-chain.js";
export { EXPANSION_CHAIN_INVALID_REASONS, validateExpansionChain } from "./expansion-chain.js";
// Project policy, in its resolved persisted form, plus the policy-identity
// atoms and the two predicate rules that the step 6 input schema shares so the
// input and resolved forms cannot drift apart.
export type {
  PolicyPredicate,
  PolicyPredicateFields,
  ProjectPolicyRule,
  ProtectedPathGroup,
  ResolvedProjectPolicy,
} from "./project-policy.js";
export {
  composeNamespacedPolicyId,
  isPolicyInputId,
  MAX_POLICY_INPUT_ID_LENGTH,
  MAX_POLICY_NAMESPACE_LENGTH,
  namespacedPolicyId,
  namespacedPolicyIdRejectionReason,
  nonEmptySortedUniqueNamespacedPolicyIdArray,
  POLICY_ID_SEPARATOR,
  POLICY_PREDICATE_KEYS,
  POLICY_PREDICATE_NARROWING_KEYS,
  PolicyPredicateSchema,
  PROJECT_LAYER_NAMESPACE,
  ProjectPolicyRuleSchema,
  ProtectedPathGroupSchema,
  policyInputIdRejectionReason,
  predicateDeclaresSomething,
  predicateMatchAllIsExclusive,
  RESOLVED_PROJECT_POLICY_KEYS,
  ResolvedProjectPolicySchema,
} from "./project-policy.js";
// The reason-code registry, its carrier declaration and its coverage
// classification.
export type { ReasonCode, ReasonCodeCarrier } from "./reason-codes.js";
export {
  CLASSIFIED_CONSTRAINT_FIELDS,
  CONSTRAINT_MODIFIERS,
  classificationFromPathCodes,
  DIRECTLY_EVALUATED,
  EVENT_ONLY_REASON_CODES,
  EXPANSION_OUTCOME_CODES,
  INTEGRITY_EVENT_REASON_CODES,
  NON_CONSTRAINT_CODES,
  NOT_EVALUABLE_WITHOUT_SCOPE,
  nonEmptySortedUniqueReasonCodes,
  PATH_EVIDENCE_REASON_CODES,
  REASON_CODE_CARRIER,
  REASON_CODES,
  ReasonCodeSchema,
  sortedUniqueIntegrityEventCodes,
  sortedUniquePathEvidenceCodes,
  sortedUniqueReasonCodes,
} from "./reason-codes.js";
// M 0.9.0 step 10b: whether a persisted report still describes the applied
// authority, and which waivers a contribution carries. Step 12 added the
// reporting derivations.
export type { ReportAuthorityStaleness } from "./report-authority.js";
export {
  appliedAuthorityEvents,
  appliedWideningCount,
  groupClassification,
  reportAuthorityStaleness,
  reportChangeGroups,
  reportViolationCandidateGroups,
  sameAppliedAuthority,
  unwaivedScopeViolationGroups,
  waiversForContribution,
} from "./report-authority.js";
// The scope contract, its atoms, and the proposal/acceptance split.
export type {
  AuthoritativeScope,
  ScopeAcceptance,
  ScopeClassification,
  ScopeLimits,
  ScopePathRules,
  SessionScopeContract,
} from "./scope-contract.js";
export {
  AuthoritativeScopeSchema,
  CLASSIFICATION_SEVERITY,
  isScopePattern,
  nonEmptySortedUniqueScopePatternArray,
  nonEmptySortedUniqueStringArray,
  persistedFreeText,
  SCOPE_CONSTRAINT_FIELDS,
  SCOPE_MATCH_OPTIONS,
  ScopeAcceptanceSchema,
  ScopeClassificationSchema,
  ScopeLimitsSchema,
  ScopePathRulesSchema,
  SESSION_SCOPE_CONTRACT_KEYS,
  SessionScopeContractSchema,
  scopePattern,
  scopePatternRejectionReason,
  sortedUniqueScopeClassifications,
  sortedUniqueScopePatternArray,
  worstScopeClassification,
} from "./scope-contract.js";
// M 0.9.0 step 10b: permitted relaxation, syntactic and honestly bounded.
export type { RelaxationRefusalReason, RelaxationVerdict } from "./scope-relaxation.js";
export { permittedRelaxation, RELAXATION_REFUSAL_REASONS } from "./scope-relaxation.js";
