// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 11: the shared policy-introspection model.
//
// The assertions that matter are the ones about WHICH SOURCE each section came
// from. A resolver that quietly read live configuration for a session section
// would pass any test that only checked shapes, and would make roadmap gate 2
// false while looking correct.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthorityExpansionEvent,
  AuthorityExpansionEventSchema,
  AuthoritySnapshotSchema,
  effectiveScopeDigest,
  expansionEventDigest,
  initialAuthorityDigest,
  projectPolicyDigest,
  scopeContractDigest,
} from "@viberevert/session-format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POLICY_APPLICABILITY, resolvePolicyIntrospection } from "../src/index.js";

const SESSION = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const AT = "2026-12-10T10:00:00Z";

const NARROW = { paths: { allowed: ["src/**"], denied: [], protected: [] } };
const WIDER = { paths: { allowed: ["docs/**", "src/**"], denied: [], protected: [] } };

const POLICY = {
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

const CONFIG_WITH_SCOPE = [
  "version: 1",
  "",
  "session_scope:",
  "  paths:",
  "    allowed:",
  "      - src/**",
  "",
  "project_policy:",
  "  rules:",
  "    - id: baseline",
  "      when:",
  "        match_all: true",
  "      decision: ALLOW",
  "",
].join("\n");

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "vr-policy-introspection-"));
  await writeFile(join(repoRoot, ".viberevert.yml"), CONFIG_WITH_SCOPE);
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

const EVALUATION_SNAPSHOT = {
  risk_block_on: "high",
  risk_warn_on: "medium",
  checks: {
    secrets: true,
    dependencies: true,
    migrations: true,
    auth: true,
    payments: true,
    infra: true,
    tests: true,
    scope_expansion: true,
  },
  frameworks: { mode: "auto", detected_at_start: [] },
  rollback_exclude: [],
  verify_commands: [],
};

/** A session record with the pieces this resolver reads. */
async function writeSession(opts: {
  readonly withScope?: boolean;
  readonly withPolicy?: boolean;
  readonly withSnapshot?: boolean;
}): Promise<void> {
  const dir = join(repoRoot, ".viberevert", "sessions", SESSION);
  await mkdir(dir, { recursive: true });
  const authority =
    opts.withScope === false && opts.withPolicy === false
      ? undefined
      : AuthoritySnapshotSchema.parse({
          ...(opts.withScope !== false
            ? {
                scope: {
                  contract: NARROW,
                  acceptance: { kind: "config_declared", authorized_at: AT },
                },
                scope_digest: scopeContractDigest(NARROW),
              }
            : {}),
          ...(opts.withPolicy !== false
            ? { policy: POLICY, policy_digest: projectPolicyDigest(POLICY) }
            : {}),
        });
  const state = {
    schema_version: "1.1",
    session_id: SESSION,
    checkpoint_id: "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ",
    started_at: AT,
    before_status_path: `.viberevert/sessions/${SESSION}/before-status.txt`,
    commands_log_path: `.viberevert/sessions/${SESSION}/commands.log`,
    ...(opts.withSnapshot !== false ? { evaluation_snapshot: EVALUATION_SNAPSHOT } : {}),
    ...(authority !== undefined ? { authority_snapshot: authority } : {}),
  };
  await writeFile(join(dir, "session.json"), `${JSON.stringify(state, null, 2)}\n`);
  return;
}

async function writeActiveLock(): Promise<void> {
  await mkdir(join(repoRoot, ".viberevert"), { recursive: true });
  await writeFile(
    join(repoRoot, ".viberevert", "active-session.json"),
    `${JSON.stringify(
      {
        schema_version: "1.1",
        session_id: SESSION,
        checkpoint_id: "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ",
        started_at: AT,
      },
      null,
      2,
    )}\n`,
  );
}

