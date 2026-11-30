// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 0B: the session-start authority.

import { describe, expect, it } from "vitest";

import {
  AUTHORITY_SNAPSHOT_KEYS,
  AuthoritySnapshotSchema,
  initialAuthorityDigest,
  ProjectPolicyRuleSchema,
  projectPolicyDigest,
  ResolvedProjectPolicySchema,
  SessionScopeContractSchema,
  scopeContractDigest,
} from "../src/index.js";

const AT = "2026-11-30T12:00:00Z";
const HEX_A = "a".repeat(64);
const SESSION = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";

const CONTRACT = SessionScopeContractSchema.parse({
  paths: { allowed: ["src/**"], denied: [], protected: [".github/workflows/**"] },
});
const CONTRACT_DIGEST = scopeContractDigest(CONTRACT);

const PROVENANCE = {
  rule_id: "scope.accept",
  origin: "local_project",
  layer: "project",
  priority: 0,
} as const;

function policyWith(decision: string, provenance: Record<string, unknown> = PROVENANCE) {
  return ResolvedProjectPolicySchema.parse({
    protected_path_groups: [],
    rules: [
      ProjectPolicyRuleSchema.parse({
        predicate: { match_all: true },
        decision,
        provenance,
      }),
    ],
  });
}

const POLICY_ALLOW = policyWith("ALLOW");
const POLICY_ALLOW_DIGEST = projectPolicyDigest(POLICY_ALLOW);

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: {
      contract: CONTRACT,
      acceptance: { kind: "user_declared", authorized_at: AT },
    },
    scope_digest: CONTRACT_DIGEST,
    ...overrides,
  };
}

describe("presence couplings", () => {
  it("accepts scope alone: the policy-free path", () => {
    expect(AuthoritySnapshotSchema.safeParse(snapshot()).success).toBe(true);
  });

  it("accepts policy alone: mode 2, policy present with no scope", () => {
    expect(
      AuthoritySnapshotSchema.safeParse({
        policy: POLICY_ALLOW,
        policy_digest: POLICY_ALLOW_DIGEST,
      }).success,
    ).toBe(true);
  });

  it("refuses a snapshot with NEITHER", () => {
    // A session with no authority writes no snapshot. Same discipline as the
    // empty contract: one state, one spelling.
    expect(AuthoritySnapshotSchema.safeParse({}).success).toBe(false);
  });

  it("refuses a scope without its digest, and a digest without its scope", () => {
    expect(AuthoritySnapshotSchema.safeParse(snapshot({ scope_digest: undefined })).success).toBe(
      false,
    );
    expect(AuthoritySnapshotSchema.safeParse({ scope_digest: CONTRACT_DIGEST }).success).toBe(
      false,
    );
  });

  it("refuses a policy without its digest, and a digest without its policy", () => {
    expect(AuthoritySnapshotSchema.safeParse(snapshot({ policy: POLICY_ALLOW })).success).toBe(
      false,
    );
    expect(
      AuthoritySnapshotSchema.safeParse(snapshot({ policy_digest: POLICY_ALLOW_DIGEST })).success,
    ).toBe(false);
  });

  it("refuses an unknown key", () => {
    expect(AuthoritySnapshotSchema.safeParse(snapshot({ effective_scope: CONTRACT })).success).toBe(
      false,
    );
  });

  it("exposes the keys the digest coverage test compares against", () => {
    expect(AUTHORITY_SNAPSHOT_KEYS).toEqual(["policy", "policy_digest", "scope", "scope_digest"]);
  });
});

describe("the digests are stored AND reverified on parse", () => {
  it("refuses a scope digest that does not match its contract", () => {
    // The failure mode a stored derived value otherwise introduces: a digest
    // that silently disagrees with the thing it describes. The precedent is
    // `contribution.ts`, which re-derives every change group on parse.
    expect(AuthoritySnapshotSchema.safeParse(snapshot({ scope_digest: HEX_A })).success).toBe(
      false,
    );
  });

  it("refuses a policy digest that does not match its policy", () => {
    expect(
      AuthoritySnapshotSchema.safeParse({ policy: POLICY_ALLOW, policy_digest: HEX_A }).success,
    ).toBe(false);
  });

  it("notices a contract edited after the digest was taken", () => {
    const tampered = snapshot({
      scope: {
        contract: SessionScopeContractSchema.parse({
          paths: { allowed: ["**"], denied: [], protected: [] },
        }),
        acceptance: { kind: "user_declared", authorized_at: AT },
      },
    });
    expect(AuthoritySnapshotSchema.safeParse(tampered).success).toBe(false);
  });
});

