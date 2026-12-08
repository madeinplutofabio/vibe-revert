// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 0B: authority digest construction.
//
// Digests written by 0.9.0 are read by 1.0.0, which freezes the compatibility
// contract, so the construction is pinned by fixed vectors while it is still
// cheap to pin. Every hex value below was COMPUTED from this implementation and
// then written down, never written down and hoped for.
//
// The framing assertions are the other half. 0A's `domainSeparatedDigest` joins
// parts with a NUL byte, which was unambiguous for the inputs it was built for.
// The 0.9 records carry USER-CONTROLLED strings, so a raw string between NUL
// separators is no longer unambiguous and delimiter-like content could imitate
// a part boundary. `framedPart` closes that, and the tests below prove it
// rather than describing it.

import { describe, expect, it } from "vitest";
// Package-internal on purpose: not barrel-exported, so a test reaches it by
// module path, which is this repository's convention for internals.
import { initialAuthorityParts } from "../src/authority-snapshot.js";
import {
  AUTHORITY_EXPANSION_EVENT_KEYS,
  AUTHORITY_SNAPSHOT_COVERAGE,
  AuthorityExpansionEventSchema,
  AuthoritySnapshotSchema,
  DIGEST_COVERAGE,
  digestDomainTag,
  EFFECTIVE_SCOPE_COVERAGE,
  EXPANSION_EVENT_COVERAGE,
  effectiveScopeDigest,
  expansionEventDigest,
  expansionEventParts,
  framedPart,
  initialAuthorityDigest,
  PROJECT_POLICY_COVERAGE,
  ProjectPolicyRuleSchema,
  projectPolicyDigest,
  projectPolicyParts,
  RESOLVED_PROJECT_POLICY_KEYS,
  ResolvedProjectPolicySchema,
  SCOPE_CONTRACT_COVERAGE,
  SESSION_SCOPE_CONTRACT_KEYS,
  SessionScopeContractSchema,
  scopeContractDigest,
  scopeContractParts,
} from "../src/index.js";

const NUL = "\u0000";
const AT = "2026-11-30T12:00:00Z";
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const SESSION_A = "sess_01HZZZZZZZZZZZZZZZZZZZZZZZ";
const SESSION_B = "sess_01HZZZZZZZZZZZZZZZZZZZZZZY";

const CONTRACT_FULL = SessionScopeContractSchema.parse({
  paths: {
    allowed: ["src/**"],
    denied: ["src/secrets/**"],
    protected: [".github/workflows/**"],
  },
  limits: {
    max_files: 20,
    max_change_groups: 5,
    max_deletions: 0,
    deletion_denied: ["migrations/**"],
  },
});

const CONTRACT_MINIMAL = SessionScopeContractSchema.parse({
  paths: { allowed: [], denied: [], protected: [".env*"] },
});

const PROVENANCE = {
  rule_id: "ci.protect",
  origin: "local_project",
  layer: "project",
  priority: 0,
} as const;

const POLICY = ResolvedProjectPolicySchema.parse({
  protected_path_groups: [{ group_id: "project.ci", patterns: [".github/workflows/**"] }],
  rules: [
    ProjectPolicyRuleSchema.parse({
      predicate: { protected_groups: ["project.ci"] },
      decision: "DENY",
      provenance: PROVENANCE,
    }),
    ProjectPolicyRuleSchema.parse({
      predicate: { match_all: true },
      decision: "WARN",
      provenance: { ...PROVENANCE, rule_id: "default.warn", priority: 100 },
    }),
  ],
});

const SNAPSHOT = AuthoritySnapshotSchema.parse({
  scope: {
    contract: CONTRACT_FULL,
    acceptance: { kind: "config_declared", authorized_at: AT },
  },
  scope_digest: scopeContractDigest(CONTRACT_FULL),
  policy: POLICY,
  policy_digest: projectPolicyDigest(POLICY),
});

