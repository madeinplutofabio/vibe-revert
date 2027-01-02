// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: `publishFileNoReplace`.
//
// The interesting assertions are about CRASH STATES rather than the happy path:
// what is on disk when verification fails, and what the result says when the
// link succeeded but the cleanup did not. The second one matters because
// reporting a published record as unpublished would make a caller retry, and on
// an append-only chain a retry claims the next sequence for a duplicate.
//
// M 0.9.0 step 15 adds the STAGE to every failure. A caller deciding what to
// tell a user needs to know where publication stopped, and the pre-link stages
// are the only ones that can honestly claim nothing was published: a rejected
// `link(2)` does NOT prove the link was not created, because a server can
// create it and lose the acknowledgement. Knowing where an operation failed is
// not the same as knowing what it accomplished.
//
// It also draws the line this file mostly exists to hold: a RECOGNIZED failure
// earns a stage, and an unexpected exception does not. A `TypeError` from a
// defective verifier must arrive as a `TypeError`, because presenting a bug as
// a routine operational refusal sends an operator hunting a disk problem that
// was never there, and tells them an outcome nobody established.

import { link, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PublicationFailure, publishFileNoReplace, VerificationRejected } from "../src/atomic.js";

// Only `unlink` and `link` are ever overridden, and only by the tests that need
// a fault that cannot be provoked for real. Every other call delegates to the
// real implementation, the same discipline `locks.test.ts` follows for `rm`.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, unlink: vi.fn(actual.unlink), link: vi.fn(actual.link) };
});

let workDir: string;
let realUnlink: typeof unlink;
let realLink: typeof link;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "vr-publish-"));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  realUnlink = actual.unlink;
  realLink = actual.link;
  vi.mocked(unlink).mockImplementation(realUnlink);
  vi.mocked(link).mockImplementation(realLink);
});

afterEach(async () => {
  vi.mocked(unlink).mockImplementation(realUnlink);
  vi.mocked(link).mockImplementation(realLink);
  await rm(workDir, { recursive: true, force: true });
});

/** Temps are inert by name, so "nothing published" is about the record only. */
const publishedEntries = async (): Promise<readonly string[]> =>
  (await readdir(workDir)).filter((entry) => !entry.includes(".tmp."));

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
  it("leaves no destination, removes the temp, and keeps the rejection by identity", async () => {
    const planted = new VerificationRejected("read-back mismatch");
    const failure = await publishFileNoReplace(target(), "hello\n", async () => {
      throw planted;
    }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PublicationFailure);
    expect((failure as PublicationFailure).stage).toBe("verification_rejected");
    // By IDENTITY, not by shape: the caller's own diagnosis reaches the operator
    // intact rather than being paraphrased into a stage.
    expect((failure as Error).cause).toBe(planted);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("propagates the verification error rather than a cleanup one", async () => {
    vi.mocked(unlink).mockRejectedValueOnce(new Error("cleanup also failed"));
    const planted = new VerificationRejected("read-back mismatch");
    const failure = await publishFileNoReplace(target(), "hello\n", async () => {
      throw planted;
    }).catch((err: unknown) => err);
    // The VERIFICATION error is the cause, not the cleanup one.
    expect((failure as Error).cause).toBe(planted);
    // Nothing published, and the leftover temp is inert by name.
    expect(await publishedEntries()).toEqual([]);
  });

  it("separates a read-back I/O failure from a verdict on the candidate", async () => {
    // A REAL errno failure, not a hand-made lookalike: reading a directory is
    // the closest honest stand-in for the EIO or EACCES a read-back can hit, and
    // it proves the recognizer accepts what Node actually throws.
    let planted: unknown;
    const failure = await publishFileNoReplace(target(), "hello\n", async () => {
      planted = await readFile(workDir).catch((err: unknown) => err);
      throw planted;
    }).catch((err: unknown) => err);

    expect(planted).toMatchObject({ code: "EISDIR" });
    expect(failure).toBeInstanceOf(PublicationFailure);
    // NOT `verification_rejected`. The bytes were never judged, so calling this
    // a rejection would assert the record is wrong on no evidence at all.
    expect((failure as PublicationFailure).stage).toBe("verification_io");
    expect((failure as Error).cause).toBe(planted);
    expect(await publishedEntries()).toEqual([]);
  });
});