/** A valid three-record chain that moves the scope from NARROW to WIDER. */
async function writeExpansionChain(): Promise<void> {
  const authority = AuthoritySnapshotSchema.parse({
    scope: { contract: NARROW, acceptance: { kind: "config_declared", authorized_at: AT } },
    scope_digest: scopeContractDigest(NARROW),
    policy: POLICY,
    policy_digest: projectPolicyDigest(POLICY),
  });
  const digest = initialAuthorityDigest(SESSION, authority);
  const dir = join(repoRoot, ".viberevert", "sessions", SESSION, "expansions");
  await mkdir(dir, { recursive: true });

  const events: AuthorityExpansionEvent[] = [];
  const digests: string[] = [];
  const payloads = [
    () => ({
      kind: "request" as const,
      source: { kind: "cli" as const },
      requested_at: AT,
      base_effective_scope_digest: effectiveScopeDigest(NARROW),
      proposed_scope: WIDER,
    }),
    () => ({
      kind: "decision" as const,
      request_digest: digests[0] ?? "",
      decided_at: AT,
      decision: "ALLOW" as const,
      reason_codes: ["expansion.cli_allowed" as const],
      source: { kind: "cli" as const },
      intended_application: { application: "EXPAND_SESSION_SCOPE" as const },
    }),
    () => ({
      kind: "application" as const,
      decision_digest: digests[1] ?? "",
      applied_at: AT,
      application: "EXPAND_SESSION_SCOPE" as const,
      resulting_effective_scope_digest: effectiveScopeDigest(WIDER),
    }),
  ];
  for (const [index, factory] of payloads.entries()) {
    const parsed = AuthorityExpansionEventSchema.parse({
      schema_version: "1.0",
      session_id: SESSION,
      sequence: index + 1,
      ...(index === 0 ? {} : { previous_event_digest: digests[index - 1] }),
      initial_authority_digest: digest,
      event: factory(),
    });
    events.push(parsed);
    digests.push(expansionEventDigest(parsed));
    await writeFile(
      join(dir, `${String(index + 1).padStart(4, "0")}.json`),
      `${JSON.stringify(parsed, null, 2)}\n`,
    );
  }
}

describe("applicability is a field, not a comment", () => {
  it("labels every section and keeps the wrapper when the value is null", async () => {
    await writeFile(join(repoRoot, ".viberevert.yml"), "version: 1\n");
    const model = await resolvePolicyIntrospection({ repoRoot, selector: { kind: "none" } });
    expect(model.live.check_policy.applies_to).toBe("ad_hoc_checks_and_future_sessions");
    // The WRAPPER survives a null value, so applicability is never inferred
    // from absence.
    expect(model.live.project_policy.applies_to).toBe("future_sessions");
    expect(model.live.project_policy.value).toBeNull();
  });

  it("emits exactly the labels the closed list declares, both directions", async () => {
    await writeSession({});
    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    const emitted = new Set<string>([
      model.live.check_policy.applies_to,
      model.live.project_policy.applies_to,
      ...(model.session === null ? [] : [model.session.applies_to]),
    ]);
    expect([...emitted].sort()).toEqual([...POLICY_APPLICABILITY].sort());
    for (const label of POLICY_APPLICABILITY) {
      expect(emitted.has(label), `${label} has no producer`).toBe(true);
    }
  });
});

describe("the selector", () => {
  it("none means no session, by request", async () => {
    await writeSession({});
    await writeActiveLock();
    const model = await resolvePolicyIntrospection({ repoRoot, selector: { kind: "none" } });
    expect(model.session).toBeNull();
  });

  it("active with no active session gives null", async () => {
    const model = await resolvePolicyIntrospection({ repoRoot, selector: { kind: "active" } });
    expect(model.session).toBeNull();
  });

  it("active resolves the lock's session without the caller naming it", async () => {
    await writeSession({});
    await writeActiveLock();
    const model = await resolvePolicyIntrospection({ repoRoot, selector: { kind: "active" } });
    expect(model.session?.session_id).toBe(SESSION);
  });

  it("an unknown id REFUSES rather than returning null", async () => {
    // Returning null would make "you asked for something absent"
    // indistinguishable from "nothing is active", which is the ambiguous
    // absence the applicability wrappers exist to prevent.
    await expect(
      resolvePolicyIntrospection({
        repoRoot,
        selector: { kind: "id", session_id: "sess_01JV8Y7W2M7AABCDEFGHJKMNPZ" },
      }),
    ).rejects.toThrow();
  });
});

describe("the session's check policy is the STORED snapshot", () => {
  it("reads the snapshot rather than merging live config", async () => {
    await writeSession({});
    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    expect(model.session?.check_policy?.risk_block_on).toBe("high");
    // The live value comes from the same config file and is DIFFERENT, so a
    // resolver that merged live config here would be visibly wrong.
    expect(model.live.check_policy.value.riskBlockOn).not.toBe("high");
  });

  it("is null for a session that records none, rather than borrowing live values", async () => {
    await writeSession({ withSnapshot: false });
    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    expect(model.session?.check_policy).toBeNull();
  });
});

