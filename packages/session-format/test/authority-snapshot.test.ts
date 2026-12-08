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
      acceptance: { kind: "config_declared", authorized_at: AT },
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
        acceptance: { kind: "config_declared", authorized_at: AT },
      },
    });
    expect(AuthoritySnapshotSchema.safeParse(tampered).success).toBe(false);
  });
});

describe("no acceptance can cite a policy rule (M 0.9.0 step 7)", () => {
  // This describe replaces one that asserted a policy-accepted proposal needed
  // a PERMITTING rule. That check was necessary and NOT sufficient: it proved
  // the cited rule existed in the bound policy and that its decision permitted,
  // never that the rule had been evaluated against the proposal. No predicate
  // in the project-policy vocabulary describes a proposed CONTRACT, so no rule
  // ever could have been. Six of the eight documented example policies end in
  // `match_all: true -> ALLOW`, so each would have authorized any
  // agent-authored scope.
  //
  // Leaving the arm unproduced was not enough, because `core.startSession` is
  // public and takes an `authoritySnapshot`. So the arm is gone and these
  // assertions are about unrepresentability, not unreachability.

  it("refuses a snapshot whose acceptance cites a rule, permitting or not", () => {
    for (const decision of ["ALLOW", "WARN", "DENY", "REQUIRE_APPROVAL"] as const) {
      const policy = policyWith(decision);
      expect(
        AuthoritySnapshotSchema.safeParse({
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
          policy,
          policy_digest: projectPolicyDigest(policy),
        }).success,
        decision,
      ).toBe(false);
    }
  });

  it("refuses the user-accepted-proposal arm too, for lack of any pre-start channel", () => {
    // Step 10's expansion approvals are NOT that channel: they are
    // post-creation events bound to `initial_authority_digest`, so they
    // presuppose a snapshot that already exists and cannot change it.
    expect(
      AuthoritySnapshotSchema.safeParse({
        scope: {
          contract: CONTRACT,
          acceptance: {
            kind: "user_accepted_proposal",
            authorized_at: AT,
            proposal_digest: HEX_A,
          },
        },
        scope_digest: CONTRACT_DIGEST,
      }).success,
    ).toBe(false);
  });

  it("accepts the one remaining route, with and without a bound policy", () => {
    expect(AuthoritySnapshotSchema.safeParse(snapshot()).success).toBe(true);
    expect(
      AuthoritySnapshotSchema.safeParse({
        scope: { contract: CONTRACT, acceptance: { kind: "config_declared", authorized_at: AT } },
        scope_digest: CONTRACT_DIGEST,
      }).success,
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

  it("covers the acceptance, which now means authorized_at", () => {
    // The old version of this test contrasted a user-declared acceptance with a
    // policy-accepted one. With one arm left, what still varies per session is
    // `authorized_at`, and the next test is the one that proves it is covered.
    // `acceptance.kind` stays in the digest even though it is constant today,
    // so a digest computed now survives a future second arm instead of every
    // existing one moving when the part is re-added.
    const declared = AuthoritySnapshotSchema.parse(snapshot());
    expect(initialAuthorityDigest(SESSION, declared)).toBe(
      initialAuthorityDigest(SESSION, declared),
    );
  });

  it("changes when the authorization time changes", () => {
    const later = AuthoritySnapshotSchema.parse(
      snapshot({
        scope: {
          contract: CONTRACT,
          acceptance: { kind: "config_declared", authorized_at: "2026-12-01T00:00:00Z" },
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