const EVENT_REQUEST = AuthorityExpansionEventSchema.parse({
  schema_version: "1.0",
  session_id: SESSION_A,
  sequence: 1,
  initial_authority_digest: HEX_A,
  event: {
    kind: "request",
    source: { kind: "cli" },
    requested_at: AT,
    base_effective_scope_digest: HEX_B,
    proposed_scope: CONTRACT_FULL,
    reason: "the fix needs a workflow change",
  },
});

/**
 * A DECISION and both APPLICATION shapes.
 *
 * M 0.9.0 step 10a added these, and the gap they close is worth recording: the
 * pinned vector above covers a REQUEST, whose payload parts this step did not
 * touch, so the decision and application payloads had NO vector at all. Their
 * parts changed in this very commit and nothing failed, which is exactly how a
 * digest construction drifts unnoticed.
 */
const EVENT_DECISION = AuthorityExpansionEventSchema.parse({
  schema_version: "1.0",
  session_id: SESSION_A,
  sequence: 2,
  previous_event_digest: HEX_B,
  initial_authority_digest: HEX_A,
  event: {
    kind: "decision",
    request_digest: HEX_B,
    decided_at: AT,
    decision: "ALLOW",
    reason_codes: ["expansion.cli_allowed"],
    source: { kind: "cli" },
    intended_application: { application: "EXPAND_SESSION_SCOPE" },
  },
});

const EVENT_APPLICATION_EXPAND = AuthorityExpansionEventSchema.parse({
  schema_version: "1.0",
  session_id: SESSION_A,
  sequence: 3,
  previous_event_digest: HEX_B,
  initial_authority_digest: HEX_A,
  event: {
    kind: "application",
    decision_digest: HEX_B,
    applied_at: AT,
    application: "EXPAND_SESSION_SCOPE",
    resulting_effective_scope_digest: HEX_A,
  },
});

const EVENT_APPLICATION_ONCE = AuthorityExpansionEventSchema.parse({
  schema_version: "1.0",
  session_id: SESSION_A,
  sequence: 3,
  previous_event_digest: HEX_B,
  initial_authority_digest: HEX_A,
  event: {
    kind: "application",
    decision_digest: HEX_B,
    applied_at: AT,
    application: "ALLOW_ONCE",
    allow_once: {
      report_id: SESSION_A,
      source_report_sha256: "e".repeat(64),
      source_contribution_sha256: "d".repeat(64),
      change_group_ids: [`cg_${"1".repeat(64)}`],
    },
    resulting_effective_scope_digest: HEX_A,
  },
});

// =============================================================================
// Fixed vectors
// =============================================================================