describe("the authority arms", () => {
  it("none, for a session that recorded no authority", async () => {
    await writeSession({ withScope: false, withPolicy: false });
    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    expect(model.session?.authority.status).toBe("none");
  });

  it("valid with an empty chain folds to the declared scope", async () => {
    await writeSession({});
    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    const authority = model.session?.authority;
    expect(authority?.status).toBe("valid");
    if (authority?.status !== "valid") return;
    expect(authority.initial_scope).toEqual(NARROW);
    expect(authority.effective_scope).toEqual(NARROW);
    expect(authority.effective_scope_sequences).toEqual([]);
  });

  it("valid with an applied expansion shows initial and effective as DIFFERENT", async () => {
    // Without this the command reports the wrong governing scope after step
    // 10b, which is the whole reason the two values are separate fields.
    await writeSession({});
    await writeExpansionChain();
    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    const authority = model.session?.authority;
    expect(authority?.status).toBe("valid");
    if (authority?.status !== "valid") return;
    expect(authority.initial_scope).toEqual(NARROW);
    expect(authority.effective_scope).toEqual(WIDER);
    expect(authority.effective_scope_digest).toBe(effectiveScopeDigest(WIDER));
    expect(authority.effective_scope_sequences).toEqual([3]);
  });

  it("valid with a policy-only authority has no envelope and claims none", async () => {
    await writeSession({ withScope: false });
    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    const authority = model.session?.authority;
    expect(authority?.status).toBe("valid");
    if (authority?.status !== "valid") return;
    expect(authority.initial_scope).toBeNull();
    expect(authority.effective_scope).toBeNull();
    expect(authority.project_policy).not.toBeNull();
  });

  it("unusable KEEPS the bound policy and the initial declaration", async () => {
    // An invalid chain says nothing about the session snapshot, whose digests
    // are re-verified on parse. Discarding verified facts because an unrelated
    // artifact is broken would throw away evidence a reader can still act on.
    await writeSession({});
    await writeExpansionChain();
    // Break the chain: remove record 1, leaving a gap at sequence 1.
    await rm(join(repoRoot, ".viberevert", "sessions", SESSION, "expansions", "0001.json"));

    const model = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });
    const authority = model.session?.authority;
    expect(authority?.status).toBe("unusable");
    if (authority?.status !== "unusable") return;

    expect(authority.initial_scope).toEqual(NARROW);
    expect(authority.project_policy).not.toBeNull();
    expect(authority.reason).toBeTruthy();

    // And NO effective-scope field exists in any form. There is no shape in
    // which a current scope can be fabricated over a chain that does not fold.
    const keys = Object.keys(authority);
    expect(keys).not.toContain("effective_scope");
    expect(keys).not.toContain("effective_scope_digest");
    expect(keys).not.toContain("effective_scope_sequences");
  });
});

describe("config isolation", () => {
  it("rewriting live config changes ONLY the live sections", async () => {
    await writeSession({});
    const before = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });

    await writeFile(
      join(repoRoot, ".viberevert.yml"),
      [
        "version: 1",
        "",
        "risk:",
        "  block_on: low",
        "",
        "session_scope:",
        "  paths:",
        "    allowed:",
        "      - totally/different/**",
        "",
      ].join("\n"),
    );

    const after = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });

    // The session sections are compared BYTE-FOR-BYTE, not the whole model:
    // the live sections are expected to move, and asserting on everything
    // would make this test fail for the right reason and the wrong one.
    expect(JSON.stringify(after.session)).toBe(JSON.stringify(before.session));
    expect(JSON.stringify(after.live)).not.toBe(JSON.stringify(before.live));
  });

  it("an applied expansion changes ONLY the session effective-scope section", async () => {
    await writeSession({});
    const before = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });

    await writeExpansionChain();

    const after = await resolvePolicyIntrospection({
      repoRoot,
      selector: { kind: "id", session_id: SESSION },
    });

    expect(JSON.stringify(after.live)).toBe(JSON.stringify(before.live));
    const b = before.session?.authority;
    const a = after.session?.authority;
    if (b?.status !== "valid" || a?.status !== "valid") throw new Error("expected valid arms");
    // Everything the expansion must NOT touch.
    expect(a.initial_scope).toEqual(b.initial_scope);
    expect(JSON.stringify(a.project_policy)).toBe(JSON.stringify(b.project_policy));
    expect(JSON.stringify(after.session?.check_policy)).toBe(
      JSON.stringify(before.session?.check_policy),
    );
    // And the one thing it must.
    expect(a.effective_scope).not.toEqual(b.effective_scope);
  });
});
