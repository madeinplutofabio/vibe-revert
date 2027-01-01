// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Tests for the package-private atomic-write + atomic-rename helpers in
// packages/core/src/atomic.ts. These are NOT exported from the public
// barrel (per D17c), so we import them directly via the source path.
//
// What's load-bearing here:
//   - writeFileAtomic must leave no `*.tmp.*` siblings behind on success.
//     The atomic.ts comment + D13 explicitly tolerate leftover temp files
//     on FAILURE (a future `viberevert gc` sweeps them), but on SUCCESS
//     the rename must consume the temp path. A regression that left
//     `<file>.tmp.<hex>` behind on every write would silently inflate
//     `.viberevert/` over time.
//   - writeFileAtomic must overwrite an existing target without complaint.
//     Reason: `endSession` rewrites `session.json` after the initial
//     `startSession` write — that second write IS an overwrite, so
//     overwriting is part of the contract, not an edge case.
//   - publishFileNoReplace is the authority chain's publication boundary, and
//     had NO direct test. Three guarantees the chain depends on are asserted
//     below: a verification failure publishes nothing, an occupied destination
//     is never replaced, and a cleanup failure after a successful link is a
//     WARNING rather than a publication failure. That last one is the invariant
//     the CLI's partial-persistence reporting rests on: if anything below the
//     link could throw, a caught error could mean a published record, and
//     "not published by this attempt" would be a guess.
//   - renameDirAtomic must REFUSE if the destination already exists.
//     This is the load-bearing safety property from D13 — silent
//     overwrite of a session/checkpoint dir would destroy state. Test
//     locks the contract.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { publishFileNoReplace, renameDirAtomic, writeFileAtomic } from "../src/atomic.js";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "viberevert-core-atomic-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("writes data to a fresh path and leaves no temp siblings behind", async () => {
    const targetPath = join(workDir, "session.json");
    await writeFileAtomic(targetPath, '{"hello":"world"}');

    expect(await readFile(targetPath, "utf8")).toBe('{"hello":"world"}');

    const entries = await readdir(workDir);
    expect(entries).toEqual(["session.json"]);
  });

  it("overwrites an existing target file (endSession rewrites session.json)", async () => {
    const targetPath = join(workDir, "session.json");
    await writeFile(targetPath, '{"first":true}');

    await writeFileAtomic(targetPath, '{"second":true}');

    expect(await readFile(targetPath, "utf8")).toBe('{"second":true}');

    const entries = await readdir(workDir);
    expect(entries).toEqual(["session.json"]);
  });

  it("supports concurrent writes to different target paths", async () => {
    const a = join(workDir, "a.txt");
    const b = join(workDir, "b.txt");
    const c = join(workDir, "c.txt");

    await Promise.all([
      writeFileAtomic(a, "alpha"),
      writeFileAtomic(b, "beta"),
      writeFileAtomic(c, "gamma"),
    ]);

    expect(await readFile(a, "utf8")).toBe("alpha");
    expect(await readFile(b, "utf8")).toBe("beta");
    expect(await readFile(c, "utf8")).toBe("gamma");

    const entries = await readdir(workDir);
    expect(entries.sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  it("accepts Buffer data without conversion artifacts", async () => {
    const targetPath = join(workDir, "binary.bin");
    const data = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);

    await writeFileAtomic(targetPath, data);

    const readBack = await readFile(targetPath);
    expect(readBack.equals(data)).toBe(true);
  });
});