describe("an unexpected exception is not a publication failure", () => {
  it("propagates a verifier TypeError by identity", async () => {
    const planted = new TypeError("cannot read properties of undefined");
    const thrown = await publishFileNoReplace(target(), "hello\n", async () => {
      throw planted;
    }).catch((err: unknown) => err);

    // Identity, and explicitly NOT wrapped: a caller that sees a
    // `PublicationFailure` here would offer recovery advice for a bug.
    expect(thrown).toBe(planted);
    expect(thrown).not.toBeInstanceOf(PublicationFailure);
    expect(await publishedEntries()).toEqual([]);
  });

  it("still cleans up the temporary file when the verifier throws unexpectedly", async () => {
    // Classification must not change what is left on disk. The candidate is
    // unpublished either way, so it goes, defect or no defect.
    await publishFileNoReplace(target(), "hello\n", async () => {
      throw new TypeError("cannot read properties of undefined");
    }).catch(() => {});
    expect(await readdir(workDir)).toEqual([]);
  });

  it("propagates an argument rejection from the temp write, and never verifies", async () => {
    // Node validates arguments BEFORE the syscall, so this is the realistic
    // shape of a defect at that site. Node constructs the error, so it is
    // matched by type and code rather than by identity.
    let verified = false;
    const thrown = await publishFileNoReplace(target(), 42 as unknown as string, async () => {
      verified = true;
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown).not.toBeInstanceOf(PublicationFailure);
    expect(thrown).toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
    expect(verified).toBe(false);
    expect(await publishedEntries()).toEqual([]);
  });

  it("propagates an unexpected exception from the link by identity", async () => {
    // The one fault that cannot be provoked for real: `link` either works or
    // returns an errno. A defect there must not borrow the INDETERMINATE stage,
    // which would tell an operator the record may have been published.
    const planted = new TypeError("link received an invalid argument");
    vi.mocked(link).mockRejectedValueOnce(planted);
    const thrown = await publishFileNoReplace(target(), "hello\n", async () => {}).catch(
      (err: unknown) => err,
    );

    expect(thrown).toBe(planted);
    expect(thrown).not.toBeInstanceOf(PublicationFailure);
    expect(await publishedEntries()).toEqual([]);
  });
});

describe("no-replace", () => {
  it("refuses an existing destination instead of overwriting it", async () => {
    await writeFile(target(), "original\n");
    const failure = await publishFileNoReplace(target(), "new\n", async () => {}).catch(
      (err: unknown) => err,
    );
    // EEXIST is preserved as the CAUSE, and the stage is `publication`, which is
    // INDETERMINATE by construction: here the original bytes prove nothing was
    // replaced, but the stage cannot promise that in general.
    expect(failure).toBeInstanceOf(PublicationFailure);
    expect((failure as PublicationFailure).stage).toBe("publication");
    expect((failure as Error).cause).toMatchObject({ code: "EEXIST" });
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

describe("the stage a caller may rely on", () => {
  it("stages a temp-write failure, which is definite about the destination", async () => {
    // Here the `wx` write cannot even start. In general a temp write can fail
    // AFTER creating the file or writing some bytes, so the guarantee is
    // narrower than "nothing happened": preparation failed before publication,
    // and no destination link was attempted.
    const failure = await publishFileNoReplace(
      join(workDir, "missing-dir", "0001.json"),
      "hello\n",
      async () => {},
    ).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PublicationFailure);
    expect((failure as PublicationFailure).stage).toBe("temp_write");
  });

  it("names the destination, so a caller can report WHICH record", async () => {
    await writeFile(target(), "original\n");
    const failure = await publishFileNoReplace(target(), "new\n", async () => {}).catch(
      (err: unknown) => err,
    );
    expect((failure as PublicationFailure).targetPath).toBe(target());
  });
});
