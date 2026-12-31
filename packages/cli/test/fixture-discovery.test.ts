// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The shared fixture-discovery contract.
//
// M 0.9.0 step 15 slice 5.
//
// =============================================================================
// The defect this replaced
// =============================================================================
//
// Four copies of one loop each wrapped both `lstat` calls in
// `try { ... } catch { continue; }`, so an EACCES on a fixture directory or an
// EIO on its `setup.json` removed that fixture from the golden suite AND left
// the suite green. A run that silently covers less than it claims is the exact
// failure this suite exists to rule out, which makes the swallow a defect
// rather than leniency.
//
// Three of those copies are the regenerate-then-verify pair. A discovery
// disagreement between them cannot be caught by comparing goldens, because the
// scenario nobody discovers produces nothing to compare.
//
// =============================================================================
// What is asserted here
// =============================================================================
//
// The eligibility contract, exercised against real temp trees rather than
// mocks: a real filesystem is the thing whose behaviour is in question, and a
// stubbed `lstat` would prove only that the stub was called.
//
// The real-tree parity assertion is deliberately weaker than it looks and is
// stated honestly: it shows the golden suites and the census receive the same
// scenario set TODAY, from the same function. It cannot prove they always
// will, because each consumer still chooses which root to pass. Root choice is
// the remaining divergence, and it is one line per consumer rather than a loop
// per consumer.

import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverFixtureScenarios } from "../../../tests/fixtures/discovery.js";

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "..", "..", "..");
const FIXTURES_DIR = join(REPO_ROOT, "tests", "fixtures");

let root: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "viberevert-discovery-"));
});

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/** The temp root for the current test, or a loud failure if setup did not run. */
function tempRoot(): string {
  if (root === undefined) throw new Error("temp root was not created");
  return root;
}

/** Create `<root>/<name>/setup.json` with trivial contents. */
async function scenario(name: string): Promise<void> {
  const dir = join(tempRoot(), name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "setup.json"), "{}\n");
}

describe("the eligibility contract", () => {
  it("returns real scenario dirs, sorted by name", async () => {
    await scenario("zulu");
    await scenario("alpha");
    await scenario("mike");
    const found = await discoverFixtureScenarios(tempRoot());
    expect(found.map((s) => s.name)).toStrictEqual(["alpha", "mike", "zulu"]);
    expect(found.map((s) => s.dir)).toStrictEqual([
      join(tempRoot(), "alpha"),
      join(tempRoot(), "mike"),
      join(tempRoot(), "zulu"),
    ]);
  });

  it("skips a directory with no setup.json, which is the ONE legitimate absence", async () => {
    // `tests/fixtures/` holds three of these: the `init` target trees.
    await scenario("real");
    await mkdir(join(tempRoot(), "init-target"), { recursive: true });
    const found = await discoverFixtureScenarios(tempRoot());
    expect(found.map((s) => s.name)).toStrictEqual(["real"]);
  });

  it("skips a plain file at the root", async () => {
    await scenario("real");
    await writeFile(join(tempRoot(), "harness.ts"), "// not a scenario\n");
    const found = await discoverFixtureScenarios(tempRoot());
    expect(found.map((s) => s.name)).toStrictEqual(["real"]);
  });

  it("returns [] for an absent root rather than throwing", async () => {
    // Both golden suites depend on this: `tests/fixtures-rollback/` did not
    // exist while M D step 8 was in progress. Each consumer asserts its own
    // non-emptiness, which is where that belongs.
    expect(await discoverFixtureScenarios(join(tempRoot(), "nope"))).toStrictEqual([]);
  });
});

describe("a malformed scenario fails loudly instead of vanishing", () => {
  it("throws when setup.json is a directory", async () => {
    await mkdir(join(tempRoot(), "broken", "setup.json"), { recursive: true });
    await expect(discoverFixtureScenarios(tempRoot())).rejects.toThrow(
      /exists but is not a regular file/,
    );
  });

  it("throws when setup.json is a symlink, even to a valid file", async () => {
    // The copies skipped this. A symlinked setup.json makes "the fixture dir"
    // two different places for everything downstream that resolves against it.
    await scenario("source");
    const dir = join(tempRoot(), "linked");
    await mkdir(dir, { recursive: true });
    try {
      await symlink(join(tempRoot(), "source", "setup.json"), join(dir, "setup.json"), "file");
    } catch (err) {
      // Unprivileged Windows refuses symlink creation; the contract still
      // holds, this environment just cannot build the input to show it.
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    await expect(discoverFixtureScenarios(tempRoot())).rejects.toThrow(
      /exists but is not a regular file/,
    );
  });

  it("excludes a symlinked scenario DIRECTORY", async () => {
    await scenario("source");
    try {
      await symlink(join(tempRoot(), "source"), join(tempRoot(), "linked"), "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const found = await discoverFixtureScenarios(tempRoot());
    expect(found.map((s) => s.name)).toStrictEqual(["source"]);
  });

  it("propagates an unexpected ROOT error instead of reporting an empty set", async () => {
    // Scoped deliberately: this covers the root-level `readdir` only. A root
    // that is a FILE fails with something other than ENOENT, and a swallow
    // there would return [] and report perfect coverage of nothing.
    //
    // What it does NOT cover, measured rather than assumed: a non-ENOENT errno
    // from either per-entry `lstat`, such as EACCES or EIO. Reproducing one
    // portably needs either a permission change that does nothing when CI runs
    // as root, or an injected `lstat` seam in production discovery code. The
    // two tests above cover the reachable half of the same defect, a
    // `setup.json` that exists in the wrong shape, and both were confirmed to
    // fail when the original swallow was reinstated. The unreachable half is
    // guarded by the absence of a `try` around the directory probe, which is
    // visible in review but not provable from here.
    const notADir = join(tempRoot(), "a-file");
    await writeFile(notADir, "x\n");
    await expect(discoverFixtureScenarios(notADir)).rejects.toThrow();
    await expect(discoverFixtureScenarios(notADir)).rejects.not.toThrow(/ENOENT/);
  });
});

describe("every consumer sees the same scenarios", () => {
  it("gives the golden suites and the census one identical set", async () => {
    // Same function, same root, so this is a statement about root choice and
    // about the function being genuinely shared, not about two algorithms
    // agreeing. The duplicated loops this replaced are what made the stronger
    // claim necessary in the first place.
    const first = await discoverFixtureScenarios(FIXTURES_DIR);
    const second = await discoverFixtureScenarios(FIXTURES_DIR);
    expect(first.map((s) => s.dir)).toStrictEqual(second.map((s) => s.dir));
    expect(first.length).toBeGreaterThan(0);
  });

  it("discovers the fixtures the repository actually holds", async () => {
    const found = await discoverFixtureScenarios(FIXTURES_DIR);
    const names = found.map((s) => s.name);
    // The three `init` target trees carry no setup.json and must be absent.
    expect(names).not.toContain("generic-init-target");
    expect(names).not.toContain("laravel-init-target");
    expect(names).not.toContain("nextjs-init-target");
    // A spot check that it found the real thing, not an empty set.
    expect(names).toContain("session-budget-expanded");
    expect([...names]).toStrictEqual([...names].sort());
  });
});
