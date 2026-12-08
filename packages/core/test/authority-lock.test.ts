// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: the authority capability.
//
// The tests that matter here are the BYPASS tests. A capability that only
// checks liveness on entry is defeated by a promise nobody awaits, so the
// unawaited-append case and the two-concurrent-appends case are the reason this
// file exists; the forgery cases are the easy half.

import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AuthorityLockNotHeldError,
  AuthorityLockRegistrationClosedError,
  type AuthorityLockToken,
  DetachedAuthorityAppendFailedError,
  runUnderAuthorityLock,
  START_LOCK_REL,
  withAuthorityLock,
} from "../src/index.js";

let workDir: string;

const OPTS = (repoRoot: string) => ({
  repoRoot,
  command: "viberevert test",
  startedAt: "2026-12-08T10:00:00Z",
  pid: 4242,
  host: "test-host",
});

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "vr-authority-lock-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function lockExists(repoRoot: string): Promise<boolean> {
  try {
    await access(join(repoRoot, START_LOCK_REL));
    return true;
  } catch {
    return false;
  }
}

describe("the token cannot be forged or reused", () => {
  it("refuses an object that merely has the right shape", async () => {
    // The brand lives in module-private state, so a structurally identical
    // object is not in it and there is no exported way to put one there.
    const forged = { repoRoot: workDir } as AuthorityLockToken;
    expect(() => runUnderAuthorityLock(forged, workDir, async () => 1)).toThrow(
      AuthorityLockNotHeldError,
    );
  });

  it("refuses a token that escaped the callback", async () => {
    let escaped: AuthorityLockToken | undefined;
    await withAuthorityLock(OPTS(workDir), async (token) => {
      escaped = token;
    });
    expect(escaped).toBeDefined();
    expect(() =>
      runUnderAuthorityLock(escaped as AuthorityLockToken, workDir, async () => 1),
    ).toThrow(AuthorityLockNotHeldError);
  });

  it("refuses a token bound to a different repository", async () => {
    const other = await mkdtemp(join(tmpdir(), "vr-other-"));
    try {
      await withAuthorityLock(OPTS(workDir), async (token) => {
        expect(() => runUnderAuthorityLock(token, other, async () => 1)).toThrow(
          AuthorityLockNotHeldError,
        );
      });
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("releases the filesystem lock afterwards", async () => {
    await withAuthorityLock(OPTS(workDir), async () => {
      expect(await lockExists(workDir)).toBe(true);
    });
    expect(await lockExists(workDir)).toBe(false);
  });
});

describe("registered operations cannot outlive the lock", () => {
  it("drains an UNAWAITED operation before releasing the lock", async () => {
    // THE BYPASS. A check-on-entry design validates the token, reaches its
    // first await, and the callback returns and removes the lock directory
    // while the operation is still running.
    let sawLock: boolean | undefined;
    let finished = false;

    await withAuthorityLock(OPTS(workDir), async (token) => {
      void runUnderAuthorityLock(token, workDir, async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        sawLock = await lockExists(workDir);
        finished = true;
      });
      // The callback returns IMMEDIATELY, without awaiting the append.
    });

    expect(finished).toBe(true);
    expect(sawLock).toBe(true);
    expect(await lockExists(workDir)).toBe(false);
  });

  it("serializes two concurrently launched operations", async () => {
    // Both must run inside the lock, and neither may observe the other's
    // half-finished state. A shared counter stands in for sequence allocation:
    // interleaved reads of one head are exactly how two appends claim one
    // sequence.
    const order: string[] = [];
    let shared = 0;
    const claimed: number[] = [];

    await withAuthorityLock(OPTS(workDir), async (token) => {
      const a = runUnderAuthorityLock(token, workDir, async () => {
        order.push("a:start");
        const read = shared;
        await new Promise((resolve) => setTimeout(resolve, 15));
        shared = read + 1;
        claimed.push(shared);
        order.push("a:end");
      });
      const b = runUnderAuthorityLock(token, workDir, async () => {
        order.push("b:start");
        const read = shared;
        await new Promise((resolve) => setTimeout(resolve, 1));
        shared = read + 1;
        claimed.push(shared);
        order.push("b:end");
      });
      await Promise.all([a, b]);
    });

    // Strictly sequential: no "b:start" before "a:end".
    expect(order).toEqual(["a:start", "a:end", "b:start", "b:end"]);
    // And distinct claims, which is the property sequence allocation needs.
    expect(claimed).toEqual([1, 2]);
  });

  it("refuses an operation that registers AFTER the callback returned", async () => {
    let late: ((token: AuthorityLockToken) => void) | undefined;
    const captured: AuthorityLockToken[] = [];
    await withAuthorityLock(OPTS(workDir), async (token) => {
      captured.push(token);
      late = () => {
        runUnderAuthorityLock(token, workDir, async () => 1);
      };
    });
    expect(late).toBeDefined();
    // Revoked first, so this reports the stronger of the two conditions. Either
    // refusal is correct; what must not happen is the operation running.
    expect(() => (late as () => void)()).toThrow(AuthorityLockNotHeldError);
  });

  it("drains on the FAILURE path too, without masking the callback's error", async () => {
    // Without this the bypass survives in a throwing callback: the same voided
    // append, and a lock released by the error path instead of the happy one.
    let sawLock: boolean | undefined;
    let finished = false;

    await expect(
      withAuthorityLock(OPTS(workDir), async (token) => {
        void runUnderAuthorityLock(token, workDir, async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          sawLock = await lockExists(workDir);
          finished = true;
        });
        throw new Error("the callback itself failed");
      }),
    ).rejects.toThrow("the callback itself failed");

    expect(finished).toBe(true);
    expect(sawLock).toBe(true);
    expect(await lockExists(workDir)).toBe(false);
  });

  it("surfaces a DETACHED failure rather than losing it", async () => {
    // The caller voided the promise, so nobody is watching it. A silently lost
    // authority append would be worse than the bypass it came from.
    await expect(
      withAuthorityLock(OPTS(workDir), async (token) => {
        void runUnderAuthorityLock(token, workDir, async () => {
          throw new Error("append blew up");
        });
      }),
    ).rejects.toThrow(DetachedAuthorityAppendFailedError);
  });

  it("does NOT report a failure the caller handled as detached", async () => {
    const result = await withAuthorityLock(OPTS(workDir), async (token) => {
      try {
        await runUnderAuthorityLock(token, workDir, async () => {
          throw new Error("handled");
        });
      } catch {
        return "caught";
      }
      return "not reached";
    });
    expect(result).toBe("caught");
  });
});

describe("the lock is the session-lifecycle lock", () => {
  it("uses start.lock, not a second lock of its own", async () => {
    await withAuthorityLock(OPTS(workDir), async () => {
      expect(await lockExists(workDir)).toBe(true);
    });
  });

  it("self-refuses when nested rather than deadlocking", async () => {
    // `withExclusiveLock` does not block, so a nested acquisition fails fast.
    // The rule is still never to nest: a self-refusal is a confusing way to
    // learn that two locks are the same lock.
    await expect(
      withAuthorityLock(OPTS(workDir), async () => {
        await withAuthorityLock(OPTS(workDir), async () => 1);
      }),
    ).rejects.toThrow(/holding lock/);
  });

  it("does not leak the registration-closed error type out of its own module", () => {
    // Exported so a caller can distinguish it; asserted so the export is real
    // rather than assumed by the tests above.
    expect(new AuthorityLockRegistrationClosedError().name).toBe(
      "AuthorityLockRegistrationClosedError",
    );
  });
});
