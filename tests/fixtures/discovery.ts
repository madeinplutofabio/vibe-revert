// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The ONE fixture-discovery function, and the eligibility contract it defines.
//
// M 0.9.0 step 15 slice 5.
//
// =============================================================================
// Why this module exists
// =============================================================================
//
// Four callers answered "which directories are fixture scenarios?" with four
// copies of the same loop: `golden-reports.test.ts`, `golden-receipts.test.ts`,
// `scripts/regen-goldens.ts` and the capability census. Three of them are the
// regenerate-then-verify pair, so a divergence between them would mean the
// regenerator writing goldens for scenarios the verifier never checks, or the
// reverse. Auditing four implementations for agreement forever is strictly
// worse than having one.
//
// Dependency-free on purpose: `node:fs/promises` and `node:path` and nothing
// else. A script run through tsx and a test run through vitest both import it,
// and pulling the harness in here would drag the whole fixture runtime into a
// module whose entire job is three stat calls.
//
// =============================================================================
// The eligibility contract
// =============================================================================
//
// A scenario is a REAL directory, directly under the root, containing a REAL
// `setup.json`. `lstat` rather than `stat` at both levels, so a symlinked
// directory and a symlinked `setup.json` are both excluded: the harness
// downstream resolves paths relative to the fixture dir, and a symlink makes
// "the fixture dir" two different places.
//
// Returned sorted by name, because readdir order differs across macOS, Linux
// and Windows and every consumer needs a deterministic sequence.
//
// =============================================================================
// What CHANGED when the copies were replaced (M 0.9.0 step 15 slice 5)
// =============================================================================
//
// All four copies swallowed every error from both `lstat` calls as "not a
// scenario":
//
//     try { ... } catch { continue; }
//
// So an EACCES on a fixture directory, or an EIO reading its `setup.json`,
// silently removed that fixture from the golden suite AND the suite stayed
// green. A passing run that quietly covers less than it claims is the one
// outcome this whole suite exists to rule out, so the swallow is a defect
// rather than leniency.
//
// Now exactly one absence is legitimate, and it is narrow: ENOENT from
// `lstat(<dir>/setup.json)`, which is a directory under the root that is not a
// scenario at all. `tests/fixtures/` holds three of them today, the `init`
// target trees, which carry no `setup.json` by design.
//
// Everything else propagates:
//
//   - any other error on `lstat(<dir>/setup.json)`, EACCES included;
//   - ANY error on `lstat(<dir>)`, ENOENT included, because readdir just
//     listed it and an entry that vanished in between means the tree is being
//     mutated underneath the run;
//   - a `setup.json` that exists and is not a regular file, which now THROWS
//     where the copies skipped. A symlinked `setup.json` is a defect to name,
//     not a directory to pass over in silence.
//
// A missing ROOT still returns `[]` rather than throwing. Both golden suites
// depend on that: `tests/fixtures-rollback/` legitimately did not exist while
// M D step 8 was in progress, and each consumer asserts its own non-emptiness
// afterwards, which is where that belongs. The census asserts it too, because
// full coverage of an empty set is the failure a census is likeliest to hide.

import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/** One fixture scenario: its directory name, and the absolute path to it. */
export interface FixtureScenario {
  /** The directory name, e.g. `session-budget-expanded`. */
  readonly name: string;
  /** The absolute path to the scenario directory. */
  readonly dir: string;
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Every fixture scenario directly under `root`, sorted by name.
 *
 * See this module's header for the eligibility contract and for which failures
 * propagate. The short version: only a missing `setup.json` is a legitimate
 * reason to pass over a directory.
 *
 * @param root Absolute path to a fixtures root, e.g. `tests/fixtures`.
 */
export async function discoverFixtureScenarios(root: string): Promise<readonly FixtureScenario[]> {
  let entries: readonly string[];
  try {
    entries = await readdir(root);
  } catch (err) {
    // A root that does not exist yet is not an error; see the header.
    if (errorCode(err) === "ENOENT") return [];
    throw err;
  }

  const scenarios: FixtureScenario[] = [];
  for (const name of entries) {
    const dir = join(root, name);

    // No try/catch: readdir listed this entry, so any failure here is real.
    const entryStat = await lstat(dir);
    if (!entryStat.isDirectory()) continue;

    const setupPath = join(dir, "setup.json");
    let setupStat: Awaited<ReturnType<typeof lstat>>;
    try {
      setupStat = await lstat(setupPath);
    } catch (err) {
      // The ONE legitimate absence: a directory that is not a scenario.
      if (errorCode(err) === "ENOENT") continue;
      throw err;
    }
    if (!setupStat.isFile()) {
      throw new Error(
        `${setupPath} exists but is not a regular file. A fixture's setup.json ` +
          `must be a real file: a symlink or a directory here makes the scenario ` +
          `path ambiguous for every consumer of this fixture.`,
      );
    }

    scenarios.push({ name, dir });
  }

  scenarios.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return scenarios;
}
