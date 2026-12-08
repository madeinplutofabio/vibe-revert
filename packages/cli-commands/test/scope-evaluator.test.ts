// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 8: the scope evaluator.
//
// =============================================================================
// What this file asserts, and what it deliberately cannot
// =============================================================================
//
// The fixtures here are TYPED VALUES, not parsed artifacts: an
// `AuthoritySnapshot` built through its schema, and a contribution built as a
// typed object. That is sound for the authority, which is schema-parsed below,
// and it is a KNOWN GAP for the contribution, whose `change_group_id` values a
// real producer derives and verifies.
//
// The gap is the `0.8.0-beta.2` defect shape: a consumer proven against an
// artifact the test built itself, with nothing asserting the real producer
// writes what the consumer reads. So it is closed by a separate file,
// `scope-evaluator-real-artifacts.test.ts`, which runs the real `start` and
// `end` commands and evaluates what they actually wrote to disk. This file is
// the exhaustive matrix; that one is the proof the matrix is about reality.

import {
  BUILTIN_CHECKS,
  type ChangedFileInput,
  type DetectorResult,
  isClusterRuleId,
  type RawFindingSet,
  runChecks,
} from "@viberevert/checks";
import {
  type AuthoritySnapshot,
  AuthoritySnapshotSchema,
  CONTRIBUTION_FILE_SCHEMA_VERSION,
  type ContributionOperation,
  type PathState,
  type ProjectPolicyRule,
  type SessionContributionEntry,
  type SessionContributionFile,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { evaluateScope, type ScopeEvaluationResult } from "../src/scope-evaluator.js";

// =============================================================================
// Fixtures
// =============================================================================

const SESSION_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CHECKPOINT_ID = "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const SHA_A = "0".repeat(40);
/** The contribution's verified byte digest, as the loader would supply it. */
const CONTRIBUTION_SHA = "c".repeat(64);
const SHA_B = "abcdef0123456789abcdef0123456789abcdef01";
const ABSENT_STATE: PathState = { worktree: { kind: "absent" }, index: { kind: "absent" } };

/** A group id per logical group. Shape-valid; see the header on the gap. */
function groupId(n: number): string {
  return `cg_${String(n).repeat(64).slice(0, 64)}`;
}

function entry(
  path: string,
  overrides: {
    readonly operation?: ContributionOperation;
    readonly previous_path?: string;
    readonly group?: number;
  } = {},
): SessionContributionEntry {
  const operation = overrides.operation ?? "modified";
  return {
    path,
    ...(overrides.previous_path !== undefined ? { previous_path: overrides.previous_path } : {}),
    operation,
    facets: [],
    change_group_id: groupId(overrides.group ?? 1),
    before: ABSENT_STATE,
    after: ABSENT_STATE,
    content_delta: { kind: "none" },
  };
}

function contribution(entries: readonly SessionContributionEntry[]): SessionContributionFile {
  return {
    schema_version: CONTRIBUTION_FILE_SCHEMA_VERSION,
    session_id: SESSION_ID,
    checkpoint_id: CHECKPOINT_ID,
    before_head_sha: SHA_A,
    after_head_sha: SHA_B,
    captured_at: "2026-05-04T10:30:11Z",
    ended_at: "2026-05-04T11:00:00Z",
    // The schema infers a MUTABLE array, so a readonly parameter is copied.
    entries: [...entries].sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}

interface ScopeInput {
  readonly allowed?: readonly string[];
  readonly denied?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly limits?: {
    readonly max_files?: number;
    readonly max_change_groups?: number;
    readonly max_deletions?: number;
    readonly deletion_denied?: readonly string[];
  };
}

function rule(
  ruleId: string,
  predicate: ProjectPolicyRule["predicate"],
  decision: ProjectPolicyRule["decision"] = "DENY",
  priority = 100,
): ProjectPolicyRule {
  return {
    predicate,
    decision,
    provenance: {
      rule_id: `project.${ruleId}`,
      origin: "local_project",
      layer: "project",
      priority,
    },
  };
}

/** Limits with mutable arrays, which is what the schema infers. */
function toLimits(limits: NonNullable<ScopeInput["limits"]>): Record<string, unknown> {
  return {
    ...(limits.max_files !== undefined ? { max_files: limits.max_files } : {}),
    ...(limits.max_change_groups !== undefined
      ? { max_change_groups: limits.max_change_groups }
      : {}),
    ...(limits.max_deletions !== undefined ? { max_deletions: limits.max_deletions } : {}),
    ...(limits.deletion_denied !== undefined
      ? { deletion_denied: [...limits.deletion_denied].sort() }
      : {}),
  };
}

/**
 * An authority snapshot, built THROUGH its schema.
 *
 * The schema recomputes and verifies both digests on parse, so a fixture that
 * drifted from its own digest would fail here rather than producing an
 * evaluation against an authority no producer could have written.
 */
function authority(input: {
  readonly scope?: ScopeInput;
  readonly rules?: readonly ProjectPolicyRule[];
  readonly protectedGroups?: readonly {
    readonly group_id: string;
    readonly patterns: readonly string[];
  }[];
}): AuthoritySnapshot {
  const scope =
    input.scope === undefined
      ? undefined
      : {
          contract: {
            paths: {
              allowed: [...(input.scope.allowed ?? [])].sort(),
              denied: [...(input.scope.denied ?? [])].sort(),
              protected: [...(input.scope.protectedPaths ?? [])].sort(),
            },
            ...(input.scope.limits !== undefined ? { limits: toLimits(input.scope.limits) } : {}),
          },
          acceptance: { kind: "config_declared" as const, authorized_at: "2026-05-04T10:30:00Z" },
        };
  const policy =
    input.rules === undefined
      ? undefined
      : {
          protected_path_groups: [...(input.protectedGroups ?? [])]
            .map((g) => ({ group_id: g.group_id, patterns: [...g.patterns].sort() }))
            .sort((a, b) => (a.group_id < b.group_id ? -1 : 1)),
          rules: [...input.rules].sort((a, b) =>
            a.provenance.rule_id < b.provenance.rule_id ? -1 : 1,
          ),
        };
  // Digests are derived here and re-verified by the schema, so the fixture
  // cannot disagree with itself.
  const { projectPolicyDigest, scopeContractDigest } = AUTHORITY_DIGESTS;
  return AuthoritySnapshotSchema.parse({
    ...(scope !== undefined ? { scope, scope_digest: scopeContractDigest(scope.contract) } : {}),
    ...(policy !== undefined ? { policy, policy_digest: projectPolicyDigest(policy) } : {}),
  });
}

function finding(overrides: Partial<DetectorResult> = {}): DetectorResult {
  return {
    id: "path-classifier.generic.gh-actions",
    title: "Test finding",
    level: "medium",
    confidence: "medium",
    category: "infra",
    message: "test message",
    evidence: [{ detail: "d" }],
    affected_paths: ["src/a.ts"],
    ...overrides,
  };
}

function raw(findings: readonly DetectorResult[] = []): RawFindingSet<DetectorResult> {
  return { kind: "raw", findings };
}

function evaluated(
  file: SessionContributionFile,
  snapshot: AuthoritySnapshot,
  findings: readonly DetectorResult[] = [],
): ScopeEvaluationResult {
  const out = evaluateScope({
    contribution: file,
    contributionSha256: CONTRIBUTION_SHA,
    authority: snapshot,
    findings: raw(findings),
  });
  if (out.outcome !== "evaluated") {
    throw new Error(`expected an evaluation, got failure ${out.failure.code}`);
  }
  return out.result;
}

function failureOf(
  file: SessionContributionFile,
  snapshot: AuthoritySnapshot,
  findings: readonly DetectorResult[] = [],
): string {
  const out = evaluateScope({
    contribution: file,
    contributionSha256: CONTRIBUTION_SHA,
    authority: snapshot,
    findings: raw(findings),
  });
  if (out.outcome !== "failed") {
    throw new Error("expected a failure, got an evaluation");
  }
  return out.failure.code;
}

// Imported lazily into one object so the fixture builder above reads cleanly.
import * as AUTHORITY_DIGESTS from "@viberevert/session-format";

// =============================================================================
// Classification
// =============================================================================

describe("path classification follows the published table", () => {
  const cases: readonly [string, ScopeInput, string, string][] = [
    ["within an envelope", { allowed: ["src/**"] }, "src/a.ts", "within_scope"],
    ["outside an envelope", { allowed: ["src/**"] }, "docs/a.md", "outside_scope"],
    [
      "denied beats allowed",
      { allowed: ["src/**"], denied: ["src/secrets/**"] },
      "src/secrets/a.ts",
      "outside_scope",
    ],
    [
      "protected beats allowed",
      { allowed: ["src/**"], protectedPaths: ["src/a.ts"] },
      "src/a.ts",
      "protected",
    ],
    [
      "protected beats denied",
      { allowed: ["src/**"], denied: ["src/**"], protectedPaths: ["src/a.ts"] },
      "src/a.ts",
      "protected",
    ],
    ["no envelope declared", { denied: ["docs/**"] }, "src/a.ts", "unclassified"],
    ["denied with no envelope", { denied: ["docs/**"] }, "docs/a.md", "outside_scope"],
  ];

  it.each(cases)("%s", (_label, scope, path, expectedClass) => {
    const result = evaluated(contribution([entry(path)]), authority({ scope }));
    expect(result.groups[0]?.paths[0]?.classification).toBe(expectedClass);
  });

  it("emits the code that distinguishes DENIED from merely outside", () => {
    // Both are `outside_scope`, and the published contract keeps them distinct
    // through the reason code rather than through a fifth class. A consumer
    // that cannot tell them apart cannot explain the violation.
    const denied = evaluated(
      contribution([entry("src/secrets/a.ts")]),
      authority({ scope: { allowed: ["src/**"], denied: ["src/secrets/**"] } }),
    );
    expect(denied.groups[0]?.paths[0]?.reason_codes).toEqual(["scope.path_denied"]);

    const outside = evaluated(
      contribution([entry("docs/a.md")]),
      authority({ scope: { allowed: ["src/**"] } }),
    );
    expect(outside.groups[0]?.paths[0]?.reason_codes).toEqual([
      "scope.path_outside_declared_scope",
    ]);
  });

  it("omits classification entirely when no scope was declared", () => {
    // The policy-only mode. An absent classification is not `unclassified`:
    // that one means a contract was declared with no positive envelope.
    const result = evaluated(
      contribution([entry("src/a.ts")]),
      authority({ rules: [rule("all", { match_all: true })] }),
    );
    expect(result.evaluated).toEqual({ scope: false, policy: true });
    expect(result.groups[0]?.classification).toBeUndefined();
    expect(result.groups[0]?.paths[0]?.classification).toBeUndefined();
  });
});

// =============================================================================
// Group atomicity and aliases
// =============================================================================

describe("classification is per change group", () => {
  it("a group with ONE outside path is outside as a whole", () => {
    const result = evaluated(
      contribution([entry("src/a.ts", { group: 1 }), entry("docs/a.md", { group: 1 })]),
      authority({ scope: { allowed: ["src/**"] } }),
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.classification).toBe("outside_scope");
    expect(result.groups[0]?.scope_violation_candidate).toBe(true);
  });

  it.each([
    [["src/a.ts", "docs/a.md"], "outside_scope"],
    [["src/a.ts", "src/b.ts"], "within_scope"],
  ])("aggregates %s to %s", (paths, expectedClass) => {
    const result = evaluated(
      contribution(paths.map((p) => entry(p, { group: 1 }))),
      authority({ scope: { allowed: ["src/**"] } }),
    );
    expect(result.groups[0]?.classification).toBe(expectedClass);
  });

  it("ranks unclassified ABOVE within_scope", () => {
    // With no positive envelope every path is unclassified, so this needs a
    // mixed group: `allowed` names one path, the other matches nothing. The
    // group must not read as fully declared on the strength of one alias.
    const result = evaluated(
      contribution([entry("src/a.ts", { group: 1 }), entry("other/b.ts", { group: 1 })]),
      authority({ scope: { allowed: [], denied: ["nothing/**"] } }),
    );
    expect(result.groups[0]?.classification).toBe("unclassified");
    // And unclassified is NOT a violation candidate: nothing was crossed.
    expect(result.groups[0]?.scope_violation_candidate).toBe(false);
  });

  it("ranks protected above outside_scope", () => {
    const result = evaluated(
      contribution([entry("docs/a.md", { group: 1 }), entry(".env", { group: 1 })]),
      authority({ scope: { allowed: ["src/**"], protectedPaths: [".env"] } }),
    );
    expect(result.groups[0]?.classification).toBe("protected");
  });

  it("keeps separate groups separate, in the CONTRIBUTION's canonical order", () => {
    // The order is first appearance over path-sorted entries, which is the
    // order `buildGroupRelations` produces and the order selective recovery
    // acts on. It is NOT the caller's order: `docs/a.md` sorts before
    // `src/a.ts`, so group 2 comes first here even though it was passed second.
    // Sharing that function is locked decision 10, and this is what sharing it
    // buys: no consumer needs a second sort, and none can disagree.
    const result = evaluated(
      contribution([entry("src/a.ts", { group: 1 }), entry("docs/a.md", { group: 2 })]),
      authority({ scope: { allowed: ["src/**"] } }),
    );
    expect(result.groups.map((g) => g.change_group_id)).toEqual([groupId(2), groupId(1)]);
    expect(result.groups.map((g) => g.classification)).toEqual(["outside_scope", "within_scope"]);
  });
});

describe("a rename is judged through its FULL alias set", () => {
  it.each([
    ["out of an allowed area", "docs/a.md", "src/a.ts", "outside_scope"],
    ["into an allowed area", "src/a.ts", "docs/a.md", "outside_scope"],
    ["within the allowed area", "src/b.ts", "src/a.ts", "within_scope"],
  ])("renamed %s", (_label, path, previous, expectedClass) => {
    // Both names are classified, and the worse one decides. A file moved out of
    // a protected area cannot escape by its new name, and one moved into an
    // allowed area does not become clean because of where it landed.
    const result = evaluated(
      contribution([entry(path, { operation: "renamed", previous_path: previous })]),
      authority({ scope: { allowed: ["src/**"] } }),
    );
    expect(result.groups[0]?.paths.map((p) => p.path).sort()).toEqual([path, previous].sort());
    expect(result.groups[0]?.classification).toBe(expectedClass);
  });

  it("classifies a rename INTO a protected area as protected", () => {
    const result = evaluated(
      contribution([
        entry(".github/workflows/x.yml", { operation: "renamed", previous_path: "src/x.yml" }),
      ]),
      authority({ scope: { allowed: ["src/**"], protectedPaths: [".github/workflows/**"] } }),
    );
    expect(result.groups[0]?.classification).toBe("protected");
  });
});

// =============================================================================
// Deletion constraints
// =============================================================================

describe("deletion constraints", () => {
  it("flags a DELETED path the contract forbids deleting", () => {
    const result = evaluated(
      contribution([entry("migrations/001.sql", { operation: "deleted" })]),
      authority({
        scope: { allowed: ["migrations/**"], limits: { deletion_denied: ["migrations/**"] } },
      }),
    );
    expect(result.groups[0]?.paths[0]?.deletion_denied).toBe(true);
    expect(result.groups[0]?.reason_codes).toContain("scope.deletion_denied_path");
    // A direct per-group violation even though the path is WITHIN scope, which
    // is the case a classification-only evaluator would have missed.
    expect(result.groups[0]?.classification).toBe("within_scope");
    expect(result.groups[0]?.scope_violation_candidate).toBe(true);
  });

  it("does NOT flag a modified path the contract only forbids deleting", () => {
    const result = evaluated(
      contribution([entry("migrations/001.sql", { operation: "modified" })]),
      authority({
        scope: { allowed: ["migrations/**"], limits: { deletion_denied: ["migrations/**"] } },
      }),
    );
    expect(result.groups[0]?.paths[0]?.deletion_denied).toBe(false);
    expect(result.groups[0]?.scope_violation_candidate).toBe(false);
  });
});

// =============================================================================
// Aggregate violations
// =============================================================================

describe("authority-wide budgets are separate from group violations", () => {
  const threeGroups = contribution([
    entry("src/a.ts", { group: 1 }),
    entry("src/b.ts", { group: 2 }),
    entry("src/c.ts", { group: 3, operation: "deleted" }),
  ]);

  it("reports max_files with its numbers and every contributing group", () => {
    const result = evaluated(
      threeGroups,
      authority({ scope: { allowed: ["src/**"], limits: { max_files: 2 } } }),
    );
    expect(result.aggregate_violations).toEqual([
      {
        constraint: "max_files",
        limit: 2,
        actual: 3,
        reason_code: "scope.budget_files_exceeded",
        contributing_change_group_ids: [groupId(1), groupId(2), groupId(3)],
      },
    ]);
    // And NO group is labelled the violator, which is the whole point.
    expect(result.groups.every((g) => !g.scope_violation_candidate)).toBe(true);
  });

  it("reports max_change_groups over the distinct group count", () => {
    const result = evaluated(
      threeGroups,
      authority({ scope: { allowed: ["src/**"], limits: { max_change_groups: 2 } } }),
    );
    expect(result.aggregate_violations[0]?.constraint).toBe("max_change_groups");
    expect(result.aggregate_violations[0]?.actual).toBe(3);
  });

  it("names ONLY the deleting groups for max_deletions", () => {
    // Narrower than "every group", and still not an accusation. A step 9 that
    // had to recompute this would be recomputing what the evaluator knew.
    const result = evaluated(
      threeGroups,
      authority({ scope: { allowed: ["src/**"], limits: { max_deletions: 0 } } }),
    );
    expect(result.aggregate_violations).toEqual([
      {
        constraint: "max_deletions",
        limit: 0,
        actual: 1,
        reason_code: "scope.deletion_limit_exceeded",
        contributing_change_group_ids: [groupId(3)],
      },
    ]);
  });

  it("treats max_deletions: 0 as a real constraint, and an exact count as met", () => {
    const atLimit = evaluated(
      threeGroups,
      authority({ scope: { allowed: ["src/**"], limits: { max_deletions: 1 } } }),
    );
    expect(atLimit.aggregate_violations).toEqual([]);
  });

  it("reports several budgets at once", () => {
    const result = evaluated(
      threeGroups,
      authority({
        scope: {
          allowed: ["src/**"],
          limits: { max_files: 1, max_change_groups: 1, max_deletions: 0 },
        },
      }),
    );
    expect(result.aggregate_violations.map((a) => a.constraint)).toEqual([
      "max_files",
      "max_change_groups",
      "max_deletions",
    ]);
  });
});

// =============================================================================
// Predicate semantics
// =============================================================================

describe("predicate evaluation is three-valued", () => {
  const file = contribution([entry("src/a.ts", { operation: "modified" })]);

  it("ANDs across fields and ORs within an array", () => {
    const result = evaluated(
      file,
      authority({
        scope: { allowed: ["src/**"] },
        rules: [
          rule("both", { paths: ["other/**", "src/**"], change_types: ["modified", "renamed"] }),
        ],
      }),
    );
    const verdict = result.groups[0]?.rules[0];
    expect(verdict?.verdict).toBe("matched");
    expect(verdict?.fields.find((f) => f.field === "paths")?.matched_values).toEqual(["src/**"]);
    expect(verdict?.fields.find((f) => f.field === "change_types")?.matched_values).toEqual([
      "modified",
    ]);
  });

  it("fails the rule when ANY field fails", () => {
    const result = evaluated(
      file,
      authority({
        scope: { allowed: ["src/**"] },
        rules: [rule("one-fails", { paths: ["src/**"], change_types: ["deleted"] })],
      }),
    );
    expect(result.groups[0]?.rules[0]?.verdict).toBe("not_matched");
  });

  it("reports a scope-dependent field as NOT EVALUABLE without a scope", () => {
    const result = evaluated(
      file,
      authority({ rules: [rule("needs-scope", { scope_classification: ["outside_scope"] })] }),
    );
    const verdict = result.groups[0]?.rules[0];
    expect(verdict?.verdict).toBe("not_evaluable");
    expect(verdict?.fields[0]?.verdict).toBe("not_evaluable");
    expect(result.reason_codes).toContain("policy.not_evaluable_without_scope");
    // Never read as satisfied, which is the middle evaluation mode's whole rule.
    expect(result.groups[0]?.first_matched_rule_id).toBeUndefined();
  });

  it("lets NOT_MATCHED dominate NOT_EVALUABLE", () => {
    // Kleene: a rule with one definitively failed field cannot match whatever
    // the unknown field would have said. Reporting uncertainty would overstate
    // it, and `undetermined_by` is what consumes that distinction.
    const result = evaluated(
      file,
      authority({
        rules: [
          rule("mixed", { scope_classification: ["outside_scope"], change_types: ["deleted"] }),
        ],
      }),
    );
    expect(result.groups[0]?.rules[0]?.verdict).toBe("not_matched");
    expect(result.groups[0]?.undetermined_by).toEqual([]);
  });

  it("evaluates match_all as matched with no values", () => {
    const result = evaluated(file, authority({ rules: [rule("all", { match_all: true })] }));
    expect(result.groups[0]?.rules[0]?.verdict).toBe("matched");
    expect(result.groups[0]?.rules[0]?.fields).toEqual([
      { field: "match_all", verdict: "matched", matched_values: [] },
    ]);
  });

  it("matches scope_classification against the GROUP's class", () => {
    const result = evaluated(
      contribution([entry("src/a.ts", { group: 1 }), entry("docs/a.md", { group: 1 })]),
      authority({
        scope: { allowed: ["src/**"] },
        rules: [rule("outside", { scope_classification: ["outside_scope"] })],
      }),
    );
    expect(result.groups[0]?.rules[0]?.verdict).toBe("matched");
  });

  it("matches protected_groups through any alias", () => {
    const result = evaluated(
      contribution([
        entry("infra/main.tf", { operation: "renamed", previous_path: "old/main.tf" }),
      ]),
      authority({
        rules: [rule("pg", { protected_groups: ["project.infra"] })],
        protectedGroups: [{ group_id: "project.infra", patterns: ["old/**"] }],
      }),
    );
    expect(result.groups[0]?.rules[0]?.verdict).toBe("matched");
    // Recorded per PATH too, so the explanation can name which alias matched.
    const matched = result.groups[0]?.paths.find((p) => p.path === "old/main.tf");
    expect(matched?.matched_protected_groups).toEqual(["project.infra"]);
  });

  it("does NOT let a policy protected group change a path's CLASSIFICATION", () => {
    // Classification comes from the contract. If a policy group could change
    // it, classification would depend on policy, and the published table says
    // it depends on the contract.
    const result = evaluated(
      contribution([entry("src/a.ts")]),
      authority({
        scope: { allowed: ["src/**"] },
        rules: [rule("pg", { protected_groups: ["project.src"] })],
        protectedGroups: [{ group_id: "project.src", patterns: ["src/**"] }],
      }),
    );
    expect(result.groups[0]?.classification).toBe("within_scope");
    expect(result.groups[0]?.paths[0]?.matched_protected_groups).toEqual(["project.src"]);
  });
});

describe("first match wins, and a provisional match is not called the winner", () => {
  const file = contribution([entry("src/a.ts")]);

  it("takes the first matched rule in precedence order", () => {
    const result = evaluated(
      file,
      authority({
        scope: { allowed: ["src/**"] },
        rules: [
          rule("late", { match_all: true }, "ALLOW", 200),
          rule("early", { paths: ["src/**"] }, "DENY", 10),
        ],
      }),
    );
    expect(result.groups[0]?.rules.map((r) => r.rule_id)).toEqual([
      "project.early",
      "project.late",
    ]);
    expect(result.groups[0]?.first_matched_rule_id).toBe("project.early");
    expect(result.groups[0]?.undetermined_by).toEqual([]);
  });

  it("records a HIGHER-precedence not-evaluable rule in undetermined_by", () => {
    // The correction that matters: the lower rule matched, but a rule that
    // would have outranked it could not be evaluated, so this result is not
    // proven to govern. Step 9 must treat it as unresolved authority rather
    // than permitting on the lower rule.
    const result = evaluated(
      file,
      authority({
        rules: [
          rule("unknown-first", { scope_classification: ["protected"] }, "DENY", 10),
          rule("permits", { match_all: true }, "ALLOW", 200),
        ],
      }),
    );
    expect(result.groups[0]?.first_matched_rule_id).toBe("project.permits");
    expect(result.groups[0]?.undetermined_by).toEqual(["project.unknown-first"]);
  });

  it("ignores a LOWER-precedence not-evaluable rule once something matched", () => {
    const result = evaluated(
      file,
      authority({
        rules: [
          rule("permits", { match_all: true }, "ALLOW", 10),
          rule("unknown-later", { scope_classification: ["protected"] }, "DENY", 200),
        ],
      }),
    );
    expect(result.groups[0]?.first_matched_rule_id).toBe("project.permits");
    expect(result.groups[0]?.undetermined_by).toEqual([]);
  });

  it("names EVERY not-evaluable rule when nothing matched", () => {
    // With no match, any of them could have been the one that matched, so all
    // of them qualify. Narrowing to "higher precedence than the match" has no
    // meaning when there is no match.
    const result = evaluated(
      file,
      authority({
        rules: [
          rule("a", { scope_classification: ["protected"] }, "DENY", 10),
          rule("b", { scope_classification: ["outside_scope"] }, "DENY", 20),
        ],
      }),
    );
    expect(result.groups[0]?.first_matched_rule_id).toBeUndefined();
    expect(result.groups[0]?.undetermined_by).toEqual(["project.a", "project.b"]);
  });

  it("breaks a priority tie by rule id, deterministically", () => {
    const result = evaluated(
      file,
      authority({
        scope: { allowed: ["src/**"] },
        rules: [
          rule("zebra", { match_all: true }, "ALLOW", 100),
          rule("alpha", { match_all: true }, "DENY", 100),
        ],
      }),
    );
    expect(result.groups[0]?.first_matched_rule_id).toBe("project.alpha");
  });
});

// =============================================================================
// Finding eligibility
// =============================================================================

describe("only eligible findings become policy evidence", () => {
  const file = contribution([entry("src/a.ts")]);

  it("uses an eligible finding's level and category", () => {
    const result = evaluated(
      file,
      authority({
        rules: [rule("risky", { risk_at_or_above: "high" })],
      }),
      [finding({ level: "critical", category: "infra", affected_paths: ["src/a.ts"] })],
    );
    expect(result.groups[0]?.risk.level).toBe("critical");
    expect(result.groups[0]?.risk.categories).toEqual(["infra"]);
    expect(result.groups[0]?.rules[0]?.verdict).toBe("matched");
  });

  it("EXCLUDES a task-text-drift finding from risk evidence, and names it", () => {
    // The transitive intent route, closed. A drift finding is attributable and
    // well-formed, and it is excluded anyway, because its content is a function
    // of the intent text. Obligation 6: named as excluded, not silently absent.
    const result = evaluated(
      file,
      authority({ rules: [rule("risky", { risk_at_or_above: "low" })] }),
      [
        finding({
          id: "scope-expansion.payments",
          level: "critical",
          category: "scope-expansion",
          recommendation: "look",
          affected_paths: ["src/a.ts"],
        }),
      ],
    );
    expect(result.groups[0]?.risk.level).toBeUndefined();
    expect(result.groups[0]?.risk.categories).toEqual([]);
    expect(result.groups[0]?.risk.excluded_context_rule_ids).toEqual(["scope-expansion.payments"]);
    // A report of ONLY drift findings cannot satisfy even the most generic
    // risk rule, which is the assertion the contract document asks for.
    expect(result.groups[0]?.rules[0]?.verdict).toBe("not_matched");
  });

  it("treats an empty eligible set as NOT MATCHED, not unknown", () => {
    const result = evaluated(
      file,
      authority({ rules: [rule("risky", { risk_at_or_above: "low" })] }),
    );
    expect(result.groups[0]?.rules[0]?.verdict).toBe("not_matched");
  });

  it("attributes a finding to every group its paths belong to", () => {
    const result = evaluated(
      contribution([entry("src/a.ts", { group: 1 }), entry("src/b.ts", { group: 2 })]),
      authority({ rules: [rule("all", { match_all: true })] }),
      [finding({ level: "high", recommendation: "fix", affected_paths: ["src/a.ts", "src/b.ts"] })],
    );
    expect(result.groups.map((g) => g.risk.level)).toEqual(["high", "high"]);
  });
});

// =============================================================================
// Typed failures
// =============================================================================

describe("every refusal is a returned failure, never a throw", () => {
  const file = contribution([entry("src/a.ts")]);
  const snapshot = authority({ scope: { allowed: ["src/**"] } });

  it("unknown_finding_rule, checked BEFORE eligibility", () => {
    // Order matters: the evaluator cannot know whether an unmappable rule is
    // context-only, so it must not classify it in either direction.
    expect(failureOf(file, snapshot, [finding({ id: "no-such-detector.rule" })])).toBe(
      "unknown_finding_rule",
    );
  });

  it("duplicate_finding_identity", () => {
    const one = finding({ affected_paths: ["src/a.ts"] });
    expect(failureOf(file, snapshot, [one, { ...one, message: "other" }])).toBe(
      "duplicate_finding_identity",
    );
  });

  it("unattributed_finding for an EMPTY path set", () => {
    expect(failureOf(file, snapshot, [finding({ affected_paths: [] })])).toBe(
      "unattributed_finding",
    );
  });

  it("unattributed_finding for a PARTLY unmappable path set", () => {
    // Any unmapped path fails, not only a wholly unmapped set: a partial miss
    // means the findings and the contribution describe different universes.
    expect(
      failureOf(file, snapshot, [finding({ affected_paths: ["docs/x.md", "src/a.ts"] })]),
    ).toBe("unattributed_finding");
  });

  it("invalid_scope_pattern from a programmatically injected contract", () => {
    // Unreachable through configuration, because the input schemas enforce the
    // same grammar. Reachable through `core.startSession`, which accepts a
    // snapshot, so the evaluator refuses rather than trusting its input.
    const injected = {
      ...snapshot,
      scope: {
        ...snapshot.scope,
        contract: { paths: { allowed: ["src/{a,b}/**"], denied: [], protected: [] } },
      },
    } as AuthoritySnapshot;
    const out = evaluateScope({
      contribution: file,
      contributionSha256: CONTRIBUTION_SHA,
      authority: injected,
      findings: raw(),
    });
    expect(out.outcome).toBe("failed");
    if (out.outcome !== "failed") return;
    expect(out.failure.code).toBe("invalid_scope_pattern");
    if (out.failure.code !== "invalid_scope_pattern") return;
    expect(out.failure.field).toBe("paths.allowed");
    expect(out.failure.invalid[0]?.pattern).toBe("src/{a,b}/**");
  });

  it("unattributed_finding for a CONTEXT-ONLY finding too", () => {
    // CORRECTED in step 9: this previously recorded the rule id in a list and
    // carried on. That list had nowhere to live once the evaluation is
    // PERSISTED, so a context-only finding would have been silently absent,
    // breaking the promise that it is explicitly excluded. Eligibility stopped
    // discriminating the failure, which is why the code is no longer named for
    // it. Failing on both keeps the evidence universe whole without making
    // context authoritative.
    expect(
      failureOf(file, snapshot, [
        finding({
          id: "scope-expansion.auth",
          category: "scope-expansion",
          level: "high",
          recommendation: "look",
          affected_paths: [],
        }),
      ]),
    ).toBe("unattributed_finding");
  });

  it("unattributed_finding names the paths that did not map", () => {
    const out = evaluateScope({
      contribution: file,
      contributionSha256: CONTRIBUTION_SHA,
      authority: snapshot,
      findings: raw([finding({ affected_paths: ["docs/x.md", "src/a.ts"] })]),
    });
    expect(out.outcome).toBe("failed");
    if (out.outcome !== "failed") return;
    if (out.failure.code !== "unattributed_finding") throw new Error("wrong failure");
    expect(out.failure.unmapped_paths).toEqual(["docs/x.md"]);
  });
});

// =============================================================================
// Purity and determinism
// =============================================================================

describe("the evaluator is pure and deterministic", () => {
  const file = contribution([
    entry("src/a.ts", { group: 1 }),
    entry("docs/b.md", { group: 2, operation: "deleted" }),
  ]);
  const snapshot = authority({
    scope: { allowed: ["src/**"], limits: { max_deletions: 0 } },
    rules: [
      rule("all", { match_all: true }, "WARN"),
      rule("outside", { scope_classification: ["outside_scope"] }),
    ],
  });
  const findings = [
    finding({ affected_paths: ["src/a.ts"] }),
    finding({
      id: "test-gap.rails.migrations",
      category: "tests",
      level: "high",
      recommendation: "add tests",
      affected_paths: ["docs/b.md"],
    }),
  ];

  it("mutates nothing it was given", () => {
    const before = JSON.stringify({ file, snapshot, findings });
    evaluateScope({
      contribution: file,
      contributionSha256: CONTRIBUTION_SHA,
      authority: snapshot,
      findings: raw(findings),
    });
    expect(JSON.stringify({ file, snapshot, findings })).toBe(before);
  });

  it("survives DEEP-FROZEN inputs", () => {
    const deepFreeze = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      for (const inner of Object.values(value)) deepFreeze(inner);
      Object.freeze(value);
    };
    const frozenFile = JSON.parse(JSON.stringify(file)) as SessionContributionFile;
    const frozenFindings = JSON.parse(JSON.stringify(findings)) as DetectorResult[];
    deepFreeze(frozenFile);
    deepFreeze(frozenFindings);
    deepFreeze(snapshot);
    expect(() =>
      evaluateScope({
        contribution: frozenFile,
        contributionSha256: CONTRIBUTION_SHA,
        authority: snapshot,
        findings: raw(frozenFindings),
      }),
    ).not.toThrow();
  });

  it("produces byte-identical output twice", () => {
    const once = JSON.stringify(evaluated(file, snapshot, findings));
    const twice = JSON.stringify(evaluated(file, snapshot, findings));
    expect(twice).toBe(once);
  });

  it("is independent of finding order", () => {
    const forward = JSON.stringify(evaluated(file, snapshot, findings));
    const backward = JSON.stringify(evaluated(file, snapshot, [...findings].reverse()));
    expect(backward).toBe(forward);
  });

  it("sorts every code list and every path list", () => {
    const result = evaluated(file, snapshot, findings);
    for (const group of result.groups) {
      expect(group.reason_codes).toEqual([...group.reason_codes].sort());
      expect(group.paths.map((p) => p.path)).toEqual(group.paths.map((p) => p.path).sort());
    }
    expect(result.reason_codes).toEqual([...result.reason_codes].sort());
  });
});

// =============================================================================
// The decisive control: clustering must not reach policy
// =============================================================================

describe("crossing the clustering threshold changes nothing here", () => {
  const SUBJECT = "src/subject.ts";

  function changedFile(path: string, text: string): ChangedFileInput {
    return {
      path,
      status: "modified",
      addedLines: [{ line: 1, text }],
      removedLines: [],
      isBinary: false,
    };
  }

  /**
   * Evaluate the SUBJECT group with `padding` extra low-finding files that
   * belong to OTHER groups.
   *
   * The padding changes the report stream, because enough low findings force
   * `cluster.low-tail`. It cannot change the subject group's own evidence, so
   * the subject's evaluation must be byte-identical across both runs. That is
   * the whole claim: clustering is presentation and cannot move a policy input.
   */
  function evaluateWithPadding(padding: number): {
    readonly subject: string;
    readonly clustered: boolean;
  } {
    const files: ChangedFileInput[] = [
      changedFile(SUBJECT, `    "left-pad": "^1.3.0",`),
      ...Array.from({ length: padding }, (_, i) =>
        changedFile(`pad/p${String(i).padStart(2, "0")}/package.json`, `    "left-pad": "^1.3.0",`),
      ),
    ];
    const run = runChecks(BUILTIN_CHECKS, {
      changedFiles: files,
      detectedFrameworks: [],
      configChecks: {
        secrets: true,
        dependencies: true,
        migrations: true,
        auth: true,
        payments: true,
        infra: true,
        tests: true,
        scope_expansion: true,
      },
    });
    const file = contribution([
      entry(SUBJECT, { group: 1 }),
      ...Array.from({ length: padding }, (_, i) =>
        entry(`pad/p${String(i).padStart(2, "0")}/package.json`, { group: 2 }),
      ),
    ]);
    const result = evaluated(
      file,
      authority({
        scope: { allowed: ["src/**"] },
        rules: [rule("risky", { risk_at_or_above: "low" }, "WARN")],
      }),
      run.raw_results.findings,
    );
    const subject = result.groups.find((g) => g.change_group_id === groupId(1));
    return {
      subject: JSON.stringify(subject),
      clustered: run.report_results.findings.some((f) => isClusterRuleId(f.id)),
    };
  }

  it("does not cluster below the threshold and DOES above it", () => {
    // The control on the control. Without this, both runs could be identical
    // because neither clustered, and the assertion below would prove nothing.
    expect(evaluateWithPadding(0).clustered).toBe(false);
    expect(evaluateWithPadding(25).clustered).toBe(true);
  });

  it("evaluates the subject group identically either way", () => {
    expect(evaluateWithPadding(25).subject).toBe(evaluateWithPadding(0).subject);
  });
});
