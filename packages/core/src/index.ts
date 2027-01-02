// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Public API of @viberevert/core.
//
// Consumers import from here only -- not from internal module paths. Internal
// module reorganization is allowed without a major version bump as long as
// this surface stays stable.
//
// Naming convention (matches @viberevert/session-format):
//   - <Thing>Schema is the runtime zod value.
//   - <Thing> is the inferred TypeScript type.
//
// =============================================================================
// Public surface
// =============================================================================
//
// The list below is grouped by domain. Export declarations later in this
// file are sorted by Biome/source path, not by this narrative order.
//
//   Config (M A):
//     - Config (type), ConfigSchema (zod value), loadConfig
//     - ConfigNotFoundError, ConfigParseError, ConfigValidationError
//
//   Framework detection (M A + M C + M 0.8.0 -- D42 single source of truth):
//     - detectFramework (M A): returns the structured DetectionResult
//       used by init's profile selection and ambiguity-prompt path
//     - detectFrameworks (M C): returns Promise<readonly string[]> of
//       matches, consumed by `viberevert check` to populate
//       ctx.detectedFrameworks and SessionReport.detected_frameworks
//     - detectFrameworksFromObservedStates (M 0.8.0): the same
//       signatures evaluated against captured WorktreeStates instead
//       of the live tree, so end-capture derives
//       detected_frameworks_at_end from the coherent observation set
//       it fenced rather than from a fresh read that could disagree
//       with everything else the contribution asserts. Refuses an
//       observation map missing any FRAMEWORK_OBSERVATION_PATHS
//       member instead of reporting "not detected".
//     - FRAMEWORK_OBSERVATION_PATHS (M 0.8.0): the derived set of
//       signature paths end-capture must add to its observation set.
//       Exported because the caller assembling that set needs to know
//       what to observe; deriving the list at the call site instead
//       would recreate exactly the duplicate detector D42 forbids.
//     - KnownProfile, DetectionResult, Resolution types
//
//   Policy resolution (M G1a Step 3.5a -- promoted from cli-commands):
//     - mergeChecksConfig: applies M C defaults (D57) to a parsed
//       Config and returns a fully-concrete ResolvedChecksConfig.
//       Consumed by `viberevert check` (production CLI) and by
//       `@viberevert/mcp`'s get_policy tool (slice 3.5).
//     - ResolvedChecksConfig, ChecksToggleKey types
//     - DEFAULT_RISK_BLOCK_ON, DEFAULT_RISK_WARN_ON,
//       DEFAULT_CHECKS_CONFIG, DEFAULT_FRAMEWORKS_POLICY
//
//   Identity generators (M B + M C + M D -- D5/D16/D27/D71):
//     - generateSessionId (M B -- `sess_<ULID>`; core owns session IDs;
//       git owns checkpoint IDs `cp_<ULID>` separately)
//     - generateReportId (M C -- `rpt_<ULID>` for ad-hoc reports;
//       independent monotonic factory from generateSessionId per D27)
//     - generateRollbackId (M D -- `rb_<ULID>` for rollback receipts;
//       independent monotonic factory per D71. Does NOT currently
//       drive storage paths -- receipts are session-bound per D68 --
//       but the id is recorded inside the receipt's `rollback_id`
//       field and is shape-enforced by `ReceiptFileSchema` per D69.)
//
//   Object store (M 0.8.0):
//     - putObject, getObject, hasObject: content-addressed storage for
//       session-contribution content. Every operation verifies bytes
//       against the digest they were addressed by, which is what makes
//       this an evidence store rather than a cache.
//     - objectPath, objectRelPath: pure path helpers
//     - ObjectNotFoundError, ObjectCorruptionError: exported because a
//       caller MUST distinguish them. Missing evidence and damaged
//       evidence call for different refusals, and collapsing the two
//       would let a corrupt store read as an absent one.
//
//   Path helpers + repo-root resolution (M A; objects dir M 0.8.0):
//     - resolveRepoRoot, viberevertDir, viberevertObjectsDir,
//       ensureViberevertDirs
//     - RepoRootNotFoundError
//
//   Redaction (M A; stub for v0.7.0-beta, reserved for future cloud-sync seam):
//     - redact, SECRET_PATTERN_COUNT
//
//   Session lifecycle (M B Step 4):
//     - startSession, endSession, loadSession, listSessions,
//       loadActiveSessionLock
//     - SessionNotFoundError, SessionAlreadyActiveError, NoActiveSessionError
//     - Plus types: StartSessionOpts, EndSessionOpts, SessionSummary,
//       ListSessionsWarning, ListSessionsResult
//
//   Session contribution reader (M 0.8.0 step 8 B2):
//     - loadVerifiedSessionContribution: reads the persisted contribution
//       named by a session's binding, verifies the raw bytes against the
//       recorded SHA-256 BEFORE parsing, then proves the artifact belongs to
//       that session, checkpoint, and end timestamp.
//     - ContributionBindingError, ContributionNotFoundError,
//       ContributionDigestMismatchError: three typed evidence-binding
//       failures, kept distinct so a consumer can tell "evidence missing"
//       from "evidence altered" from "wrong terminal artifact".
//       Malformed JSON and schema-invalid contribution files are NOT
//       collapsed into these classes: they raise a wrapped parse Error or the
//       underlying Zod error, matching how loadSession reports a corrupt
//       session.json. ContributionBindingError was previously internal to
//       endSession; the read side needs it too.
//     - Plus type: SessionContributionBinding
//
//       Does NOT walk content_ref objects. Object verification follows object
//       CONSUMPTION, and getObject already rehashes on every read.
//
// =============================================================================
// Deliberately NOT exported (locked)
// =============================================================================
//
//   - writeFileAtomic, renameDirAtomic from atomic.ts (D17c):
//     package-private. Each package owns its own private atomic helpers
//     (intentional duplication across @viberevert/git, @viberevert/core,
//     and the CLI) to keep the public surface of each package describing
//     its DOMAIN, not its file-IO primitives. M 0.8.0's object store
//     consumes writeFileAtomic internally and does NOT re-export it: the
//     store's public contract is content addressing, not file IO.
//
//   - _detectorsForTests from framework-detect.ts (M 0.8.0): the
//     detector registry is an implementation detail. It is reachable
//     from the package's own tests through the internal module path so
//     they can assert the declared-paths invariant, and publishing it
//     would invite a consumer to evaluate signatures itself, which is
//     the duplicate detector D42 exists to prevent.
//
//   - SessionState, ActiveSessionLock (and their *Schema / *JsonSchema
//     companions): defined in @viberevert/session-format, not in core.
//     Consumers needing these types import directly from
//     @viberevert/session-format (where they live) -- same way core does
//     not re-export Manifest, SchemaVersion, etc.