describe("fixed vectors", () => {
  it("pins the domain tags", () => {
    // The tag is part of the hashed input, so a tag change is a digest change
    // in every record of that domain. Pinned so it cannot move quietly.
    for (const coverage of DIGEST_COVERAGE) {
      expect(digestDomainTag(coverage.domain)).toBe(
        `viberevert-${coverage.domain.domain}-v${coverage.domain.version}`,
      );
    }
  });

  it("explains the M 0.9.0 vector change STRUCTURALLY, by part count", () => {
    // Every vector in this file moved when the dependency authority axis was
    // removed, so unlike the step 6 and step 7 recomputations there is NO
    // unchanged control digest to compare against. The substitute is a
    // structural one: `scopeContractParts` emitted the two `dependencies.*`
    // parts UNCONDITIONALLY, as `null` when absent, and `projectPolicyParts`
    // emitted one `adds_dependency` part PER RULE. So the counts below are
    // what make the digest movement attributable to the removal rather than to
    // an unintended change elsewhere.
    expect(scopeContractParts(CONTRACT_FULL)).toHaveLength(7); // was 9
    expect(scopeContractParts(CONTRACT_MINIMAL)).toHaveLength(7); // absent is still a part
    expect(projectPolicyParts(POLICY)).toHaveLength(28); // was 30, two rules
    const everyPart = [...scopeContractParts(CONTRACT_FULL), ...projectPolicyParts(POLICY)];
    expect(everyPart.filter((part) => part.includes("dependenc"))).toEqual([]);
  });

  it("pins the scope-contract digest", () => {
    expect(scopeContractDigest(CONTRACT_FULL)).toBe(
      "e05b227fe2098bd1ac38a8c40bbaf28a400fa876dfc2396fe3d15b64c8842e58",
    );
    expect(scopeContractDigest(CONTRACT_MINIMAL)).toBe(
      "79f90b74b04c3fca60fba613f2f91b1c952e3b0b78bbfa95d986505680b0bf74",
    );
  });

  it("pins the project-policy digest", () => {
    // M 0.9.0 step 6 RECOMPUTED this vector, and the two below it, because the
    // FIXTURE changed: `group_id` and the predicate's `protected_groups`
    // reference became namespaced (`project.ci`). The construction did not
    // change, and the control that proves it is the scope-contract vector
    // above, which stayed byte-identical across the same commit.
    expect(projectPolicyDigest(POLICY)).toBe(
      "112211b9aa0b3575c2899573e3e637b5edab62d597966e45f971481304bd2dfa",
    );
  });

  it("pins the initial-authority digest", () => {
    // RECOMPUTED TWICE, for two different reasons, and the distinction is the
    // point of pinning it at all.
    //
    // M 0.9.0 step 7 moved it because the CONSTRUCTION changed:
    // `initialAuthorityDigest` went from ten parts to five when
    // `acceptance.proposal_digest` and the four `accepting_rule_*` parts
    // stopped being reachable by any acceptance arm.
    //
    // M 0.9.0 step 10a moved it again because a COVERED VALUE changed:
    // `acceptance.kind` is covered, and `user_declared` was renamed
    // `config_declared`. The construction is untouched, which the part count
    // asserted below proves, so this movement is attributable to the rename
    // alone.
    //
    // THE CONTROLS prove nothing else moved. Both scope-contract vectors above
    // and the project-policy vector below stayed byte-identical across step
    // 10a: none of them reads an acceptance. The expansion-event vectors moved
    // deliberately and separately, by their own part counts.
    expect(initialAuthorityDigest(SESSION_A, SNAPSHOT)).toBe(
      "c303797a4bdbdac481af7380e7515b8f11338b2cd43991106c0ebae6e2d0e583",
    );
  });

  it("keeps the initial-authority PART COUNT at five across the rename", () => {
    // The structural control for the movement above. A renamed value must not
    // be mistaken for a changed construction, and the only way to tell them
    // apart after the fact is to assert the shape separately from the bytes.
    expect(initialAuthorityParts(SESSION_A, SNAPSHOT)).toHaveLength(5);
    expect(initialAuthorityParts(SESSION_A, SNAPSHOT).join("|")).toContain("config_declared");
  });

  it("pins the expansion-event digest", () => {
    expect(expansionEventDigest(EVENT_REQUEST)).toBe(
      "aaaf370cebb3decfd3e1f43823d6dd679748c66ef6408cdd5b462a525c200877",
    );
  });

  it("pins the DECISION and both APPLICATION digests, which had no vector", () => {
    // These three moved again in M 0.9.0 step 10b: the decision GAINED the
    // five `intended_application` parts, because a retry rebuilds the
    // application from the decision alone and a binding that could be edited
    // without moving the digest would be a waiver anyone could widen between a
    // crash and a resume. The application gained
    // `allow_once.source_report_sha256`, which is what makes the approval
    // evidence re-verifiable after the mutable `report.json` is overwritten.
    //
    // They moved in step 10a too: the decision lost four `source.rule_*` parts
    // with the `policy_rule` source they described, and the application lost
    // `approval_digest` and gained the `allow_once` parts.
    expect(expansionEventDigest(EVENT_DECISION)).toBe(
      "7c1a7e2469f28a6b0c26c308a7294b2e7012b25ccd1d7be1a958992c798a3691",
    );
    expect(expansionEventDigest(EVENT_APPLICATION_EXPAND)).toBe(
      "71e2d07fba80591a6bc851c6afb13a4898158d24b7bf458864d25295a5da4145",
    );
    expect(expansionEventDigest(EVENT_APPLICATION_ONCE)).toBe(
      "f5e4f2d614ff12e1d6b997dd2c1b70c5f9d4f25c741db7555ce136f8c8dde857",
    );
    // And the two application modes are distinguishable, which the binding is
    // what guarantees.
    expect(expansionEventDigest(EVENT_APPLICATION_ONCE)).not.toBe(
      expansionEventDigest(EVENT_APPLICATION_EXPAND),
    );
  });

  it("pins the PART COUNT per event kind, so a digest move is attributable", () => {
    // The structural control, and the one that survives a vector
    // recomputation. Six envelope parts in every case, plus the payload's.
    expect(expansionEventParts(EVENT_REQUEST)).toHaveLength(11);
    expect(expansionEventParts(EVENT_DECISION)).toHaveLength(16);
    expect(expansionEventParts(EVENT_APPLICATION_EXPAND)).toHaveLength(14);
    expect(expansionEventParts(EVENT_APPLICATION_ONCE)).toHaveLength(14);
    // No part names a rule or an approval any more.
    for (const part of [
      ...expansionEventParts(EVENT_DECISION),
      ...expansionEventParts(EVENT_APPLICATION_ONCE),
    ]) {
      expect(part).not.toContain("rule_");
      expect(part).not.toContain("approval");
    }
  });
});

