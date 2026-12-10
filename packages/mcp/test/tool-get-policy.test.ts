// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Unit tests for tools/get-policy.ts.
//
// Test focus:
//   - input validation (empty pass, extras rejected)
//   - success path with projected snake_case shape
//   - MCP-boundary snapshot ownership for both data arrays/objects
//     and the validation issues array
//   - 3 typed-error paths (CONFIG_NOT_FOUND / CONFIG_PARSE_FAILED /
//     CONFIG_VALIDATION_FAILED with details.issues)
//   - INTERNAL_ERROR fallback for unknown errors, partitioned across
//     loadConfig vs mergeChecksConfig failure points
//   - definition smoke (name, no cwd-like inputs, empty input,
//     wire-contract additionalProperties:false)
//
// Mock strategy: stub @viberevert/core's loadConfig and
// mergeChecksConfig at the boundary; preserve the real Config*Error
// classes so `instanceof` works in the handler's ConfigValidationError
// branch (per slice 3.5 direction).

import type { Config } from "@viberevert/core";
import { ConfigNotFoundError, ConfigParseError, ConfigValidationError } from "@viberevert/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@viberevert/core", async () => {
  const actual = await vi.importActual<typeof import("@viberevert/core")>("@viberevert/core");
  return {
    ...actual,
    loadConfig: vi.fn(),
    mergeChecksConfig: vi.fn(),
    // M 0.9.0 step 11. The handler composes the SHARED introspection resolver,
    // so it is part of the core boundary this file mocks. Leaving it real would
    // have sent every success-path test to the filesystem at `/abs/repo`.
    resolvePolicyIntrospection: vi.fn(),
  };
});

const { handler, definition } = await import("../src/tools/get-policy.js");
const core = await import("@viberevert/core");
const mockedLoadConfig = vi.mocked(core.loadConfig);
const mockedMergeChecksConfig = vi.mocked(core.mergeChecksConfig);
const mockedIntrospection = vi.mocked(core.resolvePolicyIntrospection);

const ABS_REPO_ROOT = "/abs/repo";

const MINIMAL_CONFIG: Config = { version: 1 };

const DEFAULT_RESOLVED = {
  riskBlockOn: "critical" as const,
  riskWarnOn: "medium" as const,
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
  frameworks: ["laravel"] as readonly string[],
  rollbackExclude: ["vendor/**"] as readonly string[],
};

/** No project policy, no active session: the common shape. */
const EMPTY_INTROSPECTION = {
  live: {
    check_policy: {
      applies_to: "ad_hoc_checks_and_future_sessions" as const,
      value: DEFAULT_RESOLVED,
    },
    project_policy: { applies_to: "future_sessions" as const, value: null },
  },
  session: null,
};

beforeEach(() => {
  mockedLoadConfig.mockReset();
  mockedMergeChecksConfig.mockReset();
  mockedIntrospection.mockReset();
  mockedIntrospection.mockResolvedValue(EMPTY_INTROSPECTION);
});

// ============================================================================
// A. Input validation
// ============================================================================

