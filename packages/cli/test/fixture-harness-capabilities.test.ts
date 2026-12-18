// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The fixture harness's own validation, tested without running a fixture.
//
// M 0.9.0 step 15 slice 3.
//
// =============================================================================
// Why the harness needs its own tests
// =============================================================================
//
// A golden fixture is slow: it builds a repo, runs `init`, `start`, `end`,
// `check` and two `report` invocations. Proving the VALIDATION through a golden
// would mean one multi-second fixture per rejected input, and a rejected input
// is exactly what a golden cannot express, because a fixture that fails to load
// produces no golden at all.
//
// So the validators are tested directly here, and the fixtures that follow test
// the lifecycle. The split matters because the validators exist to catch
// FIXTURE AUTHORING mistakes, and the person making those mistakes needs the
// message to name the key and the file.
//
// =============================================================================
// What is NOT asserted here
// =============================================================================
//
// No production vocabulary. The harness deliberately does not validate a
// `decision` value or a `when` predicate against an enum: the real config
// loader owns that, and a second copy in the harness would drift from it. A
// test asserting the harness rejects `decision: "NOPE"` would be pinning a
// behavior this design explicitly rejected, so the opposite is asserted
// instead, that such a value passes the harness and is left to the loader.
//
// The registry tie itself is a COMPILE-TIME assertion in `harness.ts` and
// cannot be reached from a runtime test. It was verified by adding a
// registry-only key and observing `pnpm typecheck` fail with TS2344 naming it.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALL_CAPABILITY_PATHS,
  EXPANSION_CAPABILITIES,
  POLICY_CAPABILITIES,
  SCOPE_CAPABILITIES,
  SESSION_CAPABILITIES,
  unknownCapabilityKeys,
  WAIVER_CAPABILITIES,
} from "../../../tests/fixtures/capabilities.js";
import {
  _changeGroupIdForPathForTests,
  _parsePersistedReportForTests,
  _patchProjectPolicyInConfigForTests,
  _requestDigestFromJsonForTests,
  _validateFixtureSessionForTests,
} from "../../../tests/fixtures/harness.js";

const SOURCE = "tests/fixtures/example/setup.json";

/** The minimum a session needs: a scope declaring one field. */
const MINIMAL = { scope: { allowed: ["src/**"] } };

function validate(session: unknown): ReturnType<typeof _validateFixtureSessionForTests> {
  return _validateFixtureSessionForTests(session, SOURCE);
}

describe("the capability registry", () => {
  it("declares every key exactly once per group", () => {
    for (const group of [
      SCOPE_CAPABILITIES,
      POLICY_CAPABILITIES,
      EXPANSION_CAPABILITIES,
      WAIVER_CAPABILITIES,
      SESSION_CAPABILITIES,
    ]) {
      expect(new Set(group).size, `${group.join(",")} repeats a key`).toBe(group.length);
    }
  });

  it("reports unknown keys and nothing else", () => {
    expect(unknownCapabilityKeys({ allowed: [], nope: 1 }, SCOPE_CAPABILITIES)).toEqual(["nope"]);
    expect(unknownCapabilityKeys({ allowed: [], denied: [] }, SCOPE_CAPABILITIES)).toEqual([]);
  });

  it("exposes dotted paths, which is what a census failure must name", () => {
    // Dotted rather than nested: `session.scope.denied` is the string a human
    // then goes and greps for.
    expect(ALL_CAPABILITY_PATHS).toContain("session.scope.denied");
    expect(ALL_CAPABILITY_PATHS).toContain("session.waiver.groups_by_path");
    expect(new Set(ALL_CAPABILITY_PATHS).size).toBe(ALL_CAPABILITY_PATHS.length);
  });
});