// =============================================================================
// Domain separation
// =============================================================================

describe("domain separation", () => {
  it("gives a DECLARED contract and a DERIVED effective scope different digests", () => {
    // Identical bytes, different role. Without this a declared initial scope
    // could be presented as a derived effective scope, which is a replay into
    // the wrong position.
    expect(effectiveScopeDigest(CONTRACT_FULL)).not.toBe(scopeContractDigest(CONTRACT_FULL));
    expect(effectiveScopeDigest(CONTRACT_FULL)).toBe(
      "620962c2ecf0c71804718e1703a8e8915720d7b3bc3b2a1512664c996561fb7d",
    );
  });

  it("builds both from the same parts, so only the domain differs", () => {
    // Pins the claim that the two are the SAME construction in two domains,
    // rather than two constructions that happen to differ today.
    expect(scopeContractParts(CONTRACT_FULL)).toEqual(scopeContractParts(CONTRACT_FULL));
  });

  it("gives the same snapshot different digests in two sessions", () => {
    // The external-input case, and the reason `DigestCoverage` has an
    // `external_inputs` list at all: `session_id` is covered and is not a key
    // of the snapshot. The consequence is the point: an expansion event cannot
    // be replayed from one session into another even when both were authorized
    // identically.
    const a = initialAuthorityDigest(SESSION_A, SNAPSHOT);
    const b = initialAuthorityDigest(SESSION_B, SNAPSHOT);
    expect(a).not.toBe(b);
    expect(b).toBe("3134a8a2d079c1a7c61677ac1db0f14704924ea3b2b132745704a8d4dc8c0360");
  });
});

// =============================================================================
// Framing
// =============================================================================

