// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Verification of the two records `startSession` writes, before either becomes
// authoritative.
//
// M 0.9.0 step 5.
//
// NOT exported from src/index.ts, and that is load-bearing rather than tidy.
// Same convention as `atomic.ts`, but for a different reason: the IO seam below
// exists so a test can make a read-back fail deterministically, and a
// CALLER-SUPPLIED reader would be a verification BYPASS. A caller could return
// fabricated bytes that match what was intended while the disk holds something
// else, and every gate would approve it. So the public `startSession` binds
// `realSessionRecordIo` with no parameter that can override it, and
// `packages/core/package.json` exposes only the `"."` export, so nothing
// outside this package can reach the seam. Both halves are asserted by
// `test/session-record-verification-surface.test.ts`.
//
// =============================================================================
// Two questions, two checks, neither implying the other
// =============================================================================
//
// 1. BYTE EQUALITY answers "was the intended record written". The record is
//    serialized ONCE and those exact bytes are written, so the comparison is
//    against the producer's own output rather than a re-serialization. Without
//    it, a validly shaped mutation of `checkpoint_id`, `evaluation_snapshot`,
//    `started_at` or any stored path would pass every other check.
//
// 2. The AUTHORITY DIGEST answers "is the authority internally bound". It is
//    complete over the snapshot because `AUTHORITY_SNAPSHOT_COVERAGE` declares
//    every key of `AuthoritySnapshotSchema` and a session-format test asserts
//    that equality, so digest equality implies snapshot equality. No deep
//    comparison is added, because a second comparison over the same question
//    could disagree with the digest.
//
// =============================================================================
// STRICT schemas only. Never the any-version readers
// =============================================================================
//
// `SessionStateAnyVersionSchema` LIFTS a 1.0 record to 1.1. Using it here would
// mean a buggy writer emitting 1.0 got silently normalized and passed a version
// check it should have failed. The any-version readers are for HISTORICAL DISK
// ARTIFACTS; a record this process just wrote is not historical.
//
// Being straight about the overlap: byte equality already makes that hazard
// unreachable, because the expected bytes come from a strictly validated object
// and therefore always carry the current version, so a 1.0 on disk fails the
// byte comparison first. The strict parse stays because the rule is worth more
// than the redundancy, and because it keeps this verifier correct if byte
// equality is ever relaxed or the verifier reused elsewhere.

import { readFile } from "node:fs/promises";

import {
  ActiveSessionLockSchema,
  initialAuthorityDigest,
  SESSION_STATE_SCHEMA_VERSION,
  SessionStateSchema,
} from "@viberevert/session-format";

// =============================================================================
// The IO seam
// =============================================================================

/**
 * The single filesystem read the verification path performs.
 *
 * One method, deliberately: the narrower the seam, the less a test can fake.
 */
export interface SessionRecordIo {
  readonly readFileBytes: (path: string) => Promise<Buffer>;
}

/** The only implementation the public `startSession` ever binds. */
export const realSessionRecordIo: SessionRecordIo = {
  readFileBytes: (path: string) => readFile(path),
};

// =============================================================================
// Outcomes
// =============================================================================

/**
 * Every way a fresh write can fail verification.
 *
 * A closed set rather than free text, following `SelectionInvalidReason`: a
 * refusal a user has to act on is a machine value first and a sentence second.
 */
export const RECORD_VERIFICATION_FAILURES = [
  "AUTHORITY_DIGEST_MISMATCH",
  "AUTHORITY_PRESENCE_MISMATCH",
  "BYTES_DIFFER",
  "NOT_JSON",
  "SCHEMA_INVALID",
  "SESSION_ID_MISMATCH",
] as const;
export type RecordVerificationFailure = (typeof RECORD_VERIFICATION_FAILURES)[number];

export type RecordVerification =
  | { readonly kind: "verified" }
  | {
      readonly kind: "failed";
      readonly failure: RecordVerificationFailure;
      /** Human-facing detail. Never contains record contents. */
      readonly detail: string;
    };

function failed(failure: RecordVerificationFailure, detail: string): RecordVerification {
  return { kind: "failed", failure, detail };
}

const VERIFIED: RecordVerification = { kind: "verified" };

/**
 * Byte equality, then JSON, as the first two steps of both verifiers.
 *
 * Returns the parsed value on success so the caller does not parse twice.
 */
