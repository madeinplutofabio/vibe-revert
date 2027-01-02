// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The fixture harness's pre-waiver exit-code gate actually fires.
//
// M 0.9.0 step 15, closing the one capability whose behavioural evidence the
// step-15 traceability audit could not find.
//
// =============================================================================
// Why this is not redundant with the capability tests
// =============================================================================
//
// `fixture-harness-capabilities.test.ts` proves the VALIDATOR: that
// `expected_first_check_exit_code` is required alongside `groups_by_path`, and
// that exit 1 is refused as never a valid expectation. Those are claims about
// parsing a declaration.
//
// The gate that CONSUMES it lives in the fixture runner, and every existing
// test drives it with a value that matches. So if the runner silently stopped
// reading the field, nothing would fail: the waiver fixture could drift to a
// first check that exits 0, meaning no violation was ever found, and the golden
// would still compare equal. The fixture would then pin a waiver that waives
// nothing, while reading exactly as it does today.
//
// That is the shape of the `0.8.0-beta.2` defect, one level down: a consumer
// proven against an artifact nothing held to the producer's behaviour. Here it
// would sit in the test infrastructure, which is worse in one specific way,
// because the suite is what the product's claims rest on.
//
// =============================================================================
// No seventh fixture
// =============================================================================
//
// The scenario is the SHIPPED `session-waiver-cleared`, copied into a temporary
// directory with one field changed. Authoring a new fixture for this would add
// a scenario nobody maintains; mutating the real one in place would leave the
// suite broken if this test failed halfway.

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  BEFORE_ALL_TIMEOUT_MS,
  CLI_BIN_ABS_PATH,
  ensureCliBuilt,
} from "../../../tests/fixtures/cli-build.js";
import { runFixture } from "../../../tests/fixtures/harness.js";

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "..", "..", "..");
const SOURCE_FIXTURE = join(REPO_ROOT, "tests", "fixtures", "session-waiver-cleared");

/** One CLI journey, same order of magnitude as a report fixture. */
const TIMEOUT_MS = 90_000;

let workDir: string | undefined;

beforeAll(async () => {
  await ensureCliBuilt();
}, BEFORE_ALL_TIMEOUT_MS);

afterEach(async () => {
  if (workDir !== undefined) {
    await rm(workDir, { recursive: true, force: true });
    workDir = undefined;
  }
});

/** The shipped fixture, copied out and given a deliberately wrong expectation. */
async function fixtureWithExpectedExitCode(expected: 0 | 2): Promise<string> {
  workDir = await mkdtemp(join(tmpdir(), "viberevert-waivergate-"));
  const copied = join(workDir, "session-waiver-cleared");
  await cp(SOURCE_FIXTURE, copied, { recursive: true });

  const setupPath = join(copied, "setup.json");
  const setup = JSON.parse(await readFile(setupPath, "utf8")) as {
    session?: { waiver?: { expected_first_check_exit_code?: number } };
  };
  const waiver = setup.session?.waiver;
  if (waiver === undefined) {
    throw new Error("the source fixture no longer declares session.waiver");
  }
  // The control for this whole test: the shipped value must be the OTHER one,
  // or the mutation below would not be a mutation.
  expect(waiver.expected_first_check_exit_code).toBe(expected === 0 ? 2 : 0);
  waiver.expected_first_check_exit_code = expected;
  await writeFile(setupPath, `${JSON.stringify(setup, null, 2)}\n`, "utf8");
  return copied;
}

describe("the pre-waiver exit-code gate", () => {
  it(
    "fails the fixture when the first check does not exit as declared",
    async () => {
      // The shipped fixture declares 0: its scope is crossed but no project
      // policy is configured, so `check` finds the violation candidate the
      // waiver clears and still exits 0. Declaring 2 asserts a failing exit
      // that does not happen, and the gate has to say so.
      const fixtureDir = await fixtureWithExpectedExitCode(2);

      const failure = await runFixture({
        fixtureDir,
        cliBinAbsPath: CLI_BIN_ABS_PATH,
        mode: "verify",
      }).then(
        () => null,
        (err: unknown) => err,
      );

      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      // It names the mismatch in both directions, so a reader knows which way
      // round it was, and it names the command, so they can reproduce it.
      expect(message).toContain("(pre-waiver)");
      expect(message).toContain("exited 0");
      expect(message).toContain("expected 2");
      expect(message).toContain("check");
    },
    TIMEOUT_MS,
  );
});