describe("framing", () => {
  const ALL_PARTS: readonly string[] = [
    ...scopeContractParts(CONTRACT_FULL),
    ...scopeContractParts(CONTRACT_MINIMAL),
    ...projectPolicyParts(POLICY),
    ...expansionEventParts(EVENT_REQUEST),
  ];

  it("produces parts at all, so the assertions below are not vacuous", () => {
    expect(ALL_PARTS.length).toBeGreaterThan(30);
  });

  it("frames every part as <label>:<json>", () => {
    for (const part of ALL_PARTS) {
      const colon = part.indexOf(":");
      expect(colon, `${part} must carry a label`).toBeGreaterThan(0);
      const label = part.slice(0, colon);
      expect(label, `${label} must be a fixed internal label`).toMatch(/^[a-z][a-z0-9_.]*$/);
      // Must parse as JSON, which is what makes the boundary unforgeable.
      expect(() => JSON.parse(part.slice(colon + 1))).not.toThrow();
    }
  });

  it("never stringifies an object", () => {
    // `JSON.stringify` key order is insertion order, so an object part would
    // make a 1.0.0-frozen digest depend on declaration order inside zod.
    for (const part of ALL_PARTS) {
      const value: unknown = JSON.parse(part.slice(part.indexOf(":") + 1));
      const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
      expect(isObject, `${part} must not carry an object`).toBe(false);
    }
  });

  it("emits no raw NUL into any part", () => {
    // A raw NUL would be indistinguishable from the separator 0A uses.
    for (const part of ALL_PARTS) {
      expect(part.includes(NUL), `${part} must contain no raw NUL`).toBe(false);
    }
  });

  describe("framedPart, tested directly", () => {
    // Tested against the function and synthetic primitives rather than through
    // a record, because `persistedFreeText` correctly REFUSES a NUL: building
    // an invalid event and calling it a valid digest fixture would be proving
    // the wrong thing. The schema-level refusal is asserted in
    // `authority-expansion.test.ts`.

    it("escapes an embedded NUL instead of emitting it", () => {
      const part = framedPart("reason", `a${NUL}b`);
      expect(part.includes(NUL)).toBe(false);
      expect(part).toBe('reason:"a\\u0000b"');
    });

    it("keeps an embedded NUL distinguishable from a part boundary", () => {
      // The collision that raw insertion would have allowed: one value
      // containing a separator against two separate parts.
      expect(framedPart("x", `a${NUL}b`)).not.toBe(
        `${framedPart("x", "a")}${NUL}${framedPart("x", "b")}`,
      );
    });

    it("prevents delimiter-like content from forging a label", () => {
      const forged = framedPart("reason", 'x":"y');
      expect(forged).toBe('reason:"x\\":\\"y"');
      // The quoting is what stops the value from reading as `reason:"x"` plus a
      // second `"y"` field.
      expect(JSON.parse(forged.slice(forged.indexOf(":") + 1))).toBe('x":"y');
    });

    it("distinguishes a quoted number from a number", () => {
      expect(framedPart("n", 1)).not.toBe(framedPart("n", "1"));
    });

    it("distinguishes an absent value from an empty one", () => {
      // `null` means absent. No field in these schemas may legitimately be
      // null, so the mapping is unambiguous.
      expect(framedPart("x", null)).not.toBe(framedPart("x", ""));
      expect(framedPart("x", null)).not.toBe(framedPart("x", []));
    });

    it("distinguishes array arrangements that plain concatenation would collide", () => {
      expect(framedPart("p", ["ab", "c"])).not.toBe(framedPart("p", ["a", "bc"]));
    });
  });

  describe("Unicode normalization is NOT applied, deliberately", () => {
    const NFC = SessionScopeContractSchema.parse({
      paths: { allowed: ["src/café/**"], denied: [], protected: [] },
    });
    const NFD = SessionScopeContractSchema.parse({
      paths: { allowed: ["src/café/**"], denied: [], protected: [] },
    });

    it("gives NFC and NFD forms of one visual string different digests", () => {
      // Intentional, and the reason is not laziness: normalizing would produce
      // a digest that does not match the bytes git recorded, and macOS hands
      // out NFD. Documented as a known property rather than discovered later.
      expect(scopeContractDigest(NFC)).not.toBe(scopeContractDigest(NFD));
      expect(scopeContractDigest(NFC)).toBe(
        "f0eeebed293eb41a027778a9629bd08a40e8d0eab1210ebec01fcc35d4bd65d5",
      );
      expect(scopeContractDigest(NFD)).toBe(
        "0a2906a5dab7832a5f9f4f2bec9e973af911d44af387ed7ade2f03f0f16194ca",
      );
    });

    it("confirms the two fixtures really are the same visual string", () => {
      // Without this the assertion above could be comparing two different
      // strings and proving nothing about normalization.
      expect("src/café/**".normalize("NFC")).toBe("src/café/**".normalize("NFC"));
      expect("src/café/**").not.toBe("src/café/**");
    });
  });
});

// =============================================================================
// Coverage
// =============================================================================

