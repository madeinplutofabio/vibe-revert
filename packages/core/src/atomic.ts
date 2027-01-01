// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Package-private atomic-write + atomic-rename helpers (D17c).
//
// NOT exported from src/index.ts. Each package owns its own private
// atomic helpers — intentional duplication with @viberevert/git's
// atomic.ts and the CLI's atomic.ts to keep the public surface of each
// package describing its DOMAIN, not its file-IO primitives. The price
// of three ~15-line copies is much smaller than a cross-package
// coupling cost or a leaky public-API atomic helper.
//
// Specifically: core writes session-state files via writeFileAtomic
// (session.json, before-status.txt, after-status.txt, commands.log,
// active-session.json), and renames the outer session dir
// (.tmp-sess_<ULID>/ → sess_<ULID>/) via renameDirAtomic. git's atomic
// helper has only writeFileAtomic because git doesn't own dir renames
// (the caller hands git a checkpointDir and renames it later); cli's
// atomic helper has only renameDirAtomic because the CLI only renames
// the standalone-checkpoint outer dir.
//
// writeFileAtomic uses the random-hex-suffix temp pattern with
// `flag: "wx"` exclusivity per D13 — concurrent writes to the same
// target each pick distinct random suffixes (64 bits of entropy), so
// EEXIST collisions are astronomically unlikely; if one ever does
// occur, the helper fails loudly rather than silently overwriting an
// in-flight peer's temp file. There is no cleanup-on-failure for the
// temp file: per D13, leftover `*.tmp.<random-hex>` siblings are inert
// (loaders read only the paths the manifest references, never
// blind-iterate dir contents), and a future `viberevert gc` (deferred)
// sweeps them. M B explicitly tolerates them.

import { randomBytes } from "node:crypto";
import { link, lstat, rename, unlink, writeFile } from "node:fs/promises";

/**
 * Atomically write `data` to `targetPath`.
 *
 * Writes to a sibling temp path with a random hex suffix
 * (`<targetPath>.tmp.<random-hex>`), then `rename()`s into the final
 * position. `rename()` is atomic on the same filesystem on both POSIX
 * and NTFS — readers see either fully-old or fully-new content, never
 * partial.
 *
 * `flag: "wx"` enforces "create new file or fail with EEXIST" on the
 * temp path: two concurrent writes to the same `targetPath` each pick
 * distinct random suffixes (64 bits of entropy), so EEXIST is
 * astronomically unlikely; if one ever does occur, the write fails
 * loudly rather than silently overwriting an in-flight peer's temp
 * file.
 */
export async function writeFileAtomic(targetPath: string, data: Buffer | string): Promise<void> {
  const suffix = randomBytes(8).toString("hex");
  const tempPath = `${targetPath}.tmp.${suffix}`;
  await writeFile(tempPath, data, { flag: "wx" });
  await rename(tempPath, targetPath);
}

