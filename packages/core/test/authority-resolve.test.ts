// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 7: session-start authority resolution.
//
// Two obligations are discharged here that the schemas cannot discharge alone:
// canonical resolution, so the scope digest is reproducible from author-ordered
// configuration; and the four-row absence matrix, so "no authority" has exactly
// one spelling.

import {
  AuthoritySnapshotSchema,
  initialAuthorityDigest,
  projectPolicyDigest,
  ScopeAcceptanceSchema,
  scopeContractDigest,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { resolveAuthoritySnapshot } from "../src/authority-resolve.js";
import { type Config, ConfigSchema } from "../src/config.js";

const AT = "2026-12-01T09:00:00Z";
const SESSION = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";

function config(raw: Record<string, unknown>): Config {
  return ConfigSchema.parse({ version: 1, ...raw });
}

const SCOPE = {
  paths: { allowed: ["src/**"], protected: [".env"] },
  limits: { max_files: 40 },
};
const POLICY = {
  rules: [{ id: "baseline", when: { match_all: true }, decision: "ALLOW" }],
};

describe("the four-row absence matrix", () => {
  it("writes NO snapshot when neither is declared", () => {
    // The only spelling of "no authority". Not an empty object: a snapshot
    // carrying neither is unrepresentable, so there is one state and one
    // spelling for it.
    expect(resolveAuthoritySnapshot(config({}), AT)).toBeUndefined();
  });

  it("writes scope only", () => {
    const snapshot = resolveAuthoritySnapshot(config({ session_scope: SCOPE }), AT);
    expect(snapshot).toBeDefined();
    expect(Object.keys(snapshot ?? {}).sort()).toEqual(["scope", "scope_digest"]);
    expect(snapshot?.scope?.acceptance).toEqual({ kind: "config_declared", authorized_at: AT });
  });

  it("writes policy only", () => {
    // Architecture mode 2. The snapshot is written although nothing evaluates
    // it yet, because authority binds at start and a policy resolved at start
    // and never reread IS the configuration-drift guarantee.
    const snapshot = resolveAuthoritySnapshot(config({ project_policy: POLICY }), AT);
    expect(Object.keys(snapshot ?? {}).sort()).toEqual(["policy", "policy_digest"]);
    expect(snapshot?.scope).toBeUndefined();
  });

  it("writes all four fields when both are declared", () => {
    const snapshot = resolveAuthoritySnapshot(
      config({ session_scope: SCOPE, project_policy: POLICY }),
      AT,
    );
    expect(Object.keys(snapshot ?? {}).sort()).toEqual([
      "policy",
      "policy_digest",
      "scope",
      "scope_digest",
    ]);
  });

  it("distinguishes an EMPTY positive envelope from an absent scope", () => {
    // Not the same state, and the difference is load-bearing: an empty
    // `allowed` declares that no positive envelope was given, so a
    // non-matching path is `unclassified` rather than `outside_scope`.
    const declaredEmpty = resolveAuthoritySnapshot(
      config({ session_scope: { paths: { protected: [".env"] } } }),
      AT,
    );
    expect(declaredEmpty?.scope?.contract.paths.allowed).toEqual([]);
    expect(declaredEmpty?.scope).toBeDefined();
    expect(resolveAuthoritySnapshot(config({}), AT)?.scope).toBeUndefined();
  });
});

describe("canonical resolution", () => {
  it("is byte-identical across author order, with an equal scope digest", () => {
    // The obligation that makes the scope digest reproducible. Two configs
    // carrying the same values in different order must resolve to the same
    // bytes, or the digest would depend on how the file was typed.
    const forward = resolveAuthoritySnapshot(
      config({
        session_scope: {
          paths: { allowed: ["src/**", "db/**"], protected: [".env", ".github/**"] },
          limits: { max_files: 40, deletion_denied: ["z/**", "a/**"] },
        },
      }),
      AT,
    );
    const shuffled = resolveAuthoritySnapshot(
      config({
        session_scope: {
          limits: { deletion_denied: ["a/**", "z/**"], max_files: 40 },
          paths: { protected: [".github/**", ".env"], allowed: ["db/**", "src/**"] },
        },
      }),
      AT,
    );
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(forward));
    expect(shuffled?.scope_digest).toBe(forward?.scope_digest);
    expect(initialAuthorityDigest(SESSION, shuffled ?? never())).toBe(
      initialAuthorityDigest(SESSION, forward ?? never()),
    );
  });

  it("REFUSES a duplicate rather than deduplicating it", () => {
    // A duplicate is a typo and only the author knows which they meant.
    // Refused at config validation, so it never reaches the resolver.
    for (const scope of [
      { paths: { allowed: ["src/**", "src/**"] } },
      { paths: { protected: [".env", ".env"] } },
      { limits: { deletion_denied: ["a/**", "a/**"] } },
    ]) {
      const parsed = ConfigSchema.safeParse({ version: 1, session_scope: scope });
      expect(parsed.success, JSON.stringify(scope)).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toContain("repeat");
    }
  });

  it("does not trim a pattern", () => {
    const snapshot = resolveAuthoritySnapshot(
      config({ session_scope: { paths: { allowed: [" spaced/**"] } } }),
      AT,
    );
    expect(snapshot?.scope?.contract.paths.allowed).toEqual([" spaced/**"]);
  });
});

