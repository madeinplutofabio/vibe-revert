// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 5: the read-back seam is not reachable from outside this
// package.
//
// `startSessionWithIo` takes the filesystem reader the verification gates use.
// Exported, that would be a verification BYPASS rather than a test seam: a
// caller could return bytes matching what was intended while the disk held
// something else, and both gates would approve it.
//
// Two assertions, and the SECOND is what makes the first mean anything. A name
// missing from the barrel is only unreachable if the package has no other
// entry point, so the `exports` map is pinned too. Without that, a consumer
// could deep-import `@viberevert/core/dist/session.js` and route around the
// barrel entirely.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import * as barrel from "../src/index.js";
import * as sessionModule from "../src/session.js";
import * as verificationModule from "../src/session-record-verification.js";

const PACKAGE_JSON = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as {
  readonly main?: string;
  readonly types?: string;
  readonly exports?: Record<string, unknown>;
};

const SEAM_NAMES = [
  "startSessionWithIo",
  "realSessionRecordIo",
  "verifySessionRecord",
  "verifyActiveLockRecord",
  "identifyActiveLockBytes",
  "RECORD_VERIFICATION_FAILURES",
] as const;

describe("the seam exists, so this test is not vacuous", () => {
  it("is reachable from inside the package", () => {
    // If these moved or were renamed, the absence assertions below would pass
    // for the wrong reason.
    expect(typeof sessionModule.startSessionWithIo).toBe("function");
    expect(typeof verificationModule.verifySessionRecord).toBe("function");
    expect(typeof verificationModule.verifyActiveLockRecord).toBe("function");
    expect(typeof verificationModule.identifyActiveLockBytes).toBe("function");
    expect(typeof verificationModule.realSessionRecordIo.readFileBytes).toBe("function");
  });
});

describe("the seam is absent from the public barrel", () => {
  it.each(SEAM_NAMES)("does not export %s", (name) => {
    expect(Object.keys(barrel)).not.toContain(name);
  });

  it("still exports the public entry point and its typed failures", () => {
    expect(typeof barrel.startSession).toBe("function");
    expect(typeof barrel.SessionRecordVerificationFailedError).toBe("function");
    expect(typeof barrel.ActiveSessionLockVerificationFailedError).toBe("function");
  });
});

describe("the package has exactly one entry point", () => {
  it("declares only the '.' export", () => {
    // The assertion that makes the barrel check meaningful: with a wildcard or
    // a second subpath, the seam would be importable despite being off the
    // barrel.
    expect(PACKAGE_JSON.exports).toBeDefined();
    expect(Object.keys(PACKAGE_JSON.exports ?? {})).toEqual(["."]);
  });

  it("points that export at the barrel, not at a module path", () => {
    expect(PACKAGE_JSON.exports?.["."]).toEqual({
      types: "./dist/index.d.ts",
      import: "./dist/index.js",
    });
    expect(PACKAGE_JSON.main).toBe("./dist/index.js");
  });
});