/**
 * Atomically rename `tmpDir` → `finalDir`. Fails loudly if `finalDir`
 * already exists in non-racing/stale states.
 *
 * The locked rule for session dirs per D13: the final id-based dir
 * name must be unique. Session IDs are ULID-based (extremely high
 * uniqueness across machines and time); the D22 start-lock serializes
 * session creation; the final dir genuinely should not exist before
 * this rename. A pre-existing destination is a serious failure mode —
 * possibly a ULID collision (astronomically unlikely), possibly stale
 * leftover from a previous crash — and the right response is loud
 * failure, NOT silent overwrite.
 *
 * Cross-platform note: Node's `rename()` behavior on existing
 * destinations differs between POSIX (often overwrites) and Windows
 * (often fails). To get consistent fail-if-exists semantics under
 * non-racing conditions, this helper pre-checks via `lstat`.
 *
 * **This helper is NOT a standalone no-replace primitive under
 * arbitrary concurrent callers.** The no-collision guarantee comes
 * from the caller's D22 exclusive lock where one is acquired, plus
 * ULID uniqueness for id-based destinations. This helper provides
 * the final same-filesystem atomic visibility step and a defensive
 * fail-if-destination-already-exists check for non-racing/stale
 * states.
 *
 * Portably closing the `lstat`→`rename` TOCTOU at this layer is not
 * straightforward in Node: `fs.promises` operations are not
 * synchronized under concurrent modification, and while exclusive
 * file creation flags (`wx`) cover the `writeFileAtomic` case, no
 * equivalent portable primitive exists for atomic-no-replace
 * directory rename. The right place to enforce no-racing-callers
 * is at the call-site (e.g., a future grep/invariant test asserting
 * that `renameDirAtomic` is only invoked inside `withExclusiveLock`
 * flows) — not a fragile concurrency attempt inside the helper
 * itself.
 *
 * `rename()` itself is atomic on the same filesystem on both POSIX and
 * NTFS (per the locked D13 cross-filesystem caveat: `.viberevert/`
 * lives at the repo root, so all temp-and-final paths are siblings on
 * the same mount).
 */
export async function renameDirAtomic(tmpDir: string, finalDir: string): Promise<void> {
  let destExists = false;
  try {
    await lstat(finalDir);
    destExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (destExists) {
    throw new Error(`renameDirAtomic: destination already exists: ${finalDir}`);
  }
  await rename(tmpDir, finalDir);
}

/**
 * Atomically move a file to `destPath`, failing loudly if the destination
 * exists.
 *
 * M 0.9.0 step 5. Used to QUARANTINE an `active-session.json` that failed
 * verification and could not be attributed to the starting session: the exact
 * failed bytes are preserved for diagnosis while the lock path is unblocked, so
 * the next `viberevert start` can proceed.
 *
 * A `rename` rather than a read-and-rewrite, for the reason that matters here:
 * the bytes must be the ones that were on disk, not a re-serialization of them.
 * Both paths live under `.viberevert/` at the repo root, so they are on one
 * mount and the rename is atomic.
 *
 * Fail-if-exists has the same shape and the same justification as
 * `renameDirAtomic` above: POSIX `rename` would overwrite, which for an
 * evidence file would destroy the record of an earlier failure, so the
 * destination is pre-checked. The `lstat`-to-`rename` window is closed by the
 * caller's D22 exclusive lock exactly as it is there, not by this helper.
 */
export async function quarantineFileAtomic(fromPath: string, destPath: string): Promise<void> {
  let destExists = false;
  try {
    await lstat(destPath);
    destExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (destExists) {
    throw new Error(`quarantineFileAtomic: destination already exists: ${destPath}`);
  }
  await rename(fromPath, destPath);
}

/**
 * Where a publication failed, and therefore what is known about its outcome.
 *
 * `temp_write` means temporary-file preparation failed before publication. The
 * temp may exist and may already hold bytes; what is guaranteed is narrower
 * than "nothing happened": no destination link was attempted.
 *
 * `verification_rejected` means the verifier REJECTED the unpublished
 * candidate. The bytes are there and they are wrong. `verification_io` means a
 * filesystem failure stopped verification, so the candidate was neither
 * accepted nor rejected. Both are definite about the destination, and they are
 * separate stages rather than one `verification` because they do not warrant
 * the same advice: re-running is pointless against a rejection and is the
 * obvious next step after a transient read failure.
 *
 * All three say nothing about the temp itself, which is inert by name either
 * way.
 *
 * `publication` is the `link` itself and is INDETERMINATE by construction
 * rather than by caution: see the comment at that call site.
 *
 * Cleanup after a successful link is absent on purpose. It is not a failure
 * stage: the record is published by then, and `publishFileNoReplace` reports it
 * as `cleanup: "incomplete"` rather than throwing.
 */
export type PublicationStage =
  | "temp_write"
  | "verification_rejected"
  | "verification_io"
  | "publication";

/**
 * A recognized publication failure, carrying its stage and its cause.
 *
 * Exists so a caller consumes what the writer KNOWS instead of reconstructing
 * it from an error message. The alternative considered and rejected was
 * classifying on a message prefix, which a future wording correction would
 * silently break, and which cannot separate a chain-validation failure from a
 * publication one because both carry the same prefix.
 *
 * An error that is NOT one of these is unexpected and must keep propagating:
 * dressing a programming defect as an operational refusal hides it.
 */
export class PublicationFailure extends Error {
  readonly stage: PublicationStage;
  readonly targetPath: string;

  constructor(stage: PublicationStage, targetPath: string, cause: unknown) {
    super(`publication failed at ${stage} for ${targetPath}`, { cause });
    this.name = "PublicationFailure";
    this.stage = stage;
    this.targetPath = targetPath;
  }
}

/**
 * Thrown by a `verify` callback to say the unpublished CANDIDATE was rejected,
 * as distinct from the verifier itself having failed.
 *
 * Package-private on purpose, and deliberately absent from the core barrel. A
 * caller of `publishFileNoReplace` consumes `PublicationFailure.stage`, which
 * already separates a rejection from an I/O failure; it has no business
 * learning the verifier's exception vocabulary, and exporting this would invite
 * one to catch this instead of reading the stage.
 */
export class VerificationRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationRejected";
  }
}