describe("a misspelled capability is refused rather than ignored", () => {
  // THE defect this whole mechanism exists for. A silently ignored `protcted`
  // means a fixture written to pin protected-path behavior declares nothing,
  // and its golden then pins the ABSENCE of the thing it was written to pin. A
  // green suite would be evidence of nothing.
  it("rejects an unknown `session.scope` key and names it", () => {
    expect(() => validate({ scope: { protcted: ["vendor/**"] } })).toThrow(/protcted/);
  });

  it("rejects an unknown `session` key", () => {
    expect(() => validate({ ...MINIMAL, waivers: {} })).toThrow(/waivers/);
  });

  it("rejects an unknown `session.waiver` key", () => {
    expect(() =>
      validate({
        ...MINIMAL,
        waiver: { groups_by_path: ["src/a.ts"], expected_first_check_exit_code: 2, extra: true },
      }),
    ).toThrow(/extra/);
  });

  it("names the declared set, so the fix does not need a source dive", () => {
    expect(() => validate({ scope: { protcted: [] } })).toThrow(/deletion_denied/);
  });
});

describe("the new scope budget", () => {
  it("accepts max_change_groups", () => {
    expect(validate({ scope: { max_change_groups: 2 } }).scope.max_change_groups).toBe(2);
  });

  it("refuses a non-integer budget", () => {
    expect(() => validate({ scope: { max_change_groups: 1.5 } })).toThrow(
      /non-negative safe integer/,
    );
  });

  it("accepts zero, which is a real constraint rather than an absent one", () => {
    expect(validate({ scope: { max_change_groups: 0 } }).scope.max_change_groups).toBe(0);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["beyond 2^53-1", 2 ** 53],
    ["negative", -1],
  ])("refuses a budget of %s", (_label, value) => {
    // `Number.isSafeInteger` rather than `isInteger`: a value past 2^53-1
    // cannot round-trip through JSON, so the loader would read a different
    // number than the fixture wrote.
    expect(() => validate({ scope: { max_change_groups: value } })).toThrow(
      /non-negative safe integer/,
    );
  });
});