describe("the digests the snapshot carries", () => {
  it("match what the authoritative derivations produce", () => {
    const snapshot = resolveAuthoritySnapshot(
      config({ session_scope: SCOPE, project_policy: POLICY }),
      AT,
    );
    if (snapshot?.scope === undefined || snapshot.policy === undefined) {
      throw new Error("expected both halves");
    }
    expect(snapshot.scope_digest).toBe(scopeContractDigest(snapshot.scope.contract));
    expect(snapshot.policy_digest).toBe(projectPolicyDigest(snapshot.policy));
  });

  it("is total: every output satisfies the authoritative schema", () => {
    for (const raw of [
      { session_scope: SCOPE },
      { project_policy: POLICY },
      { session_scope: SCOPE, project_policy: POLICY },
      { session_scope: { limits: { max_deletions: 0 } } },
    ]) {
      const snapshot = resolveAuthoritySnapshot(config(raw), AT);
      expect(AuthoritySnapshotSchema.safeParse(snapshot).success, JSON.stringify(raw)).toBe(true);
    }
  });
});

describe("authorized_at comes from the operation clock, never from config", () => {
  it("is the value the caller passes", () => {
    const other = "2026-12-02T18:30:00Z";
    expect(
      resolveAuthoritySnapshot(config({ session_scope: SCOPE }), other)?.scope?.acceptance
        .authorized_at,
    ).toBe(other);
  });

  it("has no configuration spelling at all", () => {
    // A config-supplied timestamp could backdate the binding, so there is no
    // key for it. The strict schema is what refuses an attempt.
    expect(
      ConfigSchema.safeParse({
        version: 1,
        session_scope: { ...SCOPE, authorized_at: "2020-01-01T00:00:00Z" },
      }).success,
    ).toBe(false);
    expect(
      ConfigSchema.safeParse({
        version: 1,
        session_scope: { ...SCOPE, acceptance: { kind: "config_declared", authorized_at: AT } },
      }).success,
    ).toBe(false);
  });

  it("changes the initial authority digest, because it is covered", () => {
    const a = resolveAuthoritySnapshot(config({ session_scope: SCOPE }), AT);
    const b = resolveAuthoritySnapshot(config({ session_scope: SCOPE }), "2026-12-02T18:30:00Z");
    expect(initialAuthorityDigest(SESSION, a ?? never())).not.toBe(
      initialAuthorityDigest(SESSION, b ?? never()),
    );
  });
});

describe("the only acceptance that exists", () => {
  it("is config_declared, and the resolver emits nothing else", () => {
    const snapshot = resolveAuthoritySnapshot(config({ session_scope: SCOPE }), AT);
    expect(snapshot?.scope?.acceptance.kind).toBe("config_declared");
    expect(Object.keys(snapshot?.scope?.acceptance ?? {}).sort()).toEqual([
      "authorized_at",
      "kind",
    ]);
  });

  it("cannot be widened through configuration", () => {
    // The step 7 narrowing, seen from the config surface: there is no written
    // form for a proposal or for a policy acceptance, and the schema refuses an
    // attempt rather than relying on the resolver not to produce one.
    expect(
      ScopeAcceptanceSchema.safeParse({ kind: "config_declared", authorized_at: AT }).success,
    ).toBe(true);
    expect(
      ScopeAcceptanceSchema.safeParse({
        kind: "policy_accepted_proposal",
        authorized_at: AT,
        proposal_digest: "a".repeat(64),
        accepting_rule: {
          rule_id: "project.baseline",
          origin: "local_project",
          layer: "project",
          priority: 900,
        },
      }).success,
    ).toBe(false);
  });
});

/** Narrows an optional in an assertion without widening the production type. */
function never(): never {
  throw new Error("expected a resolved authority snapshot");
}

describe("the dependency axis is REFUSED at the config boundary (M 0.9.0)", () => {
  // The user-facing half of the removal. `ConfigSchema` is strict, so a config
  // still carrying the old fields fails to LOAD rather than loading with them
  // quietly dropped, which is what "refused, not ignored" means in practice.
  it("refuses session_scope.dependencies", () => {
    const parsed = ConfigSchema.safeParse({
      version: 1,
      session_scope: { paths: { allowed: ["src/**"] }, dependencies: { additions: "denied" } },
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("dependencies");
  });

  it("refuses a rule predicate carrying adds_dependency", () => {
    const parsed = ConfigSchema.safeParse({
      version: 1,
      project_policy: {
        rules: [{ id: "r", when: { adds_dependency: true }, decision: "WARN" }],
      },
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("adds_dependency");
  });

  it("refuses a scope whose ONLY declaration was the dependency block", () => {
    // Previously a valid contract. Now it fails twice over: the unknown key,
    // and the declares-nothing refusal with its reworded message.
    expect(
      ConfigSchema.safeParse({
        version: 1,
        session_scope: { dependencies: { additions: "denied" } },
      }).success,
    ).toBe(false);
  });

  it("still accepts a scope declaring only limits, so the reword is not a removal", () => {
    expect(
      ConfigSchema.safeParse({
        version: 1,
        session_scope: { limits: { max_files: 10 } },
      }).success,
    ).toBe(true);
  });
});