/**
 * Whether `err` came back FROM a filesystem syscall, rather than Node rejecting
 * the arguments before it made one.
 *
 * Measured, not assumed. Every real failure from `writeFile`, `link` and
 * `readFile` carries both a `syscall` and a numeric `errno` (ENOENT/open/-4058,
 * EEXIST/link/-4075, EISDIR/read/-4068); every `ERR_INVALID_ARG_TYPE` rejection
 * is a `TypeError` carrying neither. Testing `code` alone would accept those
 * argument rejections, which is the exact misclassification this guards: a
 * programming defect presented as an operational refusal sends an operator
 * looking for a disk problem that does not exist.
 *
 * `path` is NOT part of the test. EISDIR from `readFile` has none.
 */
function isSyscallFailure(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false;
  const candidate = err as NodeJS.ErrnoException;
  return typeof candidate.syscall === "string" && typeof candidate.errno === "number";
}

/**
 * Publish `data` at `targetPath`, failing if the destination already exists.
 *
 * M 0.9.0 step 10b. The authority-chain publication primitive, and it is
 * deliberately NOT `writeFileAtomic`.
 *
 * ## Why `link` rather than `rename`
 *
 * `rename` REPLACES the destination on POSIX. `writeFileAtomic` relies on that,
 * which is right for a file whose latest bytes win, and wrong for an append-only
 * chain where every sequence number must be claimed exactly once.
 * `renameDirAtomic` gets its no-replace property from the caller's lock plus
 * ULID uniqueness, neither of which applies to a four-digit sequence file.
 *
 * `link(2)` and Windows `CreateHardLink` both FAIL when the destination exists,
 * on every supported filesystem that has hard links. That is a real atomic
 * no-replace publish rather than a pre-check plus a racy rename.
 *
 * ## The sequence, and what a crash leaves behind
 *
 *   1. Write a sibling temp with `flag: "wx"`.
 *   2. The caller verifies the temp: bytes, schema, chain. That is why this
 *      helper takes a `verify` callback instead of doing the write and the
 *      publish in one unverified step.
 *   3. `link(temp, target)`.
 *   4. `unlink(temp)`.
 *
 * A crash before step 3 publishes nothing and leaves an inert temp name. A
 * crash after step 3 leaves a VALID PUBLISHED FILE plus an inert temp name.
 * Readers ignore the temp by name, so neither state is poisonous.
 *
 * ## Cleanup failure is not a publication failure
 *
 * Once `link` succeeds the file IS published, so a failing `unlink` must not be
 * reported as unpublished. The result says `cleanup: "incomplete"` and names the
 * path, and the caller surfaces that as a warning rather than an error. Losing
 * that distinction would make a caller retry a publication that already
 * happened, which on a chain means claiming the next sequence for a duplicate.
 *
 * ## A recognized failure is not the same as an unexpected one
 *
 * Every site below wraps only what it RECOGNIZES: a rejection the verifier
 * raised on purpose, or a failure that came back from a syscall. Anything else
 * is a defect and propagates unchanged, with its own type and stack intact.
 * Wrapping it would hand an operator a stage, a recovery hint and an air of
 * routine for what is actually a bug, and this product's whole claim is that it
 * is as truthful when an operation fails as when it succeeds.
 *
 * @param verify Runs against the UNPUBLISHED temp path. Throw
 *   `VerificationRejected` to reject the candidate; any other throw aborts the
 *   publication too, but is reported as a failure to verify rather than as a
 *   verdict. Either way nothing is left at `targetPath`.
 * @throws {PublicationFailure} For a recognized failure at any stage. `EEXIST`
 *   at the `publication` stage means the destination was claimed; `EPERM`,
 *   `ENOSYS` and `EOPNOTSUPP` mean the filesystem has no hard links, which the
 *   caller reports as an unsupported-filesystem refusal rather than falling
 *   back to `rename`.
 */
