// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The authored-capability census.
//
// M 0.9.0 step 15 slice 5.
//
// =============================================================================
// The invariant, stated narrowly
// =============================================================================
//
// Every capability a fixture MAY declare is AUTHORED by at least one fixture
// scenario that discovery returns.
//
// Authored, not executed. The census reads `setup.json` files; it does not run
// them. It shares one discovery function with both golden suites and with the
// regenerator, so the set it reads is the set they run, but that is a property
// of the shared function rather than something asserted here. Execution parity
// belongs to the traceability audit.
//
// `FixtureSessionScope` once shipped with `denied` and `max_files` typed,
// validated and exercised by nothing. The suite was green, because a green
// suite says nothing about vocabulary that no fixture reaches. This file is
// what makes that state red.
//
// =============================================================================
// Authored, not effective
// =============================================================================
//
// Each `setup.json` is read as raw JSON and judged by the keys it literally
// contains. The census deliberately does NOT go through the harness validator,
// which fills defaults: a default counted as coverage is exactly the lie this
// file exists to prevent.
//
// `session.expansion.decision` is the live example. The harness treats an
// absent `decision` as `"allow"`, so a post-validation view would report it
// covered by a fixture that authors no such key, and the capability would look
// exercised while nothing had ever written it down.
//
// =============================================================================
// What this does NOT prove
// =============================================================================
//
// That an authored capability is MEANINGFULLY exercised. A fixture declaring
// `"denied": []` authors the key while constraining nothing, and this file
// would count it.
//
// That gap is left open on purpose. Closing it here would turn the census into
// a second semantic validator, drifting from the real config loader, which is
// the design the registry header explicitly rejects. Behavioural coverage is a
// traceability-audit item, and it is recorded as one rather than approximated
// here.
//
// =============================================================================
// Why the comparisons are pure functions
// =============================================================================
//
// `uncoveredPaths`, `duplicates` and `authoredPaths` are the same code the real
// assertions and the synthetic controls both run. A control exercising a
// separate code path would prove only that the control works. Each control
// feeds synthetic input to the function the real assertion uses and requires
// the failure the real suite must never produce.
//
// The controls are synthetic END TO END, including their declared sets. An
// earlier version deleted one real path from the real census, which meant a
// registry edit could fail the control for a reason that had nothing to do with
// the transition under test.
//
// The capability-to-fixture mapping is kept rather than reduced to a boolean,
// because a census failure has to name the fixture a human then goes and reads.
// It is NOT restated in this header: an inventory of which capability rests on
// which fixture would be one more hand-maintained list free to drift, which is
// the defect class this file was written to close.

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALL_CAPABILITY_PATHS,
  EXPANSION_CAPABILITIES,
  POLICY_CAPABILITIES,
  SCOPE_CAPABILITIES,
  SESSION_CAPABILITIES,
  type SessionCapability,
  unknownCapabilityKeys,
  WAIVER_CAPABILITIES,
} from "../../../tests/fixtures/capabilities.js";
import { discoverFixtureScenarios } from "../../../tests/fixtures/discovery.js";

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "..", "..", "..");
const FIXTURES_DIR = join(REPO_ROOT, "tests", "fixtures");

/**
 * The capability groups that nest, and the keys each one declares.
 *
 * Values come straight from the registry. The only thing stated here is which
 * `session` keys nest, and the two assertions below bind even that to the
 * registry in both directions.
 */
const CONTAINERS = {
  scope: SCOPE_CAPABILITIES,
  policy: POLICY_CAPABILITIES,
  expansion: EXPANSION_CAPABILITIES,
  waiver: WAIVER_CAPABILITIES,
} as const;

type ContainerName = keyof typeof CONTAINERS;

type MustBeNever<T extends never> = T;
/** Every container named here is a declared session capability. */
type _ContainersAreDeclared = MustBeNever<Exclude<ContainerName, SessionCapability>>;
/**
 * Every declared session capability is a container or the one known leaf.
 *
 * Naming `"intent"` is deliberate. A new NON-nesting capability therefore fails
 * `pnpm typecheck` here until someone edits this file, which is the point: the
 * author has to decide explicitly whether the new capability nests, rather than
 * having it absorbed as a leaf by a filter that assumes so.
 */
type _DeclaredCapabilitiesAreHandled = MustBeNever<
  Exclude<SessionCapability, ContainerName | "intent">
>;

/** The declared keys of a container, or `undefined` when the key is not one. */
function containerKeys(key: string): readonly string[] | undefined {
  return Object.hasOwn(CONTAINERS, key) ? CONTAINERS[key as ContainerName] : undefined;
}