describe("a policy-accepted proposal requires a PERMITTING rule", () => {
  function policyAccepted(
    policy: ReturnType<typeof policyWith> | undefined,
    acceptingRule: Record<string, unknown> = PROVENANCE,
  ): Record<string, unknown> {
    // Built as one expression rather than mutated into shape. A
    // `Record<string, unknown>` assigned through `base.policy = ...` trips
    // TS4111 (index-signature access must use brackets) while Biome's
    // useLiteralKeys wants the dot form, and the two cannot both be satisfied.
    // Constructing the object sidesteps the conflict instead of suppressing it.
    const scopeOnly = {
      scope: {
        contract: CONTRACT,
        acceptance: {
          kind: "policy_accepted_proposal",
          authorized_at: AT,
          proposal_digest: HEX_A,
          accepting_rule: acceptingRule,
        },
      },
      scope_digest: CONTRACT_DIGEST,
    };
    return policy === undefined
      ? scopeOnly
      : { ...scopeOnly, policy, policy_digest: projectPolicyDigest(policy) };
  }

  it("accepts an ALLOW rule present in the bound policy", () => {
    expect(AuthoritySnapshotSchema.safeParse(policyAccepted(POLICY_ALLOW)).success).toBe(true);
  });

  it("accepts a WARN rule", () => {
    expect(AuthoritySnapshotSchema.safeParse(policyAccepted(policyWith("WARN"))).success).toBe(
      true,
    );
  });

  it("refuses when there is NO bound policy at all", () => {
    // An acceptance citing a rule the session was never judged against.
    expect(AuthoritySnapshotSchema.safeParse(policyAccepted(undefined)).success).toBe(false);
  });

  it("refuses a DENY rule: DENY authorizes nothing", () => {
    expect(AuthoritySnapshotSchema.safeParse(policyAccepted(policyWith("DENY"))).success).toBe(
      false,
    );
  });

  it("refuses a REQUIRE_APPROVAL rule: that route is user_accepted_proposal", () => {
    // A human made the call, so the acceptance must say a human did.
    expect(
      AuthoritySnapshotSchema.safeParse(policyAccepted(policyWith("REQUIRE_APPROVAL"))).success,
    ).toBe(false);
  });

  it("refuses a rule that is not in the bound policy", () => {
    expect(
      AuthoritySnapshotSchema.safeParse(
        policyAccepted(POLICY_ALLOW, { ...PROVENANCE, rule_id: "other.rule" }),
      ).success,
    ).toBe(false);
  });

  it("compares provenance FIELD BY FIELD, so a priority difference is caught", () => {
    // A `JSON.stringify` comparison would have made this a claim about key
    // order. This milestone already corrected one comparator built that way.
    expect(
      AuthoritySnapshotSchema.safeParse(
        policyAccepted(POLICY_ALLOW, { ...PROVENANCE, priority: 1 }),
      ).success,
    ).toBe(false);
  });

  it("leaves the two user routes unaffected by policy presence", () => {
    expect(AuthoritySnapshotSchema.safeParse(snapshot()).success).toBe(true);
    expect(
      AuthoritySnapshotSchema.safeParse(
        snapshot({
          scope: {
            contract: CONTRACT,
            acceptance: {
              kind: "user_accepted_proposal",
              authorized_at: AT,
              proposal_digest: HEX_A,
            },
          },
        }),
      ).success,
    ).toBe(true);
  });
});

describe("the initial authority digest", () => {
  const SNAPSHOT = AuthoritySnapshotSchema.parse(snapshot());

  it("is NOT a field of the snapshot", () => {
    // Derived, never stored. A digest stored inside the object it covers is
    // self-referential: either it is excluded from its own coverage, in which
    // case the record can be edited around it, or it cannot be computed at all.
    expect(AUTHORITY_SNAPSHOT_KEYS).not.toContain("initial_authority_digest");
    expect(SNAPSHOT).not.toHaveProperty("initial_authority_digest");
  });

  it("is stable for the same session and snapshot", () => {
    expect(initialAuthorityDigest(SESSION, SNAPSHOT)).toBe(
      initialAuthorityDigest(SESSION, SNAPSHOT),
    );
  });

  it("covers the acceptance, not only the contract", () => {
    // A contract accepted by project policy and the same contract declared by
    // the user are different authority, so they must not share a digest.
    const declared = AuthoritySnapshotSchema.parse(snapshot());
    const viaPolicy = AuthoritySnapshotSchema.parse({
      scope: {
        contract: CONTRACT,
        acceptance: {
          kind: "policy_accepted_proposal",
          authorized_at: AT,
          proposal_digest: HEX_A,
          accepting_rule: PROVENANCE,
        },
      },
      scope_digest: CONTRACT_DIGEST,
      policy: POLICY_ALLOW,
      policy_digest: POLICY_ALLOW_DIGEST,
    });
    expect(initialAuthorityDigest(SESSION, declared)).not.toBe(
      initialAuthorityDigest(SESSION, viaPolicy),
    );
  });

  it("changes when the authorization time changes", () => {
    const later = AuthoritySnapshotSchema.parse(
      snapshot({
        scope: {
          contract: CONTRACT,
          acceptance: { kind: "user_declared", authorized_at: "2026-12-01T00:00:00Z" },
        },
      }),
    );
    expect(initialAuthorityDigest(SESSION, later)).not.toBe(
      initialAuthorityDigest(SESSION, SNAPSHOT),
    );
  });

  it("changes when the policy changes", () => {
    const withPolicy = AuthoritySnapshotSchema.parse(
      snapshot({ policy: POLICY_ALLOW, policy_digest: POLICY_ALLOW_DIGEST }),
    );
    expect(initialAuthorityDigest(SESSION, withPolicy)).not.toBe(
      initialAuthorityDigest(SESSION, SNAPSHOT),
    );
  });
});
