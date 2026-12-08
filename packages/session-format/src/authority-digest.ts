// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Authority digests: domains, framing, coverage.
//
// M 0.9.0 step 0B, built on 0A's `domainSeparatedDigest`.
//
// =============================================================================
// Why the construction is fixed NOW
// =============================================================================
//
// Digests written by 0.9.0 are read by 1.0.0, which freezes the compatibility
// contract. A construction decided casually and reinterpreted later would make
// 1.0.0 reinterpret historical authority records, which is exactly the
// migration the versioned-artifact discipline exists to avoid.
//
// =============================================================================
// FRAMING: every part is a label plus a JSON-encoded value
// =============================================================================
//
// 0A's `domainSeparatedDigest` joins parts with a NUL byte, which cannot occur
// in the inputs IT was built for (session ids, rule ids, serialized path
// arrays). The 0.9 authority records carry USER-CONTROLLED strings: a request
// `reason`, a proposal source id, a pattern. A raw string placed between NUL
// separators is therefore no longer unambiguous, and delimiter-like content
// could imitate a part boundary or a label.
//
// So every part here goes through `framedPart`:
//
//     framedPart("reason", "a\u0000b")  ->  'reason:"a\u0000b"'
//
// `JSON.stringify` escapes control characters including NUL, and quotes the
// value, so no value can forge a label, a colon or a separator.
//
// Three rules, all tested:
//
//   1. OBJECTS ARE NEVER STRINGIFIED. `JSON.stringify` key order is insertion
//      order, and leaning on zod's declaration-order rebuild for a digest that
//      1.0.0 freezes is the fragility this module exists to avoid. A nested
//      shape is flattened into labelled primitive parts, or folded in as its own
//      nested DIGEST, which is a primitive.
//   2. UTF-8, with NO Unicode normalization. Two visually identical paths in NFC
//      and NFD produce DIFFERENT digests, intentionally. Normalizing would
//      produce a digest that does not match the bytes git recorded, and macOS
//      hands out NFD. Documented as a known, deliberate property rather than
//      discovered later.
//   3. `null` means ABSENT. No field in these schemas may legitimately be null,
//      so mapping an absent optional to `null` is unambiguous.
//
// 0A's `domainSeparatedDigest` is NOT modified: the shipped `cg_` and `fnd_`
// vectors depend on its exact bytes. Framing is caller-side discipline, which
// that module's header already anticipated when it said it would not
// canonicalize for you.

import type {
  AuthorityExpansionEvent,
  ExpansionEvent,
  IntendedApplication,
} from "./authority-expansion.js";
import { type DigestDomain, domainSeparatedDigest } from "./domain-digest.js";
import type { ResolvedProjectPolicy } from "./project-policy.js";
import type { SessionScopeContract } from "./scope-contract.js";

// =============================================================================
// Domains
// =============================================================================

/** A declared scope contract, as written or proposed. */
export const SCOPE_CONTRACT_DOMAIN: DigestDomain = { domain: "scope-contract", version: 1 };

/**
 * A DERIVED effective scope.
 *
 * Separate from `SCOPE_CONTRACT_DOMAIN` although the shape is identical, and
 * that separation is the point of domain separation: a declared initial scope
 * presented as a derived effective scope would be a replay into the wrong
 * position. Over identical bytes the two digests differ.
 */
export const EFFECTIVE_SCOPE_DOMAIN: DigestDomain = { domain: "effective-scope", version: 1 };

/** A resolved project policy. */
export const PROJECT_POLICY_DOMAIN: DigestDomain = { domain: "project-policy", version: 1 };

/** The session-start authority as a whole. Covers the session id, see below. */
export const AUTHORITY_SNAPSHOT_DOMAIN: DigestDomain = {
  domain: "authority-snapshot",
  version: 1,
};

/** One authority-expansion event, whole envelope included. */
export const EXPANSION_EVENT_DOMAIN: DigestDomain = { domain: "expansion-event", version: 1 };

