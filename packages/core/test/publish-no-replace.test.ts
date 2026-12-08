// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: `publishFileNoReplace`.
//
// The interesting assertions are about CRASH STATES rather than the happy path:
// what is on disk when verification fails, and what the result says when the
// link succeeded but the cleanup did not. The second one matters because
// reporting a published record as unpublished would make a caller retry, and on
// an append-only chain a retry claims the next sequence for a duplicate.

import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishFileNoReplace } from "../src/atomic.js";

// Only `unlink` is ever overridden, and only by the cleanup-failure test. Every
// other call delegates to the real implementation, the same discipline
// `locks.test.ts` follows for `rm`.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});

let workDir: string;
let realUnlink: typeof unlink;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "vr-publish-"));
  realUnlink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"))
    .unlink;
  vi.mocked(unlink).mockImplementation(realUnlink);
});

afterEach(async () => {
  vi.mocked(unlink).mockImplementation(realUnlink);
  await rm(workDir, { recursive: true, force: true });
});

const target = () => join(workDir, "0001.json");

describe("the happy path", () => {
  it("publishes the bytes and removes the temporary name", async () => {
    const result = await publishFileNoReplace(target(), "hello\n", async () => {});
    expect(result.cleanup).toBe("complete");
    expect(await readFile(target(), "utf8")).toBe("hello\n");
    expect(await readdir(workDir)).toEqual(["0001.json"]);
  });

  it("hands the UNPUBLISHED path to verify, and the destination does not exist yet", async () => {
    let seenTemp: string | undefined;
    let destinationExisted = true;
    await publishFileNoReplace(target(), "hello\n", async (tempPath) => {
      seenTemp = tempPath;
      destinationExisted = (await readdir(workDir)).includes("0001.json");
      // The unpublished candidate is readable, which is what lets a caller
      // compare bytes and re-parse before anything becomes visible.
      expect(await readFile(tempPath, "utf8")).toBe("hello\n");
    });
    expect(seenTemp).toBeDefined();
    expect(destinationExisted).toBe(false);
  });
});

describe("verification failure publishes nothing", () => {
  it("leaves no destination and removes the temporary name", async () => {
    await expect(
      publishFileNoReplace(target(), "hello\n", async () => {
        throw new Error("read-back mismatch");
      }),
    ).rejects.toThrow("read-back mismatch");
    expect(await readdir(workDir)).toEqual([]);
  });

  it("propagates the verification error rather than a cleanup one", async () => {
    vi.mocked(unlink).mockRejectedValueOnce(new Error("cleanup also failed"));
    await expect(
      publishFileNoReplace(target(), "hello\n", async () => {
        throw new Error("read-back mismatch");
      }),
    ).rejects.toThrow("read-back mismatch");
    // Nothing published, and the leftover temp is inert by name.
    expect((await readdir(workDir)).filter((e) => !e.includes(".tmp."))).toEqual([]);
  });
});

describe("no-replace", () => {
  it("refuses an existing destination instead of overwriting it", async () => {
    await writeFile(target(), "original\n");
    await expect(publishFileNoReplace(target(), "new\n", async () => {})).rejects.toMatchObject({
      code: "EEXIST",
    });
    // The point of the whole helper: a rename would have replaced this.
    expect(await readFile(target(), "utf8")).toBe("original\n");
  });

  it("refuses when the destination is a directory", async () => {
    await mkdir(target(), { recursive: true });
    await expect(publishFileNoReplace(target(), "new\n", async () => {})).rejects.toThrow();
  });
});

describe("cleanup failure is not a publication failure", () => {
  it("reports published with incomplete cleanup, and names the leftover", async () => {
    vi.mocked(unlink).mockRejectedValueOnce(new Error("EPERM, operation not permitted"));
    const result = await publishFileNoReplace(target(), "hello\n", async () => {});

    // PUBLISHED. Calling this a failure would make a caller retry a
    // publication that already happened.
    expect(result.cleanup).toBe("incomplete");
    expect(result.tempPath).toContain(".tmp.");
    expect(await readFile(target(), "utf8")).toBe("hello\n");

    // And the leftover is really there, which is what the warning names.
    const entries = await readdir(workDir);
    expect(entries).toContain("0001.json");
    expect(entries.some((e) => e.includes(".tmp."))).toBe(true);
  });
});
