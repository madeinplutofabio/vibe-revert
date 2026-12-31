// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Which filesystem errors fixture discovery is allowed to pass over.
//
// M 0.9.0 step 15 slice 5.
//
// =============================================================================
// Why this file exists separately
// =============================================================================
//
// The defect that produced the shared discovery module was a swallow:
//
//     try { await lstat(...) } catch { continue; }
//
// around both probes, in all four copies. An EACCES on a fixture directory or
// an EIO on its `setup.json` silently removed that fixture from the golden
// suite and the suite stayed green.
//
// `fixture-discovery.test.ts` covers the eligibility contract against real temp
// trees, and reinstating the swallow turns two of its tests red. But those two
// catch a `setup.json` in the WRONG SHAPE, not a `setup.json` whose probe
// FAILED, and the distinction is the whole defect: reinstating the swallow left
// its error-propagation test green, because that test drives failure through
// the root `readdir` instead.
//
// A real EACCES or EIO cannot be produced by a test that must also pass as root
// in CI. Partially mocking `node:fs/promises` can: `lstat` is replaced, every
// other export delegates to the real implementation, and the tree underneath is
// a real temp directory with real `setup.json` files. So `readdir` really
// enumerates, the untargeted entries really stat, and exactly one probe fails
// with exactly the errno under test.
//
// The planted error is asserted by OBJECT IDENTITY rather than by message. An
// assertion on the message would also pass if discovery caught the error and
// threw its own lookalike, which is a different behaviour: the caller needs the
// errno and the syscall, not a description of them.
//
// Mocking is confined to this file. The contract tests next door stay honest by
// touching a real filesystem, and nothing here replaces them.

import type { PathLike } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverFixtureScenarios } from "../../../tests/fixtures/discovery.js";

const lstatMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  // ONLY `lstat`. `readdir`, `mkdir` and `writeFile` stay real, so the tree the
  // probes run against is a real tree.
  return { ...actual, lstat: lstatMock };
});

type RealLstat = typeof import("node:fs/promises").lstat;

let realLstat: RealLstat;
let root: string;

beforeAll(async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  realLstat = actual.lstat;
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "viberevert-discovery-err-"));
  for (const name of ["alpha", "bravo"]) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "setup.json"), "{}\n");
  }
});

afterEach(async () => {
  lstatMock.mockReset();
  await rm(root, { recursive: true, force: true });
});

/** An error shaped like the ones Node raises from a failed syscall. */
function errnoError(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: synthetic failure`) as NodeJS.ErrnoException;
  err.code = code;
  err.syscall = "lstat";
  return err;
}

/**
 * Fail the probe for exactly `target`, and really stat everything else.
 *
 * Returns the error instance so a test can assert identity rather than shape.
 */
function failProbeFor(target: string, code: string): NodeJS.ErrnoException {
  const planted = errnoError(code);
  lstatMock.mockImplementation(async (path: PathLike) => {
    if (String(path) === target) throw planted;
    return realLstat(path);
  });
  return planted;
}

describe("the directory probe passes over nothing", () => {
  it("rethrows ENOENT, because readdir just listed the entry", async () => {
    // An entry that vanished between `readdir` and `lstat` means the tree is
    // being mutated underneath the run, which is not a scenario to skip.
    const planted = failProbeFor(join(root, "alpha"), "ENOENT");
    await expect(discoverFixtureScenarios(root)).rejects.toBe(planted);
  });

  it("rethrows EACCES", async () => {
    const planted = failProbeFor(join(root, "alpha"), "EACCES");
    await expect(discoverFixtureScenarios(root)).rejects.toBe(planted);
  });
});

describe("the setup.json probe passes over exactly one errno", () => {
  it("rethrows EIO", async () => {
    const planted = failProbeFor(join(root, "alpha", "setup.json"), "EIO");
    await expect(discoverFixtureScenarios(root)).rejects.toBe(planted);
  });

  it("skips on ENOENT, the one legitimate absence", async () => {
    // A directory under the root that is not a scenario at all.
    // `tests/fixtures/` holds three: the `init` target trees.
    failProbeFor(join(root, "alpha", "setup.json"), "ENOENT");
    const found = await discoverFixtureScenarios(root);
    expect(found.map((s) => s.name)).toStrictEqual(["bravo"]);
  });
});

describe("the mock is a seam in the test, not in discovery", () => {
  it("finds every scenario when no probe is made to fail", async () => {
    // Proves the delegation works, so a rejection above came from the planted
    // error and not from the mock breaking every probe.
    lstatMock.mockImplementation(async (path: PathLike) => realLstat(path));
    const found = await discoverFixtureScenarios(root);
    expect(found.map((s) => s.name)).toStrictEqual(["alpha", "bravo"]);
  });
});