// =============================================================================
// Framing
// =============================================================================

/** What a framed part may carry. Never an object. */
export type DigestPrimitive = string | number | boolean | null;
export type DigestPartValue = DigestPrimitive | readonly DigestPrimitive[];

/**
 * One digest part: a label, a colon, and the JSON encoding of the value.
 *
 * The label is a fixed internal literal in every call site, never
 * user-controlled, so it needs no framing of its own. A test asserts every
 * label is lowercase ASCII with dots and underscores only, which is what keeps
 * that claim true as call sites are added.
 */
export function framedPart(label: string, value: DigestPartValue): string {
  return `${label}:${JSON.stringify(value)}`;
}

// =============================================================================
// Coverage, declared
// =============================================================================

/**
 * What one domain's digest covers.
 *
 * `external_inputs` exists because `initialAuthorityDigest` covers `session_id`,
 * which is NOT a key of `AuthoritySnapshotSchema`. Without this second list the
 * bidirectional coverage test would either fail on a legitimate input or have
 * to be weakened into something that proves nothing.
 */
export interface DigestCoverage {
  readonly domain: DigestDomain;
  /** Top-level schema keys this digest covers. Compared against the schema. */
  readonly covered_keys: readonly string[];
  /** Values covered that are not keys of the schema at all. */
  readonly external_inputs: readonly string[];
  /** Nested shapes folded in as their own digest rather than flattened. */
  readonly nested_digests: readonly string[];
}

export const SCOPE_CONTRACT_COVERAGE: DigestCoverage = {
  domain: SCOPE_CONTRACT_DOMAIN,
  covered_keys: ["limits", "paths"],
  external_inputs: [],
  nested_digests: [],
};

export const PROJECT_POLICY_COVERAGE: DigestCoverage = {
  domain: PROJECT_POLICY_DOMAIN,
  covered_keys: ["protected_path_groups", "rules"],
  external_inputs: [],
  nested_digests: [],
};

export const EXPANSION_EVENT_COVERAGE: DigestCoverage = {
  domain: EXPANSION_EVENT_DOMAIN,
  covered_keys: [
    "event",
    "initial_authority_digest",
    "previous_event_digest",
    "schema_version",
    "sequence",
    "session_id",
  ],
  external_inputs: [],
  nested_digests: ["event.proposed_scope"],
};

/**
 * The derived effective scope. Same keys as the declared contract by
 * construction, because it IS a contract value; only the domain differs.
 */
export const EFFECTIVE_SCOPE_COVERAGE: DigestCoverage = {
  domain: EFFECTIVE_SCOPE_DOMAIN,
  covered_keys: ["limits", "paths"],
  external_inputs: [],
  nested_digests: [],
};

/**
 * The session-start authority.
 *
 * `session_id` is the reason `external_inputs` exists at all: it is covered by
 * `initialAuthorityDigest` and is not a key of `AuthoritySnapshotSchema`.
 */
export const AUTHORITY_SNAPSHOT_COVERAGE: DigestCoverage = {
  domain: AUTHORITY_SNAPSHOT_DOMAIN,
  covered_keys: ["policy", "policy_digest", "scope", "scope_digest"],
  external_inputs: ["session_id"],
  nested_digests: ["scope.contract", "policy"],
};

/**
 * Every domain's coverage, so the invariant test iterates the set rather than
 * the cases someone remembered to list.
 */
export const DIGEST_COVERAGE: readonly DigestCoverage[] = [
  SCOPE_CONTRACT_COVERAGE,
  EFFECTIVE_SCOPE_COVERAGE,
  PROJECT_POLICY_COVERAGE,
  AUTHORITY_SNAPSHOT_COVERAGE,
  EXPANSION_EVENT_COVERAGE,
];

// =============================================================================
// Scope contract and effective scope
// =============================================================================

/**
 * Exported for the framing invariant test, which asserts that every part this
 * module produces is framed and carries no object. A test seam, following the
 * `compilePathRules` precedent in `@viberevert/checks`.
 */