function compareBytesThenParse(
  expectedBytes: Buffer,
  actualBytes: Buffer,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly outcome: RecordVerification } {
  if (Buffer.compare(expectedBytes, actualBytes) !== 0) {
    return {
      ok: false,
      outcome: failed(
        "BYTES_DIFFER",
        `wrote ${expectedBytes.byteLength} bytes, read back ${actualBytes.byteLength}`,
      ),
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(actualBytes.toString("utf8"));
  } catch (err) {
    return { ok: false, outcome: failed("NOT_JSON", (err as Error).message) };
  }
  return { ok: true, value };
}

// =============================================================================
// The session record
// =============================================================================

export interface VerifySessionRecordOpts {
  /** The exact bytes handed to `writeFileAtomic`. */
  readonly expectedBytes: Buffer;
  /** The exact bytes read back from the written path. */
  readonly actualBytes: Buffer;
  readonly sessionId: string;
  /**
   * The digest derived from the already VALIDATED `SessionState`, or null when
   * the session records no authority.
   *
   * Derived from the validated record rather than from the caller's raw
   * snapshot object, which has not been through the schema.
   */
  readonly expectedAuthorityDigest: string | null;
}

export function verifySessionRecord(opts: VerifySessionRecordOpts): RecordVerification {
  const parsed = compareBytesThenParse(opts.expectedBytes, opts.actualBytes);
  if (!parsed.ok) return parsed.outcome;

  const result = SessionStateSchema.safeParse(parsed.value);
  if (!result.success) {
    return failed(
      "SCHEMA_INVALID",
      result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  const state = result.data;

  if (state.session_id !== opts.sessionId) {
    return failed(
      "SESSION_ID_MISMATCH",
      `record names ${state.session_id}, this start is ${opts.sessionId}`,
    );
  }

  const present = state.authority_snapshot !== undefined;
  if (present !== (opts.expectedAuthorityDigest !== null)) {
    return failed(
      "AUTHORITY_PRESENCE_MISMATCH",
      present
        ? "record carries an authority snapshot but none was resolved"
        : "an authority snapshot was resolved but the record carries none",
    );
  }

  if (state.authority_snapshot !== undefined && opts.expectedAuthorityDigest !== null) {
    const actual = initialAuthorityDigest(state.session_id, state.authority_snapshot);
    if (actual !== opts.expectedAuthorityDigest) {
      return failed(
        "AUTHORITY_DIGEST_MISMATCH",
        "the written authority does not derive the digest this session was bound to",
      );
    }
  }

  // Not reachable while byte equality holds, since the expected bytes come from
  // a strictly validated object. Kept so the rule "fresh writes use the strict
  // schema" is enforced by this function rather than by its caller.
  if (state.schema_version !== SESSION_STATE_SCHEMA_VERSION) {
    return failed("SCHEMA_INVALID", `record declares ${state.schema_version}`);
  }

  return VERIFIED;
}

// =============================================================================
// The active-session lock
// =============================================================================

export interface VerifyActiveLockOpts {
  readonly expectedBytes: Buffer;
  readonly actualBytes: Buffer;
  readonly sessionId: string;
}

export function verifyActiveLockRecord(opts: VerifyActiveLockOpts): RecordVerification {
  const parsed = compareBytesThenParse(opts.expectedBytes, opts.actualBytes);
  if (!parsed.ok) return parsed.outcome;

  const result = ActiveSessionLockSchema.safeParse(parsed.value);
  if (!result.success) {
    return failed(
      "SCHEMA_INVALID",
      result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  if (result.data.session_id !== opts.sessionId) {
    return failed(
      "SESSION_ID_MISMATCH",
      `lock names ${result.data.session_id}, this start is ${opts.sessionId}`,
    );
  }
  return VERIFIED;
}

// =============================================================================
// Identifying a lock that failed verification
// =============================================================================

/**
 * Who a lock file on disk belongs to.
 *
 * `unidentifiable` covers invalid JSON AND a record with no usable
 * `session_id`: in both cases the file cannot be attributed, so it is
 * quarantined rather than removed.
 */
export type ActiveLockIdentification =
  | { readonly kind: "this_session" }
  | { readonly kind: "other_session"; readonly sessionId: string }
  | { readonly kind: "unidentifiable" };

/**
 * Identify a lock using NO schema at all.
 *
 * Ownership of the lock path is established by the operation's ordering, not by
 * the file's contents: the path was confirmed absent, the D22 start lock was
 * held throughout, and this invocation created it. A same-user process
 * bypassing D22 to replace the file is outside the 0.9 threat boundary, and
 * normal recovery is not sacrificed for that unsupported case.
 *
 * So identification needs exactly one field, and reading it through a schema
 * would mean consulting a version-tolerant reader on a fresh-write path. A
 * single `session_id` probe keeps that rule absolute.
 */
export function identifyActiveLockBytes(
  bytes: Buffer,
  sessionId: string,
): ActiveLockIdentification {
  let probe: unknown;
  try {
    probe = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { kind: "unidentifiable" };
  }
  if (typeof probe !== "object" || probe === null) {
    return { kind: "unidentifiable" };
  }
  const candidate = (probe as { session_id?: unknown }).session_id;
  if (typeof candidate !== "string" || candidate.length === 0) {
    return { kind: "unidentifiable" };
  }
  return candidate === sessionId
    ? { kind: "this_session" }
    : { kind: "other_session", sessionId: candidate };
}