// The publication primitive stays package-private (D17c); only the typed
// failure it raises is public, so a caller can consume the stage the writer
// knows instead of parsing an error message.
export { PublicationFailure, type PublicationStage } from "./atomic.js";
// The authority-mutation capability (M 0.9.0 step 10b). Runtime-branded, bound
// to one repository, valid only inside the callback, and it drains every
// registered append before the lock is released. Public on purpose: an external
// consumer may do authority work, it just cannot append outside the callback.
export type { AuthorityLockToken } from "./authority-lock.js";
export {
  AuthorityLockNotHeldError,
  AuthorityLockRegistrationClosedError,
  DetachedAuthorityAppendFailedError,
  runUnderAuthorityLock,
  withAuthorityLock,
} from "./authority-lock.js";
// Session-start authority resolution (M 0.9.0 step 7). Returns undefined when
// the project declares neither a scope nor a policy, which is the only spelling
// of "no authority".
export { resolveAuthoritySnapshot } from "./authority-resolve.js";
// Inferred TypeScript types from the schema.
export type { Config } from "./config.js";
// Config schema, loader, and error subclasses.
export {
  ConfigNotFoundError,
  ConfigParseError,
  ConfigSchema,
  ConfigValidationError,
  loadConfig,
} from "./config.js";
// Deprecated-config diagnostics (M 0.9.0 step 6). Emitted by COMMAND modules
// only, never by an operation: that is what makes the warning appear once per
// invocation, and an architectural invariant asserts it.
export type {
  ConfigDeprecation,
  ConfigDeprecationCode,
  DiagnosticOutputMode,
} from "./config-deprecations.js";
export {
  CONFIG_DEPRECATION_CODES,
  configDeprecations,
  renderConfigDeprecation,
} from "./config-deprecations.js";
// The authority-expansion chain on disk (M 0.9.0 step 10b).
export type {
  ExpansionAppendCandidate,
  ExpansionAppendResult,
  ExpansionChainHead,
  ExpansionChainRead,
  ExpansionStoreRefusal,
} from "./expansion-store.js";
export {
  appendExpansionEvent,
  EXPANSION_STORE_REFUSALS,
  expansionChainHead,
  expansionsDir,
  MAX_EXPANSION_SEQUENCE,
  readExpansionChain,
} from "./expansion-store.js";
// Inferred TypeScript types: framework detection (M A + M C).
export type { DetectionResult, KnownProfile, Resolution } from "./framework-detect.js";
// Runtime values: framework detection (D42 single source of truth), live
// acquisition (M A + M C) and observed-state acquisition (M 0.8.0).
export {
  detectFramework,
  detectFrameworks,
  detectFrameworksFromObservedStates,
  FRAMEWORK_OBSERVATION_PATHS,
} from "./framework-detect.js";
// Runtime values: identity generators (M B + M C + M D -- D5/D16/D27/D71).
export { generateReportId, generateRollbackId, generateSessionId } from "./ids.js";
// The exclusive-lock primitive (D22), moved here from @viberevert/cli-commands
// by M 0.9.0 step 10b so the authority capability below can be built on it.
// Rendering stayed there: `formatConcurrentOperationRefusal` is presentation.
export type { LockInfo } from "./locks.js";
export { ConcurrentOperationError, withExclusiveLock } from "./locks.js";
// Content-addressed object store (M 0.8.0).
export {
  getObject,
  hasObject,
  ObjectCorruptionError,
  ObjectNotFoundError,
  objectPath,
  objectRelPath,
  putObject,
} from "./object-store.js";
// Path helpers + repo-root resolution.
export {
  ensureViberevertDirs,
  RepoRootNotFoundError,
  resolveRepoRoot,
  START_LOCK_REL,
  viberevertDir,
  viberevertObjectsDir,
} from "./paths.js";
// M 0.9.0 step 11: the ONE policy-introspection model, rendered by
// `viberevert policy explain` and serialised by the `get_policy` MCP tool.
// Neither re-implements chain folding, snapshot extraction or applicability
// labels; an architectural invariant asserts that.
export type {
  PolicyApplicability,
  PolicyIntrospection,
  PolicyIntrospectionOptions,
  PolicyIntrospectionSelector,
  SessionAuthorityView,
} from "./policy-introspection.js";
export { POLICY_APPLICABILITY, resolvePolicyIntrospection } from "./policy-introspection.js";
// Policy resolution (M G1a Step 3.5a -- promoted from cli-commands).
export type { ChecksToggleKey, ResolvedChecksConfig } from "./policy-resolve.js";
export {
  DEFAULT_CHECKS_CONFIG,
  DEFAULT_FRAMEWORKS_POLICY,
  DEFAULT_RISK_BLOCK_ON,
  DEFAULT_RISK_WARN_ON,
  mergeChecksConfig,
} from "./policy-resolve.js";
// Project policy, INPUT form (M 0.9.0 step 6). The resolved form lives in
// @viberevert/session-format; this is what a user writes under
// `project_policy`, plus the declared limits.
export type {
  PolicyPredicateInput,
  ProjectPolicyInput,
  ProjectPolicyRuleInput,
  ProtectedPathGroupInput,
} from "./project-policy-input.js";
export {
  DEFAULT_RULE_PRIORITY,
  MAX_GLOBSTARS_PER_PATTERN,
  MAX_PATTERNS_PER_LIST,
  MAX_POLICY_RULES,
  MAX_PROTECTED_PATH_GROUPS,
  MAX_SCOPE_PATTERN_LENGTH,
  MAX_SCOPE_PATTERN_SEGMENTS,
  MAX_TOTAL_SCOPE_PATTERNS,
  PolicyPredicateInputSchema,
  PREDICATE_INPUT_KEYS,
  PROJECT_POLICY_INPUT_KEYS,
  PROTECTED_PATH_GROUP_INPUT_KEYS,
  ProjectPolicyInputSchema,
  ProjectPolicyRuleInputSchema,
  ProtectedPathGroupInputSchema,
  policyInputId,
  RULE_INPUT_KEYS,
  scopePatternInput,
} from "./project-policy-input.js";
// Project-policy resolution, precedence and explanation (M 0.9.0 step 6).
export type {
  PolicyKeyClassification,
  PolicyKeyTreatment,
  PolicyResolutionExplanation,
  PolicyRuleExplanation,
} from "./project-policy-resolve.js";
export {
  CANONICAL_PREDICATE_TUPLE_WIDTH,
  compareRulePrecedence,
  explainResolvedPolicy,
  INPUT_TO_RESOLVED_CLASSIFICATION,
  predicatesEqual,
  resolveProjectPolicy,
  rulesInPrecedenceOrder,
} from "./project-policy-resolve.js";
// Redaction (stub for v0.7.0-beta; reserved for future cloud-sync seam).
export { redact, SECRET_PATTERN_COUNT } from "./redact.js";
// Selective rollback invocation layout (M 0.8.0). Semantic path helpers only:
// the storage filenames stay private to core, so a consumer asks for a
// directory or for an invocation's artifacts and never for a filename.
export type {
  PublishedRollbackAttempt,
  PublishRollbackAttemptOpts,
} from "./rollback-attempt.js";
export {
  publishRollbackAttempt,
  rollbackInvocationDir,
  rollbackInvocationPaths,
  selectiveDryRunReceiptPath,
  sessionRollbacksDir,
} from "./rollback-attempt.js";
// The one compiled scope-pattern matcher (M 0.9.0 step 6). Step 8's evaluator
// consumes this rather than becoming a sixth copy of the option set.
export type { CompiledScopePatterns, InvalidScopePattern } from "./scope-pattern-matcher.js";
export { compileScopePatterns, scopePatternCompileFailure } from "./scope-pattern-matcher.js";
export type {
  ActiveLockDisposition,
  AppendCommandsLogEntryOpts,
  EndSessionOpts,
  ListSessionsResult,
  ListSessionsWarning,
  SessionContributionBinding,
  SessionSummary,
  StartSessionOpts,
} from "./session.js";
// `startSessionWithIo` is DELIBERATELY ABSENT. Its read-back seam exists so a
// test can fail verification deterministically; exported, it would be a
// verification bypass, because a caller could hand back bytes matching what was
// intended while the disk held something else. The public `startSession` binds
// the real filesystem reader with no override. Asserted by
// `packages/core/test/session-record-verification-surface.test.ts`.
export {
  ActiveSessionLockVerificationFailedError,
  appendCommandsLogEntry,
  ContributionBindingError,
  ContributionDigestMismatchError,
  ContributionNotFoundError,
  endSession,
  listSessions,
  loadActiveSessionLock,
  loadSession,
  loadVerifiedSessionContribution,
  NoActiveSessionError,
  SessionAlreadyActiveError,
  SessionNotFoundError,
  SessionRecordVerificationFailedError,
  startSession,
} from "./session.js";
// The session scope contract, INPUT form (M 0.9.0 step 7).
export type { SessionScopeInput } from "./session-scope-input.js";
export {
  resolveSessionScopeContract,
  ScopeLimitsInputSchema,
  ScopePathRulesInputSchema,
  SESSION_SCOPE_INPUT_KEYS,
  SessionScopeInputSchema,
} from "./session-scope-input.js";