describe("project policy", () => {
  const RULE = { id: "deny-vendor", decision: "DENY", when: { paths: ["vendor/**"] } };

  it("accepts a representative rule", () => {
    const session = validate({ ...MINIMAL, policy: { rules: [RULE] } });
    expect(session.policy?.rules).toHaveLength(1);
    expect(session.policy?.rules[0]?.id).toBe("deny-vendor");
  });

  it("refuses an empty rule list, which would declare a policy that decides nothing", () => {
    expect(() => validate({ ...MINIMAL, policy: { rules: [] } })).toThrow(/non-empty array/);
  });

  it("refuses a rule with no id", () => {
    expect(() =>
      validate({ ...MINIMAL, policy: { rules: [{ decision: "DENY", when: {} }] } }),
    ).toThrow(/rules\[0\]\.id/);
  });

  it("rejects a misspelled RULE field, which the destructure would discard", () => {
    // `id`, `decision` and `when` are read by destructuring, so without this
    // check a `decison` would vanish before the real loader ever saw the rule,
    // and the fixture would declare a rule with no decision at all.
    expect(() =>
      validate({
        ...MINIMAL,
        policy: { rules: [{ id: "r", decison: "DENY", when: { paths: ["x/**"] } }] },
      }),
    ).toThrow(/decison/);
  });

  it("names the rule INDEX in a rule-field rejection", () => {
    expect(() =>
      validate({
        ...MINIMAL,
        policy: { rules: [RULE, { ...RULE, priority: 10 }] },
      }),
    ).toThrow(/rules\[1\]/);
  });

  it.each([
    ["a nested object", { nested: true }],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["null", null],
  ])("the EMITTER refuses a predicate value that is %s", async (_label, value) => {
    // Accepted by the validator, which leaves predicate vocabulary to the
    // loader, then refused by the emitter because it cannot write these
    // without changing them: an object becomes [object Object] and NaN or
    // Infinity becomes null.
    const session = validate({
      ...MINIMAL,
      policy: { rules: [{ id: "r", decision: "DENY", when: { odd: value } }] },
    });
    const dir = await mkdtemp(join(tmpdir(), "viberevert-emitter-"));
    try {
      const configPath = join(dir, ".viberevert.yml");
      await writeFile(configPath, "checks: {}\n", "utf8");
      await expect(
        _patchProjectPolicyInConfigForTests(dir, session.policy ?? { rules: [] }),
      ).rejects.toThrow(/cannot write without changing it/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves the decision VOCABULARY to the real loader", () => {
    // Deliberate. A second enum here would drift from `ConfigSchema`, so an
    // invalid decision passes the harness and fails at `viberevert start` with
    // the message a user would see.
    expect(() =>
      validate({ ...MINIMAL, policy: { rules: [{ ...RULE, decision: "NOPE" }] } }),
    ).not.toThrow();
  });
});

describe("expansion", () => {
  it("accepts a pattern request and defaults the decision to allow", () => {
    const session = validate({ ...MINIMAL, expansion: { allow: ["vendor/**"] } });
    expect(session.expansion?.allow).toEqual(["vendor/**"]);
    expect(session.expansion?.decision).toBeUndefined();
  });

  it("accepts an explicit deny", () => {
    expect(
      validate({ ...MINIMAL, expansion: { allow: ["x/**"], decision: "deny" } }).expansion
        ?.decision,
    ).toBe("deny");
  });

  it("refuses a decision that is neither allow nor deny", () => {
    expect(() =>
      validate({ ...MINIMAL, expansion: { allow: ["x/**"], decision: "maybe" } }),
    ).toThrow(/must be "allow" or "deny"/);
  });

  it("refuses an expansion that requests nothing", () => {
    // `scope request` needs something to request. Refusing here names the
    // fixture; refusing at the command would name a missing flag instead.
    expect(() => validate({ ...MINIMAL, expansion: { decision: "allow" } })).toThrow(
      /must request at least one of/,
    );
  });
});

describe("waiver", () => {
  it("accepts paths and an expected pre-waiver exit code", () => {
    const session = validate({
      ...MINIMAL,
      waiver: { groups_by_path: ["src/legacy.ts"], expected_first_check_exit_code: 2 },
    });
    expect(session.waiver?.groups_by_path).toEqual(["src/legacy.ts"]);
    expect(session.waiver?.expected_first_check_exit_code).toBe(2);
  });

  it("requires the pre-waiver exit code, because a waiver implies a prior finding", () => {
    expect(() => validate({ ...MINIMAL, waiver: { groups_by_path: ["src/a.ts"] } })).toThrow(
      /expected_first_check_exit_code/,
    );
  });

  it("refuses exit 1, which is never a valid fixture expectation", () => {
    expect(() =>
      validate({
        ...MINIMAL,
        waiver: { groups_by_path: ["src/a.ts"], expected_first_check_exit_code: 1 },
      }),
    ).toThrow(/indicates a tool bug/);
  });

  it("refuses a REPEATED path, which would pass --group twice for one group", () => {
    expect(() =>
      validate({
        ...MINIMAL,
        waiver: {
          groups_by_path: ["src/a.ts", "src/a.ts"],
          expected_first_check_exit_code: 2,
        },
      }),
    ).toThrow(/repeats `src\/a\.ts`/);
  });

  it("refuses a waiver naming no path", () => {
    expect(() =>
      validate({ ...MINIMAL, waiver: { groups_by_path: [], expected_first_check_exit_code: 2 } }),
    ).toThrow(/groups_by_path/);
  });

  it("never accepts a change_group_id, because a fixture cannot know one", () => {
    // Group ids are digests the contribution derives. A fixture naming one
    // would be injecting the identifier the pipeline exists to produce, so the
    // capability does not exist and the key is refused as unknown.
    expect(() =>
      validate({
        ...MINIMAL,
        waiver: { groups: ["cg_abc"], expected_first_check_exit_code: 2 },
      }),
    ).toThrow(/groups/);
  });
});

// =============================================================================
// Identifier discovery, which must fail CLOSED
// =============================================================================
//
// A fixture never states a request digest or a change-group id, because both
// are values the product derives and stating one would inject the identifier
// the pipeline exists to produce. So the harness discovers them, and a
// discovery that guesses is worse than no discovery at all: it would decide a
// request that does not exist, or waive a group nobody named.

describe("the request digest is read structurally, never matched as text", () => {
  const GOOD = JSON.stringify({
    session_id: "sess_x",
    sequence: 1,
    request_digest: "a".repeat(64),
    base_effective_scope_digest: "b".repeat(64),
    proposed_scope: {},
  });

  it("reads the declared field", () => {
    expect(_requestDigestFromJsonForTests(GOOD, "ctx")).toBe("a".repeat(64));
  });

  it("refuses output that is not JSON, naming the context", () => {
    expect(() => _requestDigestFromJsonForTests("warning: something\n", "ctx")).toThrow(
      /ctx.*did not emit JSON/s,
    );
  });

  it("refuses a JSON non-object", () => {
    expect(() => _requestDigestFromJsonForTests('"a"', "ctx")).toThrow(/non-object/);
  });

  it("refuses a missing digest rather than falling back", () => {
    expect(() => _requestDigestFromJsonForTests(JSON.stringify({ sequence: 1 }), "ctx")).toThrow(
      /no usable `request_digest`/,
    );
  });

  it.each([
    ["uppercase hex", "A".repeat(64)],
    ["mixed case", `${"a".repeat(63)}F`],
    ["too short", "a".repeat(63)],
    ["too long", "a".repeat(65)],
    ["whitespace padded", ` ${"a".repeat(64)} `],
    ["leading newline", `\n${"a".repeat(64)}`],
    ["non-hex characters", "g".repeat(64)],
    ["hex with a dash", `${"a".repeat(63)}-`],
    ["empty", ""],
  ])("refuses a digest that is %s", (_label, value) => {
    // The canonical representation is 64 LOWERCASE hex characters, matching
    // DIGEST_PATTERN in object-store.ts. Returning a malformed value and
    // letting `scope decide` refuse it would send the fixture author looking
    // for a missing request instead of a broken parse.
    expect(() =>
      _requestDigestFromJsonForTests(JSON.stringify({ request_digest: value }), "ctx"),
    ).toThrow(/no usable `request_digest`/);
  });

  it("refuses a blank digest", () => {
    expect(() =>
      _requestDigestFromJsonForTests(JSON.stringify({ request_digest: "   " }), "ctx"),
    ).toThrow(/no usable `request_digest`/);
  });

  it("does NOT pick a digest-shaped string out of surrounding noise", () => {
    // The whole reason this is structural. A regex over stdout would match the
    // hash in this warning and the fixture would then decide a request that
    // does not exist.
    const noisy = `warning: ${"c".repeat(64)} is stale\n${GOOD}`;
    expect(() => _requestDigestFromJsonForTests(noisy, "ctx")).toThrow(/did not emit JSON/);
  });
});

describe("a waiver's group is resolved by path, and only when it is unambiguous", () => {
  function resolve(reportJson: string, path: string): string {
    return _changeGroupIdForPathForTests(
      _parsePersistedReportForTests(reportJson, "ctx"),
      path,
      "ctx",
    );
  }

  function reportWith(groups: readonly { id: string; paths: readonly string[] }[]): string {
    return JSON.stringify({
      report_id: "rpt_x",
      integrity_events: groups.map((g) => ({
        subject: {
          kind: "change_groups",
          groups: [
            {
              change_group_id: g.id,
              paths: g.paths.map((p) => ({ path: p, reason_codes: [] })),
            },
          ],
        },
      })),
    });
  }

  it("resolves exactly one match", () => {
    const report = reportWith([
      { id: "cg_one", paths: ["src/a.ts"] },
      { id: "cg_two", paths: ["src/b.ts"] },
    ]);
    expect(resolve(report, "src/b.ts")).toBe("cg_two");
  });

  it("resolves a rename group through ANY of its aliases", () => {
    const report = reportWith([{ id: "cg_rename", paths: ["src/old.ts", "src/new.ts"] }]);
    expect(resolve(report, "src/old.ts")).toBe("cg_rename");
    expect(resolve(report, "src/new.ts")).toBe("cg_rename");
  });

  it("refuses a path no group covers, and says where to look", () => {
    const report = reportWith([{ id: "cg_one", paths: ["src/a.ts"] }]);
    expect(() => resolve(report, "src/missing.ts")).toThrow(
      /no change group in the report covers `src\/missing\.ts`/,
    );
    expect(() => resolve(report, "src/missing.ts")).toThrow(/diff\.patch/);
  });

  it("refuses an AMBIGUOUS path rather than picking one", () => {
    // Picking either would make the golden depend on iteration order, which is
    // the class of defect a golden is supposed to catch rather than contain.
    const report = reportWith([
      { id: "cg_one", paths: ["src/shared.ts"] },
      { id: "cg_two", paths: ["src/shared.ts"] },
    ]);
    expect(() => resolve(report, "src/shared.ts")).toThrow(/covered by 2 change groups/);
    expect(() => resolve(report, "src/shared.ts")).toThrow(/iteration order/);
  });

  it("ignores non change-group events, such as a budget subject", () => {
    const report = JSON.stringify({
      report_id: "rpt_x",
      integrity_events: [
        { subject: { kind: "authority_budget", constraint: "max_files" } },
        {
          subject: {
            kind: "change_groups",
            groups: [{ change_group_id: "cg_one", paths: [{ path: "src/a.ts" }] }],
          },
        },
      ],
    });
    expect(resolve(report, "src/a.ts")).toBe("cg_one");
  });

  it.each([
    ["not JSON at all", "{nope", /not valid JSON/],
    ["a JSON non-object", '"a"', /not a JSON object/],
    ["missing report_id", JSON.stringify({ integrity_events: [] }), /no `report_id`/],
    [
      "integrity_events that is not an array",
      JSON.stringify({ report_id: "r", integrity_events: {} }),
      /not an array/,
    ],
    [
      "a change_groups subject with no groups array",
      JSON.stringify({
        report_id: "r",
        integrity_events: [{ subject: { kind: "change_groups" } }],
      }),
      /no `groups` array/,
    ],
    [
      "a group with no change_group_id",
      JSON.stringify({
        report_id: "r",
        integrity_events: [{ subject: { kind: "change_groups", groups: [{ paths: [] }] } }],
      }),
      /change_group_id` is missing/,
    ],
    [
      "a group whose paths is not an array",
      JSON.stringify({
        report_id: "r",
        integrity_events: [
          { subject: { kind: "change_groups", groups: [{ change_group_id: "cg", paths: 1 }] } },
        ],
      }),
      /paths` is missing or not an array/,
    ],
    [
      "a path entry with no path string",
      JSON.stringify({
        report_id: "r",
        integrity_events: [
          {
            subject: {
              kind: "change_groups",
              groups: [{ change_group_id: "cg", paths: [{ reason_codes: [] }] }],
            },
          },
        ],
      }),
      /path` is missing or not a string/,
    ],
  ])("refuses malformed evidence: %s", (_label, reportJson, pattern) => {
    // THE conflation this guards against: malformed evidence must never read as
    // "no group covers this path". That would report a fixture authoring
    // mistake when the real fault is a broken report, sending the author to
    // edit a correct `groups_by_path`.
    expect(() => _parsePersistedReportForTests(reportJson, "ctx")).toThrow(pattern);
  });

  it("accepts an ABSENT integrity_events, which means nothing was evaluated", () => {
    // Absent is legal and different from malformed: a report with no authority
    // evaluation has no events, and that is not an error.
    const parsed = _parsePersistedReportForTests(JSON.stringify({ report_id: "r" }), "ctx");
    expect(parsed.reportId).toBe("r");
    expect(parsed.groupsByPath.size).toBe(0);
  });

  it("treats the SAME group reached through two events as one match", () => {
    // A group can appear under more than one outcome. Counting appearances
    // instead of distinct ids would make a legitimate fixture look ambiguous.
    const report = JSON.stringify({
      report_id: "rpt_x",
      integrity_events: [
        {
          subject: {
            kind: "change_groups",
            groups: [{ change_group_id: "cg_one", paths: [{ path: "src/a.ts" }] }],
          },
        },
        {
          subject: {
            kind: "change_groups",
            groups: [{ change_group_id: "cg_one", paths: [{ path: "src/a.ts" }] }],
          },
        },
      ],
    });
    expect(resolve(report, "src/a.ts")).toBe("cg_one");
  });
});