describe("get_policy handler: input validation", () => {
  it("empty input passes validation and proceeds to load+merge", async () => {
    mockedLoadConfig.mockResolvedValueOnce(MINIMAL_CONFIG);
    mockedMergeChecksConfig.mockResolvedValueOnce(DEFAULT_RESOLVED);
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(true);
    expect(mockedLoadConfig).toHaveBeenCalledWith(ABS_REPO_ROOT);
    expect(mockedMergeChecksConfig).toHaveBeenCalledWith(MINIMAL_CONFIG, ABS_REPO_ROOT);
  });

  it("rejects extra key with INVALID_TOOL_INPUT and does not call core", async () => {
    const env = await handler({ extra: 1 }, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(false);
    if (env.ok === false) expect(env.error.code).toBe("INVALID_TOOL_INPUT");
    expect(mockedLoadConfig).not.toHaveBeenCalled();
    expect(mockedMergeChecksConfig).not.toHaveBeenCalled();
  });
});

// ============================================================================
// B. Success projection
// ============================================================================

describe("get_policy handler: success projection", () => {
  it("projects ResolvedPolicy camelCase to MCP snake_case shape, with the step 11 sections", async () => {
    mockedLoadConfig.mockResolvedValueOnce(MINIMAL_CONFIG);
    mockedMergeChecksConfig.mockResolvedValueOnce({
      riskBlockOn: "high",
      riskWarnOn: "low",
      checks: { ...DEFAULT_RESOLVED.checks, secrets: false },
      frameworks: ["laravel", "nextjs"],
      rollbackExclude: ["vendor/**", "node_modules/**"],
    });
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(true);
    if (env.ok === true) {
      expect(env.data).toEqual({
        risk: { block_on: "high", warn_on: "low" },
        frameworks: ["laravel", "nextjs"],
        checks_enabled: {
          secrets: false,
          dependencies: true,
          migrations: true,
          auth: true,
          payments: true,
          infra: true,
          tests: true,
          scope_expansion: true,
        },
        rollback_exclude: ["vendor/**", "node_modules/**"],
        // M 0.9.0 step 11, ADDITIVE. The four fields above are unchanged; the
        // two below are new and each carries its own applicability so an agent
        // can tell what governs the next session from what governs a running
        // one, from the response alone.
        current_project_policy: { applies_to: "future_sessions", value: null },
        // EXPLICITLY null, never omitted: an absent key would make "no session"
        // indistinguishable from "this version does not report it".
        active_session: null,
      });
    }
  });

  it("data fields are snapshots (mutating mocked-resolved post-call does not change env.data)", async () => {
    // Mutable references handed to the resolver mock.
    const frameworks = ["laravel"];
    const rollbackExclude = ["vendor/**"];
    const checks = { ...DEFAULT_RESOLVED.checks };
    mockedLoadConfig.mockResolvedValueOnce(MINIMAL_CONFIG);
    mockedMergeChecksConfig.mockResolvedValueOnce({
      riskBlockOn: "critical",
      riskWarnOn: "medium",
      checks,
      frameworks,
      rollbackExclude,
    });
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(true);

    // Mutate the original references AFTER the handler returned.
    // MCP boundary owns the snapshot -> env.data must be unchanged.
    frameworks.push("nextjs");
    rollbackExclude.push("node_modules/**");
    checks.secrets = false;

    if (env.ok === true) {
      expect(env.data.frameworks).toEqual(["laravel"]);
      expect(env.data.rollback_exclude).toEqual(["vendor/**"]);
      expect(env.data.checks_enabled.secrets).toBe(true);
    }
  });
});

// ============================================================================
// C. Typed-error mapping
// ============================================================================

describe("get_policy handler: typed-error mapping", () => {
  it("ConfigNotFoundError -> CONFIG_NOT_FOUND; mergeChecksConfig never called", async () => {
    mockedLoadConfig.mockRejectedValueOnce(new ConfigNotFoundError("/abs/repo/.viberevert.yml"));
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(false);
    if (env.ok === false) expect(env.error.code).toBe("CONFIG_NOT_FOUND");
    expect(mockedMergeChecksConfig).not.toHaveBeenCalled();
  });

  it("ConfigParseError -> CONFIG_PARSE_FAILED; mergeChecksConfig never called", async () => {
    mockedLoadConfig.mockRejectedValueOnce(
      new ConfigParseError("/abs/repo/.viberevert.yml", new Error("bad YAML: line 3")),
    );
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(false);
    if (env.ok === false) expect(env.error.code).toBe("CONFIG_PARSE_FAILED");
    expect(mockedMergeChecksConfig).not.toHaveBeenCalled();
  });

  it("ConfigValidationError -> CONFIG_VALIDATION_FAILED with details.issues populated", async () => {
    // Build a real ZodError with non-empty issues so the wrapped
    // ConfigValidationError carries them through.
    const realSchema = z.strictObject({ version: z.literal(1), foo: z.string() });
    const safeParseResult = realSchema.safeParse({ version: 1 });
    expect(safeParseResult.success).toBe(false);
    if (safeParseResult.success === false) {
      mockedLoadConfig.mockRejectedValueOnce(
        new ConfigValidationError("/abs/repo/.viberevert.yml", safeParseResult.error),
      );

      const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
      expect(env.ok).toBe(false);
      if (env.ok === false) {
        expect(env.error.code).toBe("CONFIG_VALIDATION_FAILED");
        const details = env.error.details as { issues?: unknown };
        expect(Array.isArray(details.issues)).toBe(true);
        expect((details.issues as unknown[]).length).toBeGreaterThan(0);
      }
      expect(mockedMergeChecksConfig).not.toHaveBeenCalled();
    }
  });

  it("CONFIG_VALIDATION_FAILED details.issues is a different array reference than the source", async () => {
    const realSchema = z.strictObject({ version: z.literal(1), foo: z.string() });
    const safeParseResult = realSchema.safeParse({ version: 1 });
    if (safeParseResult.success === false) {
      const validationErr = new ConfigValidationError(
        "/abs/repo/.viberevert.yml",
        safeParseResult.error,
      );
      mockedLoadConfig.mockRejectedValueOnce(validationErr);

      const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
      expect(env.ok).toBe(false);
      if (env.ok === false) {
        const detailsIssues = (env.error.details as { issues: unknown }).issues;
        // Snapshot identity: not the same array; equal content.
        expect(detailsIssues).not.toBe(validationErr.issues);
        expect(detailsIssues).toEqual(validationErr.issues);
      }
    }
  });

  it("unknown error from loadConfig -> INTERNAL_ERROR fallback; mergeChecksConfig never called", async () => {
    mockedLoadConfig.mockRejectedValueOnce(new Error("disk on fire"));
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(false);
    if (env.ok === false) expect(env.error.code).toBe("INTERNAL_ERROR");
    expect(mockedMergeChecksConfig).not.toHaveBeenCalled();
  });

  it("unknown error from mergeChecksConfig -> INTERNAL_ERROR fallback (config loaded, merger threw)", async () => {
    mockedLoadConfig.mockResolvedValueOnce(MINIMAL_CONFIG);
    mockedMergeChecksConfig.mockRejectedValueOnce(new Error("framework detect blew up"));
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(false);
    if (env.ok === false) expect(env.error.code).toBe("INTERNAL_ERROR");
    expect(mockedLoadConfig).toHaveBeenCalledTimes(1);
    expect(mockedMergeChecksConfig).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// D. Definition smoke
// ============================================================================

describe("get_policy definition export", () => {
  it("name is 'get_policy'", () => {
    expect(definition.name).toBe("get_policy");
  });

  it("inputSchema has no cwd-like keys (D99.M.17)", () => {
    const props = (definition.inputSchema.properties ?? {}) as Record<string, unknown>;
    const forbidden = ["cwd", "target_repo", "repo", "directory", "repo_path", "working_directory"];
    for (const k of Object.keys(props)) expect(forbidden).not.toContain(k);
  });

  it("inputSchema is empty (no properties declared; extras rejected)", () => {
    const props = (definition.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(Object.keys(props)).toHaveLength(0);
  });

  it("inputSchema rejects additional properties at the JSON-schema layer", () => {
    expect(definition.inputSchema.additionalProperties).toBe(false);
  });
});

// ============================================================================
// F. M 0.9.0 step 11: the additive sections
// ============================================================================

describe("get_policy: the step 11 sections", () => {
  const BOUND_POLICY = {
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
  const SCOPE = { paths: { allowed: ["src/**"], denied: [], protected: [] } };
  const SNAPSHOT = {
    risk_block_on: "high" as const,
    risk_warn_on: "medium" as const,
    checks: DEFAULT_RESOLVED.checks,
    frameworks: { mode: "auto" as const, detected_at_start: [] },
    rollback_exclude: [],
    verify_commands: [],
  };

  beforeEach(() => {
    mockedLoadConfig.mockResolvedValue(MINIMAL_CONFIG);
    mockedMergeChecksConfig.mockResolvedValue(DEFAULT_RESOLVED);
  });

  it("asks the shared resolver for the ACTIVE session, performing no discovery itself", async () => {
    await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(mockedIntrospection).toHaveBeenCalledWith({
      repoRoot: ABS_REPO_ROOT,
      selector: { kind: "active" },
    });
  });

  it("carries the session's STORED check snapshot beside its authority", async () => {
    // An authority-only section would describe half of what governs the
    // session: a session-bound `check` consumes the stored snapshot too.
    mockedIntrospection.mockResolvedValueOnce({
      live: EMPTY_INTROSPECTION.live,
      session: {
        applies_to: "session",
        session_id: "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ",
        check_policy: SNAPSHOT,
        authority: {
          status: "valid",
          project_policy: BOUND_POLICY,
          initial_scope: SCOPE,
          effective_scope: SCOPE,
          effective_scope_digest: "a".repeat(64),
          effective_scope_sequences: [],
        },
      },
    });
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(true);
    if (env.ok !== true) return;
    expect(env.data.active_session?.applies_to).toBe("session");
    expect(env.data.active_session?.check_policy).toEqual(SNAPSHOT);
    expect(env.data.active_session?.authority.status).toBe("valid");
  });

  it("shows the bound policy and initial declaration when the chain is UNUSABLE, with no effective scope", async () => {
    // An invalid chain says nothing about the session snapshot, so discarding
    // the verified facts would throw away evidence. What must not appear is a
    // fabricated current scope.
    mockedIntrospection.mockResolvedValueOnce({
      live: EMPTY_INTROSPECTION.live,
      session: {
        applies_to: "session",
        session_id: "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ",
        check_policy: SNAPSHOT,
        authority: {
          status: "unusable",
          project_policy: BOUND_POLICY,
          initial_scope: SCOPE,
          reason: "SEQUENCE_GAP",
          at_sequence: 2,
        },
      },
    });
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(true);
    if (env.ok !== true) return;
    const authority = env.data.active_session?.authority;
    expect(authority?.status).toBe("unusable");
    if (authority?.status !== "unusable") return;
    expect(authority.project_policy).toEqual(BOUND_POLICY);
    expect(authority.initial_scope).toEqual(SCOPE);
    const keys = Object.keys(authority);
    expect(keys).not.toContain("effective_scope");
    expect(keys).not.toContain("effective_scope_digest");
    expect(keys).not.toContain("effective_scope_sequences");
  });

  it("reports a zero-authority session as status none rather than omitting the arm", async () => {
    mockedIntrospection.mockResolvedValueOnce({
      live: EMPTY_INTROSPECTION.live,
      session: {
        applies_to: "session",
        session_id: "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ",
        check_policy: null,
        authority: { status: "none" },
      },
    });
    const env = await handler({}, { repoRoot: ABS_REPO_ROOT });
    expect(env.ok).toBe(true);
    if (env.ok !== true) return;
    expect(env.data.active_session?.authority.status).toBe("none");
    // And a session with no stored snapshot says so explicitly rather than
    // borrowing the live values.
    expect(env.data.active_session?.check_policy).toBeNull();
  });
});