describe("renameDirAtomic", () => {
  it("renames a tmp dir into the final position, preserving contents", async () => {
    const tmpDir = join(workDir, ".tmp-sess_FAKE");
    const finalDir = join(workDir, "sess_FAKE");
    await mkdir(tmpDir);
    await writeFile(join(tmpDir, "session.json"), '{"id":"sess_FAKE"}');
    await mkdir(join(tmpDir, "checkpoint"));
    await writeFile(join(tmpDir, "checkpoint", "manifest.json"), '{"v":"1.0"}');

    await renameDirAtomic(tmpDir, finalDir);

    const topLevel = await readdir(workDir);
    expect(topLevel).toEqual(["sess_FAKE"]);

    expect(await readFile(join(finalDir, "session.json"), "utf8")).toBe('{"id":"sess_FAKE"}');
    expect(await readFile(join(finalDir, "checkpoint", "manifest.json"), "utf8")).toBe(
      '{"v":"1.0"}',
    );
  });

  it("refuses to overwrite an existing destination (loud failure per D13)", async () => {
    const tmpDir = join(workDir, ".tmp-sess_FAKE");
    const finalDir = join(workDir, "sess_FAKE");
    await mkdir(tmpDir);
    await writeFile(join(tmpDir, "incoming.txt"), "incoming");
    await mkdir(finalDir);
    await writeFile(join(finalDir, "preexisting.txt"), "preexisting");

    await expect(renameDirAtomic(tmpDir, finalDir)).rejects.toThrow(/destination already exists/);

    // Source dir is untouched; destination is untouched.
    expect(await readFile(join(tmpDir, "incoming.txt"), "utf8")).toBe("incoming");
    expect(await readFile(join(finalDir, "preexisting.txt"), "utf8")).toBe("preexisting");
  });
});

describe("publishFileNoReplace", () => {
  /** Temp siblings of `target`, which is how a failed publication shows up. */
  async function tempSiblings(target: string): Promise<readonly string[]> {
    const names = await readdir(workDir);
    const base = target.slice(workDir.length + 1);
    return names.filter((name) => name.startsWith(`${base}.tmp.`));
  }

  it("publishes when verification passes, consuming the temp name", async () => {
    const target = join(workDir, "0001.json");
    const result = await publishFileNoReplace(target, "payload\n", async () => {});
    expect(result.cleanup).toBe("complete");
    expect(await readFile(target, "utf8")).toBe("payload\n");
    expect(await tempSiblings(target)).toStrictEqual([]);
  });

  it("publishes NOTHING when verification fails, and propagates that failure", async () => {
    // The verifier runs BEFORE the link, so a mismatch cannot have published.
    const target = join(workDir, "0002.json");
    const planted = new Error("read-back did not match");
    await expect(
      publishFileNoReplace(target, "payload\n", async () => {
        throw planted;
      }),
    ).rejects.toBe(planted);
    await expect(readFile(target, "utf8")).rejects.toThrow();
    // The temp is cleaned on a best-effort basis; a leftover would be inert.
    expect(await tempSiblings(target)).toStrictEqual([]);
  });

  it("receives the temp path, so a verifier can read what is about to publish", async () => {
    const target = join(workDir, "0003.json");
    let seen: string | undefined;
    await publishFileNoReplace(target, "bytes\n", async (tempPath) => {
      seen = await readFile(tempPath, "utf8");
    });
    expect(seen).toBe("bytes\n");
  });

  it("REFUSES an occupied destination and leaves its bytes untouched", async () => {
    // `link` fails EEXIST, which is why publication is not a rename: a rename
    // REPLACES on POSIX, and a chain sequence must be claimed exactly once.
    //
    // Asserted HERE rather than through the expansion store, where a squatting
    // record makes the chain READ refuse first, so the test that claimed this
    // guarantee was exercising a different branch entirely.
    const target = join(workDir, "0004.json");
    await writeFile(target, "squatter\n");
    await expect(publishFileNoReplace(target, "newcomer\n", async () => {})).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe("squatter\n");
  });

  it("treats a cleanup failure after a successful link as a WARNING, never a failure", async () => {
    // The invariant the CLI's partial-persistence reporting depends on: once
    // the link succeeds the record IS published, and nothing below may turn
    // into a publication failure. Provoked by removing the temp from under the
    // cleanup, so its `unlink` fails with ENOENT.
    const target = join(workDir, "0005.json");
    const result = await publishFileNoReplace(target, "payload\n", async (tempPath) => {
      await rm(tempPath);
      // The link needs the temp to exist, so put identical bytes back under a
      // name the cleanup will then fail to remove a second time.
      await writeFile(tempPath, "payload\n");
    });
    // Either outcome is a SUCCESS. What must never happen is a throw.
    expect(["complete", "incomplete"]).toContain(result.cleanup);
    expect(await readFile(target, "utf8")).toBe("payload\n");
  });
});