export function scopeContractParts(contract: SessionScopeContract): readonly string[] {
  return [
    framedPart("paths.allowed", contract.paths.allowed),
    framedPart("paths.denied", contract.paths.denied),
    framedPart("paths.protected", contract.paths.protected),
    framedPart("limits.max_files", contract.limits?.max_files ?? null),
    framedPart("limits.max_change_groups", contract.limits?.max_change_groups ?? null),
    framedPart("limits.max_deletions", contract.limits?.max_deletions ?? null),
    framedPart("limits.deletion_denied", contract.limits?.deletion_denied ?? null),
  ];
}

/** Digest of a DECLARED contract: an initial scope, or a proposed one. */
export function scopeContractDigest(contract: SessionScopeContract): string {
  return domainSeparatedDigest(SCOPE_CONTRACT_DOMAIN, scopeContractParts(contract));
}

/**
 * Digest of a DERIVED effective scope.
 *
 * Same parts, different domain, so the value can never stand in for a declared
 * contract. The derivation itself (initial scope folded with accepted
 * `EXPAND_SESSION_SCOPE` applications) is step 10's.
 */
export function effectiveScopeDigest(contract: SessionScopeContract): string {
  return domainSeparatedDigest(EFFECTIVE_SCOPE_DOMAIN, scopeContractParts(contract));
}

// =============================================================================
// Project policy
// =============================================================================

export function projectPolicyParts(policy: ResolvedProjectPolicy): readonly string[] {
  const parts: string[] = [
    // Lengths are included so no arrangement of groups and rules can produce the
    // same part sequence as a different one.
    framedPart("protected_path_groups.length", policy.protected_path_groups.length),
    framedPart("rules.length", policy.rules.length),
  ];
  for (const group of policy.protected_path_groups) {
    parts.push(framedPart("group.group_id", group.group_id));
    parts.push(framedPart("group.patterns", group.patterns));
  }
  for (const rule of policy.rules) {
    parts.push(framedPart("rule.rule_id", rule.provenance.rule_id));
    parts.push(framedPart("rule.origin", rule.provenance.origin));
    parts.push(framedPart("rule.layer", rule.provenance.layer));
    parts.push(framedPart("rule.priority", rule.provenance.priority));
    parts.push(framedPart("rule.decision", rule.decision));
    parts.push(framedPart("rule.predicate.paths", rule.predicate.paths ?? null));
    parts.push(
      framedPart(
        "rule.predicate.scope_classification",
        rule.predicate.scope_classification ?? null,
      ),
    );
    parts.push(framedPart("rule.predicate.change_types", rule.predicate.change_types ?? null));
    parts.push(
      framedPart("rule.predicate.risk_categories", rule.predicate.risk_categories ?? null),
    );
    parts.push(
      framedPart("rule.predicate.risk_at_or_above", rule.predicate.risk_at_or_above ?? null),
    );
    parts.push(
      framedPart("rule.predicate.protected_groups", rule.predicate.protected_groups ?? null),
    );
    parts.push(framedPart("rule.predicate.match_all", rule.predicate.match_all ?? null));
  }
  return parts;
}

export function projectPolicyDigest(policy: ResolvedProjectPolicy): string {
  return domainSeparatedDigest(PROJECT_POLICY_DOMAIN, projectPolicyParts(policy));
}

// =============================================================================
// Expansion event
// =============================================================================

/**
 * The four binding parts of an intended application, always four of them.
 *
 * Fixed arity with absent values framed as `null`, the same convention the
 * application event's own optional binding already uses, so a decision's part
 * count does not depend on which arm it carries.
 */