/**
 * Every capability path the registry implies, derived rather than listed.
 *
 * This closes the gap the compile-time ties cannot see. They bind the
 * interfaces to the capability ARRAYS, while `ALL_CAPABILITY_PATHS` is
 * assembled from those arrays by hand and can omit an entire group without any
 * type error.
 *
 * Takes the container map as a parameter so a control can pass a different one.
 */
function derivedCapabilityPaths(
  containers: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
  const nested = Object.entries(containers).flatMap(([container, keys]) =>
    keys.map((key) => `session.${container}.${key}`),
  );
  const leaves = SESSION_CAPABILITIES.filter((key) => !Object.hasOwn(containers, key)).map(
    (key) => `session.${key}`,
  );
  return [...nested, ...leaves];
}

/**
 * The dotted paths one parsed `session` object LITERALLY authors.
 *
 * Unknown keys are refused at the level they appear, BEFORE anything is
 * flattened, so a literal key spelled `"scope.max_files"` directly under
 * `session` cannot masquerade as the nested capability of the same dotted name.
 *
 * A container that is ABSENT is legitimate and contributes nothing. A container
 * that is PRESENT but is not an object is a fixture defect and throws: silently
 * skipping it would under-report coverage, and the census would then name the
 * wrong thing as missing.
 */
function authoredPaths(
  session: Readonly<Record<string, unknown>>,
  source: string,
): readonly string[] {
  const strays = unknownCapabilityKeys(session, SESSION_CAPABILITIES);
  if (strays.length > 0) {
    throw new Error(`${source}: \`session\` declares unknown key(s): ${strays.join(", ")}`);
  }

  const paths: string[] = [];
  for (const [key, value] of Object.entries(session)) {
    const declared = containerKeys(key);
    if (declared === undefined) {
      paths.push(`session.${key}`);
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`${source}: \`session.${key}\` is present but is not an object`);
    }
    const bad = unknownCapabilityKeys(value, declared);
    if (bad.length > 0) {
      throw new Error(`${source}: \`session.${key}\` declares unknown key(s): ${bad.join(", ")}`);
    }
    for (const sub of Object.keys(value)) paths.push(`session.${key}.${sub}`);
  }
  return paths;
}

/** Declared paths that nothing authored, sorted so the message is stable. */
function uncoveredPaths(
  declared: readonly string[],
  authored: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  return declared.filter((path) => (authored.get(path) ?? []).length === 0).sort();
}

/** Values a list holds more than once, sorted and deduped. */
function duplicates(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    else seen.add(value);
  }
  return [...repeated].sort();
}

type Census = {
  /** Capability path to the fixtures authoring it, in discovery order. */
  readonly authored: ReadonlyMap<string, readonly string[]>;
  /** Every scenario discovery returned. */
  readonly scenarios: readonly string[];
  /** Those whose `setup.json` carries a `session` block. */
  readonly sessionFixtures: readonly string[];
};

async function runCensus(): Promise<Census> {
  // The SAME discovery both golden suites and the regenerator use, so the
  // census cannot credit a capability to a scenario they would exclude.
  const scenarios = await discoverFixtureScenarios(FIXTURES_DIR);
  const authored = new Map<string, string[]>();
  const sessionFixtures: string[] = [];

  for (const scenario of scenarios) {
    const setupPath = join(scenario.dir, "setup.json");
    // No try/catch: discovery already proved this is a regular file, so a read
    // failure here is a real error and not a scenario to pass over.
    const parsed: unknown = JSON.parse(await readFile(setupPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${setupPath}: is not a JSON object`);
    }

    const session = (parsed as { session?: unknown }).session;
    // A fixture with no session block declares no authority at all, which is
    // legitimate: the pre-0.9 report fixtures are all of that shape.
    if (session === undefined) continue;
    if (typeof session !== "object" || session === null || Array.isArray(session)) {
      throw new Error(`${setupPath}: \`session\` is present but is not an object`);
    }
    sessionFixtures.push(scenario.name);

    for (const path of authoredPaths(session as Record<string, unknown>, setupPath)) {
      const existing = authored.get(path);
      if (existing === undefined) authored.set(path, [scenario.name]);
      else existing.push(scenario.name);
    }
  }

  return { authored, scenarios: scenarios.map((s) => s.name), sessionFixtures };
}