export async function publishFileNoReplace(
  targetPath: string,
  data: Buffer | string,
  verify: (tempPath: string) => Promise<void>,
): Promise<{ readonly cleanup: "complete" | "incomplete"; readonly tempPath: string }> {
  const tempPath = `${targetPath}.tmp.${randomBytes(8).toString("hex")}`;
  try {
    await writeFile(tempPath, data, { flag: "wx" });
  } catch (err) {
    // Node rejects invalid arguments BEFORE issuing the syscall, so such a
    // rejection here is a defect in this package rather than a disk problem.
    // Propagating it keeps it visible as what it is.
    if (!isSyscallFailure(err)) throw err;
    throw new PublicationFailure("temp_write", targetPath, err);
  }

  try {
    await verify(tempPath);
  } catch (err) {
    // Nothing is published, so the temp is the only trace. Removed BEFORE
    // classifying, so that even an unexpected exception leaves no candidate
    // behind; best-effort, and a leftover is inert either way.
    await unlink(tempPath).catch(() => {});
    if (err instanceof VerificationRejected) {
      throw new PublicationFailure("verification_rejected", targetPath, err);
    }
    // The verifier reads the candidate back, so an EIO or EACCES from that read
    // is an operational failure and not a verdict: the bytes were never judged.
    // Conflating the two would report a transient read fault as proof that the
    // record is wrong.
    if (isSyscallFailure(err)) {
      throw new PublicationFailure("verification_io", targetPath, err);
    }
    throw err;
  }

  try {
    await link(tempPath, targetPath);
  } catch (err) {
    // An argument rejection is thrown before the syscall, so nothing was
    // linked; for anything else unrecognized we cannot say, and a raw error
    // claims nothing, which is the honest report.
    if (!isSyscallFailure(err)) throw err;
    // INDETERMINATE, and deliberately not reported as a failure to publish.
    // `link(2)` may return EEXIST after the link was actually created, when a
    // server performed it and the acknowledgement was lost: NFS documents
    // exactly that. Knowing WHERE an operation failed is not the same as
    // knowing WHAT it accomplished, and a recovery product must not guess the
    // difference.
    throw new PublicationFailure("publication", targetPath, err);
  }

  // PUBLISHED from here on. Nothing below may turn into a publication failure.
  try {
    await unlink(tempPath);
  } catch {
    return { cleanup: "incomplete", tempPath };
  }
  return { cleanup: "complete", tempPath };
}