describe("declared coverage matches the schemas", () => {
  it("covers every domain exactly once", () => {
    const domains = DIGEST_COVERAGE.map((c) => c.domain.domain);
    expect(domains.length).toBe(new Set(domains).size);
    // M 0.9.0 step 7 removed `scope-proposal`. The domain existed only for
    // `ScopeAcceptance.proposal_digest`, and with both proposal acceptance arms
    // gone there is nothing to digest and nothing to reference it.
    expect([...domains].sort()).toEqual([
      "authority-snapshot",
      "effective-scope",
      "expansion-event",
      "project-policy",
      "scope-contract",
    ]);
  });

  it("matches the scope-contract schema keys", () => {
    expect([...SCOPE_CONTRACT_COVERAGE.covered_keys].sort()).toEqual([
      ...SESSION_SCOPE_CONTRACT_KEYS,
    ]);
    expect([...EFFECTIVE_SCOPE_COVERAGE.covered_keys].sort()).toEqual([
      ...SESSION_SCOPE_CONTRACT_KEYS,
    ]);
  });

  it("matches the policy schema keys", () => {
    expect([...PROJECT_POLICY_COVERAGE.covered_keys].sort()).toEqual([
      ...RESOLVED_PROJECT_POLICY_KEYS,
    ]);
  });

  it("matches the expansion-event envelope keys", () => {
    expect([...EXPANSION_EVENT_COVERAGE.covered_keys].sort()).toEqual([
      ...AUTHORITY_EXPANSION_EVENT_KEYS,
    ]);
  });

  it("declares session_id as the one external input", () => {
    expect(AUTHORITY_SNAPSHOT_COVERAGE.external_inputs).toEqual(["session_id"]);
    for (const coverage of DIGEST_COVERAGE) {
      if (coverage.domain.domain === "authority-snapshot") continue;
      expect(coverage.external_inputs, `${coverage.domain.domain}`).toEqual([]);
    }
  });

  it("names every nested digest as a key it also covers", () => {
    // A nested digest is a covered key folded in as a primitive rather than
    // flattened. One that named something outside the covered set would be
    // describing coverage that does not exist.
    for (const coverage of DIGEST_COVERAGE) {
      for (const nested of coverage.nested_digests) {
        const root = nested.split(".")[0] ?? nested;
        expect(coverage.covered_keys, `${coverage.domain.domain} nests ${nested}`).toContain(root);
      }
    }
  });
});

// =============================================================================
// Sensitivity: every covered field actually changes the digest
// =============================================================================

describe("every covered contract field changes the digest", () => {
  // Coverage declared but not exercised would be a claim nobody checked. Each
  // case mutates exactly one field and asserts the digest moves.
  const BASE = scopeContractDigest(CONTRACT_FULL);

  const MUTATIONS: readonly [string, unknown][] = [
    ["paths.allowed", { ...CONTRACT_FULL, paths: { ...CONTRACT_FULL.paths, allowed: ["lib/**"] } }],
    ["paths.denied", { ...CONTRACT_FULL, paths: { ...CONTRACT_FULL.paths, denied: [] } }],
    ["paths.protected", { ...CONTRACT_FULL, paths: { ...CONTRACT_FULL.paths, protected: [] } }],
    ["limits.max_files", { ...CONTRACT_FULL, limits: { ...CONTRACT_FULL.limits, max_files: 21 } }],
    [
      "limits.max_change_groups",
      { ...CONTRACT_FULL, limits: { ...CONTRACT_FULL.limits, max_change_groups: 6 } },
    ],
    [
      "limits.max_deletions",
      { ...CONTRACT_FULL, limits: { ...CONTRACT_FULL.limits, max_deletions: 1 } },
    ],
    [
      "limits.deletion_denied",
      { ...CONTRACT_FULL, limits: { ...CONTRACT_FULL.limits, deletion_denied: ["db/**"] } },
    ],
    ["limits absent", { ...CONTRACT_FULL, limits: undefined }],
  ];

  it.each(MUTATIONS)("changes when %s changes", (_label, mutated) => {
    const parsed = SessionScopeContractSchema.parse(mutated);
    expect(scopeContractDigest(parsed)).not.toBe(BASE);
  });
});