describe("every declared capability is authored by a fixture", () => {
  it("leaves no capability path uncovered", async () => {
    const census = await runCensus();
    expect(uncoveredPaths(ALL_CAPABILITY_PATHS, census.authored)).toStrictEqual([]);
  });

  it("read real fixtures rather than an empty directory", async () => {
    // Full coverage of nothing is the failure a census is likeliest to hide: an
    // empty discovery reports no gaps at all.
    const census = await runCensus();
    expect(census.scenarios.length).toBeGreaterThan(0);
    expect(census.sessionFixtures.length).toBeGreaterThan(0);
    expect(census.authored.size).toBeGreaterThan(0);
    for (const [, fixtures] of census.authored) expect(fixtures.length).toBeGreaterThan(0);
  });

  it("CONTROL: reports the transition when a sole producer stops authoring one", () => {
    // Synthetic end to end, declared set included, so a registry edit cannot
    // fail this for a reason unrelated to the transition under test.
    const declared = ["session.scope.denied"];
    const authored = new Map<string, readonly string[]>([
      ["session.scope.denied", ["synthetic-fixture"]],
    ]);
    expect(uncoveredPaths(declared, authored)).toStrictEqual([]);
    authored.delete("session.scope.denied");
    expect(uncoveredPaths(declared, authored)).toStrictEqual(["session.scope.denied"]);
  });
});

describe("the registry's own path list cannot drift", () => {
  it("matches the paths derived from the container map", () => {
    expect([...derivedCapabilityPaths(CONTAINERS)].sort()).toStrictEqual(
      [...ALL_CAPABILITY_PATHS].sort(),
    );
  });

  it("CONTROL: a registered group missing from the path list is caught", () => {
    const derived = derivedCapabilityPaths(CONTAINERS);
    const truncated = ALL_CAPABILITY_PATHS.filter((p) => !p.startsWith("session.waiver."));
    expect([...derived].sort()).not.toStrictEqual([...truncated].sort());
    // Derived from the registry, so a legitimate new waiver capability does not
    // require editing a second inventory here.
    expect(derived.filter((p) => !truncated.includes(p)).sort()).toStrictEqual(
      WAIVER_CAPABILITIES.map((key) => `session.waiver.${key}`).sort(),
    );
  });

  it("holds no duplicate path", () => {
    // Two groups declare `max_files` and `max_change_groups`, and only the
    // prefix separates them. A collision would let one mask the other and
    // coverage would pass while a capability went unexercised.
    expect(duplicates(ALL_CAPABILITY_PATHS)).toStrictEqual([]);
  });

  it("names no session capability twice", () => {
    // A duplicated CONTAINER name is invisible to the check above: the map
    // dedupes it by key, and the leaf filter drops it entirely, so it reaches
    // no path at all.
    expect(duplicates(SESSION_CAPABILITIES)).toStrictEqual([]);
  });

  it("gives every registered container at least one leaf", () => {
    // An emptied group disappears from BOTH sides of the derivation equality,
    // which would then still pass while the group vanished from the census.
    for (const [container, keys] of Object.entries(CONTAINERS)) {
      expect(keys.length, `session.${container} declares no capability`).toBeGreaterThan(0);
    }
  });

  it("CONTROL: a duplicated value is caught", () => {
    expect(duplicates([...ALL_CAPABILITY_PATHS, "session.scope.max_files"])).toStrictEqual([
      "session.scope.max_files",
    ]);
  });
});

describe("authored paths are read structurally", () => {
  it("CONTROL: a capability under the wrong prefix covers only its own prefix", () => {
    const paths = authoredPaths({ expansion: { max_files: 3 } }, "synthetic");
    expect(paths).toStrictEqual(["session.expansion.max_files"]);
    expect(paths).not.toContain("session.scope.max_files");
  });

  it("CONTROL: an injected default is not authored", () => {
    // The harness reads an absent `decision` as "allow". Effective
    // configuration is not authored configuration.
    const paths = authoredPaths(
      { scope: { allowed: ["src/**"] }, expansion: { allow: ["vendor/**"] } },
      "synthetic",
    );
    expect(paths).toContain("session.expansion.allow");
    expect(paths).not.toContain("session.expansion.decision");
  });

  it("refuses a flattened key masquerading as a nested capability", () => {
    expect(() => authoredPaths({ "scope.max_files": 1 }, "synthetic")).toThrow(
      /`session` declares unknown key\(s\): scope\.max_files/,
    );
  });

  it("refuses an unknown key inside a container", () => {
    expect(() => authoredPaths({ scope: { protcted: ["x"] } }, "synthetic")).toThrow(
      /`session\.scope` declares unknown key\(s\): protcted/,
    );
  });

  it("refuses a present container that is not an object", () => {
    // Absent is legitimate; present and malformed is a fixture defect, and
    // skipping it would under-report coverage and misdirect the blame.
    for (const malformed of [5, "scope", [], null]) {
      expect(() => authoredPaths({ scope: malformed }, "synthetic")).toThrow(
        /`session\.scope` is present but is not an object/,
      );
    }
    expect(authoredPaths({ intent: "a task" }, "synthetic")).toStrictEqual(["session.intent"]);
  });
});