function intendedAllowOnceParts(intended: IntendedApplication | undefined): readonly string[] {
  const binding = intended?.application === "ALLOW_ONCE" ? intended.allow_once : undefined;
  return [
    framedPart("decision.intended_application.allow_once.report_id", binding?.report_id ?? null),
    framedPart(
      "decision.intended_application.allow_once.source_report_sha256",
      binding?.source_report_sha256 ?? null,
    ),
    framedPart(
      "decision.intended_application.allow_once.source_contribution_sha256",
      binding?.source_contribution_sha256 ?? null,
    ),
    framedPart(
      "decision.intended_application.allow_once.change_group_ids",
      binding?.change_group_ids ?? null,
    ),
  ];
}

function expansionEventPayloadParts(event: ExpansionEvent): readonly string[] {
  switch (event.kind) {
    case "request":
      return [
        // M 0.9.0 step 10b removed `request.source.id` with the `agent` and
        // `integration` arms that carried it. Same rule as the `decision.source`
        // parts below: a part that is provably constant covers nothing.
        framedPart("request.source.kind", event.source.kind),
        framedPart("request.requested_at", event.requested_at),
        framedPart("request.base_effective_scope_digest", event.base_effective_scope_digest),
        framedPart("request.proposed_scope", scopeContractDigest(event.proposed_scope)),
        framedPart("request.reason", event.reason ?? null),
      ];
    case "decision":
      // M 0.9.0 step 10a removed the four `decision.source.rule_*` parts with
      // the `policy_rule` source they described. They could only ever be null
      // once a CLI-captured decision was the single source, and a part that is
      // provably constant covers nothing.
      return [
        framedPart("decision.request_digest", event.request_digest),
        framedPart("decision.decided_at", event.decided_at),
        framedPart("decision.decision", event.decision),
        framedPart("decision.reason_codes", event.reason_codes),
        framedPart("decision.source.kind", event.source.kind),
        // M 0.9.0 step 10b. The COMPLETE intended application is covered, not
        // just its mode: a retry reconstructs the application from these parts
        // alone, so a binding that could be edited without moving the digest
        // would be a waiver anyone could widen between a crash and a resume.
        framedPart(
          "decision.intended_application.application",
          event.intended_application?.application ?? null,
        ),
        ...intendedAllowOnceParts(event.intended_application),
      ];
    case "application":
      return [
        framedPart("application.decision_digest", event.decision_digest),
        framedPart("application.applied_at", event.applied_at),
        framedPart("application.application", event.application),
        // The one-time allowance is COVERED, because what it permits is
        // authority: a record whose binding could be edited without moving the
        // digest would be a waiver anyone could widen.
        framedPart("application.allow_once.report_id", event.allow_once?.report_id ?? null),
        framedPart(
          "application.allow_once.source_report_sha256",
          event.allow_once?.source_report_sha256 ?? null,
        ),
        framedPart(
          "application.allow_once.source_contribution_sha256",
          event.allow_once?.source_contribution_sha256 ?? null,
        ),
        framedPart(
          "application.allow_once.change_group_ids",
          event.allow_once?.change_group_ids ?? null,
        ),
        framedPart(
          "application.resulting_effective_scope_digest",
          event.resulting_effective_scope_digest,
        ),
      ];
  }
}

export function expansionEventParts(event: AuthorityExpansionEvent): readonly string[] {
  return [
    framedPart("schema_version", event.schema_version),
    framedPart("session_id", event.session_id),
    framedPart("sequence", event.sequence),
    framedPart("previous_event_digest", event.previous_event_digest ?? null),
    framedPart("initial_authority_digest", event.initial_authority_digest),
    framedPart("event.kind", event.event.kind),
    ...expansionEventPayloadParts(event.event),
  ];
}

/**
 * Digest of a whole expansion event.
 *
 * ONE construction for all three event kinds, so `request_digest` and
 * `decision_digest` both reference values computed the same way. The envelope is
 * covered too, which is what makes a chain alteration detectable rather than
 * only a payload alteration.
 */
export function expansionEventDigest(event: AuthorityExpansionEvent): string {
  return domainSeparatedDigest(EXPANSION_EVENT_DOMAIN, expansionEventParts(event));
}
