// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: the evaluator's two new inputs.
//
// The GOVERNING SCOPE, which is the declared contract folded with every applied
// expansion, and the verified WAIVERS that apply to this contribution. Both are
// supplied rather than discovered: the evaluator sees no filesystem, so the
// caller folds and filters, and these tests pin what the evaluator does with
// what it is handed, including every way it refuses.
//
// `classifyChangeGroups` is here too, because its whole reason to exist is
// answering the candidacy question about a contract that is nobody's authority,
// and it must answer it the same way the evaluation does.

import {
  type AllowOnceBinding,
  type AuthoritySnapshot,
  AuthoritySnapshotSchema,
  CONTRIBUTION_FILE_SCHEMA_VERSION,
  effectiveScopeDigest,
  type PathState,
  projectPolicyDigest,
  type SessionContributionEntry,
  type SessionContributionFile,
  type SessionScopeContract,
  scopeContractDigest,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { classifyChangeGroups, evaluateScope } from "../src/scope-evaluator.js";

const SESSION_ID = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CHECKPOINT_ID = "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CONTRIBUTION_SHA = "c".repeat(64);
const OTHER_CONTRIBUTION_SHA = "d".repeat(64);
const REPORT_SHA = "e".repeat(64);
const ABSENT: PathState = { worktree: { kind: "absent" }, index: { kind: "absent" } };

const GROUP_IN = `cg_${"1".repeat(64)}`;
const GROUP_OUT = `cg_${"2".repeat(64)}`;

const NARROW: SessionScopeContract = {
  paths: { allowed: ["src/**"], denied: [], protected: [] },
};
const WIDE: SessionScopeContract = {
  paths: { allowed: ["docs/**", "src/**"], denied: [], protected: [] },
};

function entry(path: string, group: string): SessionContributionEntry {
  return {
    path,
    operation: "modified",
    facets: [],
    change_group_id: group,
    before: ABSENT,
    after: ABSENT,
    content_delta: { kind: "none" },
  };
}

const CONTRIBUTION: SessionContributionFile = {
  schema_version: CONTRIBUTION_FILE_SCHEMA_VERSION,
  session_id: SESSION_ID,
  checkpoint_id: CHECKPOINT_ID,
  before_head_sha: "0".repeat(40),
  after_head_sha: "abcdef0123456789abcdef0123456789abcdef01",
  captured_at: "2026-05-04T10:30:11Z",
  ended_at: "2026-05-04T11:00:00Z",
  entries: [entry("docs/guide.md", GROUP_OUT), entry("src/a.ts", GROUP_IN)],
};

const AUTHORITY: AuthoritySnapshot = AuthoritySnapshotSchema.parse({
  scope: {
    contract: NARROW,
    acceptance: { kind: "config_declared", authorized_at: "2026-05-04T10:30:00Z" },
  },
  scope_digest: scopeContractDigest(NARROW),
});

const BASELINE_POLICY = {
  protected_path_groups: [],
  rules: [
    {
      predicate: { match_all: true as const },
      decision: "ALLOW" as const,
      provenance: {
        rule_id: "project.baseline",
        origin: "local_project" as const,
        layer: "project" as const,
        priority: 100,
      },
    },
  ],
};

const POLICY_ONLY: AuthoritySnapshot = AuthoritySnapshotSchema.parse({
  policy: BASELINE_POLICY,
  policy_digest: projectPolicyDigest(BASELINE_POLICY),
});

function waiver(groups: readonly string[], sequence = 3, contribution = CONTRIBUTION_SHA) {
  const binding: AllowOnceBinding = {
    report_id: SESSION_ID,
    source_report_sha256: REPORT_SHA,
    source_contribution_sha256: contribution,
    change_group_ids: [...groups].sort(),
  };
  return { sequence, binding };
}

function evaluate(input: {
  readonly authority?: AuthoritySnapshot;
  readonly governingScope?: { contract: SessionScopeContract; digest: string };
  readonly waivers?: readonly { sequence: number; binding: AllowOnceBinding }[];
}) {
  return evaluateScope({
    contribution: CONTRIBUTION,
    contributionSha256: CONTRIBUTION_SHA,
    authority: input.authority ?? AUTHORITY,
    findings: { kind: "raw", findings: [] },
    ...(input.governingScope !== undefined ? { governingScope: input.governingScope } : {}),
    ...(input.waivers !== undefined ? { waivers: input.waivers } : {}),
  });
}

function groupOf(result: ReturnType<typeof evaluate>, id: string) {
  if (result.outcome !== "evaluated") throw new Error(`expected an evaluation`);
  const group = result.result.groups.find((g) => g.change_group_id === id);
  expect(group).toBeDefined();
  if (group === undefined) throw new Error("missing group");
  return group;
}

describe("the governing scope is what the evaluation judges against", () => {
  it("judges against the DECLARED contract when none is supplied", () => {
    const result = evaluate({});
    expect(groupOf(result, GROUP_OUT).classification).toBe("outside_scope");
    expect(groupOf(result, GROUP_OUT).scope_violation_candidate).toBe(true);
    if (result.outcome === "evaluated") {
      expect(result.result.governing_scope_digest).toBe(effectiveScopeDigest(NARROW));
    }
  });

  it("judges against the FOLDED contract when one is", () => {
    // The observable effect of an applied expansion. Without this the whole
    // chain is a record nothing reads.
    const result = evaluate({
      governingScope: { contract: WIDE, digest: effectiveScopeDigest(WIDE) },
    });
    expect(groupOf(result, GROUP_OUT).classification).toBe("within_scope");
    expect(groupOf(result, GROUP_OUT).scope_violation_candidate).toBe(false);
    if (result.outcome === "evaluated") {
      expect(result.result.governing_scope_digest).toBe(effectiveScopeDigest(WIDE));
    }
  });

  it("leaves the session-start binding ALONE", () => {
    // The authority binding is what proves two readers saw the same authority.
    // An expansion must not move it, or a report could not be tied back to the
    // session it describes.
    const declared = evaluate({});
    const folded = evaluate({
      governingScope: { contract: WIDE, digest: effectiveScopeDigest(WIDE) },
    });
    if (declared.outcome !== "evaluated" || folded.outcome !== "evaluated") {
      throw new Error("expected evaluations");
    }
    expect(folded.result.initial_authority_digest).toBe(declared.result.initial_authority_digest);
  });

  it("refuses a governing scope on an authority that declares none", () => {
    const result = evaluate({
      authority: POLICY_ONLY,
      governingScope: { contract: WIDE, digest: effectiveScopeDigest(WIDE) },
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed") {
      expect(result.failure.code).toBe("governing_scope_mismatch");
      if (result.failure.code === "governing_scope_mismatch") {
        expect(result.failure.reason).toBe("no_declared_scope");
      }
    }
  });

  it("refuses a digest that does not describe the contract beside it", () => {
    const result = evaluate({
      governingScope: { contract: WIDE, digest: "f".repeat(64) },
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed" && result.failure.code === "governing_scope_mismatch") {
      expect(result.failure.reason).toBe("digest_mismatch");
    }
  });

  it("reports no governing digest when no scope is declared at all", () => {
    const result = evaluate({ authority: POLICY_ONLY });
    if (result.outcome !== "evaluated") throw new Error("expected an evaluation");
    expect(result.result.governing_scope_digest).toBeUndefined();
    expect(result.result.evaluated.scope).toBe(false);
  });
});

describe("a waiver clears recovery candidacy and nothing else", () => {
  it("clears exactly the named group", () => {
    const result = evaluate({ waivers: [waiver([GROUP_OUT])] });
    const waived = groupOf(result, GROUP_OUT);
    expect(waived.scope_violation_candidate).toBe(false);
    expect(waived.waived_by_sequence).toBe(3);
    // The classification and the codes are RETAINED: the authority did fault
    // it, and a waiver is a human act about recovery rather than a reading of
    // the contract.
    expect(waived.classification).toBe("outside_scope");
    expect(waived.reason_codes).toContain("scope.path_outside_declared_scope");
    // And the in-scope group is untouched.
    expect(groupOf(result, GROUP_IN).waived_by_sequence).toBeUndefined();
  });

  it("records the applied sequences on the result", () => {
    const result = evaluate({ waivers: [waiver([GROUP_OUT])] });
    if (result.outcome !== "evaluated") throw new Error("expected an evaluation");
    expect(result.result.applied_waiver_sequences).toEqual([3]);
  });

  it("does NOT mark a group the authority never faulted", () => {
    // Waiving an unfaulted group waives nothing, so there is no explanation to
    // record and no candidacy to clear.
    const result = evaluate({ waivers: [waiver([GROUP_IN])] });
    const unfaulted = groupOf(result, GROUP_IN);
    expect(unfaulted.scope_violation_candidate).toBe(false);
    expect(unfaulted.waived_by_sequence).toBeUndefined();
  });

  it("takes the LOWEST sequence when two waivers name one group", () => {
    const result = evaluate({
      waivers: [waiver([GROUP_OUT], 7), waiver([GROUP_OUT], 4)],
    });
    expect(groupOf(result, GROUP_OUT).waived_by_sequence).toBe(4);
  });

  it("refuses a waiver granted against a different contribution", () => {
    const result = evaluate({
      waivers: [waiver([GROUP_OUT], 3, OTHER_CONTRIBUTION_SHA)],
    });
    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed" && result.failure.code === "unbound_waiver") {
      expect(result.failure.reason).toBe("contribution_mismatch");
      expect(result.failure.sequence).toBe(3);
    }
  });

  it("refuses a waiver naming a group the contribution does not contain", () => {
    const result = evaluate({ waivers: [waiver([`cg_${"9".repeat(64)}`])] });
    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed" && result.failure.code === "unbound_waiver") {
      expect(result.failure.reason).toBe("unknown_change_group");
    }
  });
});

describe("classifyChangeGroups answers the same question the evaluation does", () => {
  it("agrees with the evaluation under the same contract", () => {
    const direct = classifyChangeGroups(NARROW, CONTRIBUTION);
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    const result = evaluate({});
    for (const [groupId, candidate] of direct.candidacy) {
      expect(groupOf(result, groupId).scope_violation_candidate).toBe(candidate);
    }
  });

  it("answers for a contract that is nobody's authority", () => {
    // The `ALLOW_ONCE` writer's question: would this group still violate the
    // PROPOSED contract? There is no snapshot for a proposal, which is why this
    // takes a contract.
    const underProposal = classifyChangeGroups(WIDE, CONTRIBUTION);
    expect(underProposal.ok).toBe(true);
    if (!underProposal.ok) return;
    expect(underProposal.candidacy.get(GROUP_OUT)).toBe(false);
    expect(underProposal.candidacy.get(GROUP_IN)).toBe(false);
  });

  it("is unaffected by waivers, because it answers what the AUTHORITY says", () => {
    const direct = classifyChangeGroups(NARROW, CONTRIBUTION);
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.candidacy.get(GROUP_OUT)).toBe(true);
  });

  it("returns the evaluator's typed failure for an uncompilable pattern", () => {
    const broken = { paths: { allowed: ["src/["], denied: [], protected: [] } };
    const out = classifyChangeGroups(broken as SessionScopeContract, CONTRIBUTION);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.failure.code).toBe("invalid_scope_pattern");
  });
});
