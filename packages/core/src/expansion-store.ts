// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Persistence for the authority-expansion chain: one record per file, read as a
// typed refusal rather than a throw, published under the authority capability.
//
// M 0.9.0 step 10b.
//
// =============================================================================
// Layout
// =============================================================================
//
//   .viberevert/sessions/<sess>/expansions/0001.json
//   .viberevert/sessions/<sess>/expansions/0002.json
//
// Four-digit zero padding so LEXICAL order is sequence order, which keeps a
// directory listing legible to a human and to `ls`. The ceiling is 9999 and the
// writer refuses past it, rather than silently breaking that property at 10000.
//
// A filename that does not match `^\d{4}\.json$` is IGNORED, which is exactly
// what makes a leftover `*.tmp.<hex>` sibling inert: `publishFileNoReplace` can
// leave one after a crash or a failed cleanup, and no reader must ever trip
// over it.
//
// =============================================================================
// Core owns session-directory mutation
// =============================================================================
//
// Callers never supply a path. The session id is shape-validated here and the
// directory is derived, the same contract `appendCommandsLogEntry` already
// follows: a caller-supplied path would let a bug or a tampered artifact
// redirect an authority write.
//
// =============================================================================
// Why the reader returns refusals instead of throwing
// =============================================================================
//
// Every fault here is something a user has to act on, and release gate 11 wants
// the relevant record named along with the next safe action. A closed reason
// enum carries that; an exception message does not. This follows
// `ExpansionChainInvalidReason` and `EffectiveScopeFoldInvalidReason`, which is
// also why chain COHERENCE is not re-checked here: `validateExpansionChain`
// owns it, and two authorities over one contract is the defect this repository
// has paid for before.

import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  AUTHORITY_EXPANSION_SCHEMA_VERSION,
  type AuthorityExpansionEvent,
  AuthorityExpansionEventSchema,
  type AuthoritySnapshot,
  expansionEventDigest,
  foldEffectiveScope,
  initialAuthorityDigest,
  validateExpansionChain,
} from "@viberevert/session-format";

import { publishFileNoReplace, VerificationRejected } from "./atomic.js";
import { type AuthorityLockToken, runUnderAuthorityLock } from "./authority-lock.js";
import { sessionDir } from "./paths.js";
import { loadSession, SESSION_DIR_NAME_RE } from "./session.js";

/** `expansions/` within a session directory. */
const EXPANSIONS_DIR_NAME = "expansions";

/** Only a four-digit record is a record. Everything else is ignored. */
const RECORD_FILENAME_RE = /^(\d{4})\.json$/;

/** Four digits, so the ceiling is explicit rather than emergent. */
export const MAX_EXPANSION_SEQUENCE = 9999;

/** Absolute path to a session's expansion directory. Existence unchecked. */
export function expansionsDir(repoRoot: string, sessionId: string): string {
  return join(sessionDir(repoRoot, sessionId), EXPANSIONS_DIR_NAME);
}

function recordPath(repoRoot: string, sessionId: string, sequence: number): string {
  return join(expansionsDir(repoRoot, sessionId), `${String(sequence).padStart(4, "0")}.json`);
}

/**
 * Every way reading a chain can refuse.
 *
 * `FOREIGN_SESSION` and `FOREIGN_AUTHORITY` are checked HERE, at read time,
 * rather than only when a record is written. That is the difference between a
 * property that held once and a property that holds on every read: a record
 * moved or copied into another session's directory is refused by whoever reads
 * it, not trusted because the writer was careful.
 */
export const EXPANSION_STORE_REFUSALS = [
  /** A matching filename is a symlink, a directory, or anything but a file. */
  "NOT_A_REGULAR_FILE",
  /** The sequence in the filename is not the one inside the record. */
  "SEQUENCE_NAME_MISMATCH",
  /** The record names a different session than the directory it sits in. */
  "FOREIGN_SESSION",
  /** The record binds to a different session-start authority. */
  "FOREIGN_AUTHORITY",
  /** Unreadable, not JSON, or schema-invalid. */
  "MALFORMED_RECORD",
  /** The chain is full. */
  "SEQUENCE_OVERFLOW",
  /**
   * The session recorded no authority at start.
   *
   * A READ refusal as much as a write one, and that is the point. Without a
   * stored snapshot there is no digest to compare, so `FOREIGN_AUTHORITY`
   * cannot be evaluated at all. Returning an empty chain here would hide
   * records that exist on disk and imply they had been validated.
   */
  "NO_BOUND_AUTHORITY",
  /**
   * The session's authority declares a policy but no scope.
   *
   * Every request carries a `base_effective_scope_digest` and a
   * `proposed_scope`. With no envelope there is no base, so a record present on
   * such a session is incoherent by construction and cannot be folded against
   * anything. A caller that knows there is no envelope does not read the chain;
   * one that reads it anyway gets this rather than a misleading empty answer.
   */
  "NO_DECLARED_SCOPE",
] as const;
export type ExpansionStoreRefusal = (typeof EXPANSION_STORE_REFUSALS)[number];

export type ExpansionChainRead =
  | {
      readonly kind: "read";
      /** Sequence-ordered. Empty when no expansion was ever recorded. */
      readonly events: readonly AuthorityExpansionEvent[];
    }
  | {
      readonly kind: "refused";
      readonly reason: ExpansionStoreRefusal;
      /** The record at fault, as a repo-relative path with forward slashes. */
      readonly at_path: string;
      /** Zod's message, when the reason is `MALFORMED_RECORD`. */
      readonly detail?: string;
    };

function relPath(sessionId: string, filename: string): string {
  return `.viberevert/sessions/${sessionId}/${EXPANSIONS_DIR_NAME}/${filename}`;
}

/** The record whose missing authority caused a binding refusal. */
function sessionRecordRelPath(sessionId: string): string {
  return `.viberevert/sessions/${sessionId}/session.json`;
}

/**
 * The session's own stored authority, or the refusal that stands in its place.
 *
 * THE WHOLE POINT OF THIS FUNCTION, and of the correction that introduced it:
 * the binding is DERIVED from disk and never accepted from a caller.
 *
 * Before this, both public entry points took an `AuthoritySnapshot` parameter.
 * `FOREIGN_AUTHORITY` read as "this record binds to the session's session-start
 * authority" and actually meant "this record binds to whatever you told me the
 * authority was", which turned a disk-binding check into a caller assertion.
 * The append path was worse: it STAMPED the caller's digest onto the record, so
 * a wrong snapshot produced a chain that was internally consistent and bound to
 * nothing on disk.
 *
 * Removing the parameter rather than validating it is deliberate. Keeping it
 * and asserting agreement would leave the weaker signature in the public API
 * and raise the question of what to do when the two disagree.
 */
type ExpansionRefusal = Extract<ExpansionChainRead, { readonly kind: "refused" }>;

type StoredAuthority =
  | { readonly ok: true; readonly authority: AuthoritySnapshot }
  | { readonly ok: false; readonly refusal: ExpansionRefusal };

async function loadStoredAuthority(repoRoot: string, sessionId: string): Promise<StoredAuthority> {
  // `loadSession` parses and verifies, and its `SessionNotFoundError`
  // propagates: "you named a session that does not exist" is not the same
  // answer as any refusal below, and collapsing them would be an ambiguous
  // absence.
  const state = await loadSession(sessionId, repoRoot);
  const authority = state.authority_snapshot;
  if (authority === undefined) {
    return {
      ok: false,
      refusal: {
        kind: "refused",
        reason: "NO_BOUND_AUTHORITY",
        at_path: sessionRecordRelPath(sessionId),
      },
    };
  }
  if (authority.scope === undefined) {
    return {
      ok: false,
      refusal: {
        kind: "refused",
        reason: "NO_DECLARED_SCOPE",
        at_path: sessionRecordRelPath(sessionId),
      },
    };
  }
  return { ok: true, authority };
}

/**
 * Read a session's expansion chain.
 *
 * The authority it validates against is LOADED FROM THE SESSION RECORD, never
 * supplied. See `loadStoredAuthority` for why that distinction is the whole
 * correction.
 *
 * A missing `expansions/` directory reads as an EMPTY chain, not an error: a
 * session that never requested an expansion has none, which is the common case.
 */
export async function readExpansionChain(
  repoRoot: string,
  sessionId: string,
): Promise<ExpansionChainRead> {
  const stored = await loadStoredAuthority(repoRoot, sessionId);
  if (!stored.ok) return stored.refusal;
  return readChainWithAuthority(repoRoot, sessionId, stored.authority);
}

/**
 * The read, against an ALREADY-PARSED snapshot.
 *
 * PACKAGE-INTERNAL and named in the barrel-absence assertion. It exists because
 * one append needs the chain three times, for the candidate check, the
 * read-back verification and the fold, and re-loading the session for each
 * would be wasteful and would open a window between reads. Exporting it would
 * reintroduce exactly the caller-supplied binding this correction removes.
 */
async function readChainWithAuthority(
  repoRoot: string,
  sessionId: string,
  authority: AuthoritySnapshot,
): Promise<ExpansionChainRead> {
  if (!SESSION_DIR_NAME_RE.test(sessionId)) {
    throw new TypeError(
      `readExpansionChain: sessionId must match sess_<ULID>; got ${JSON.stringify(sessionId)}`,
    );
  }

  const dir = expansionsDir(repoRoot, sessionId);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "read", events: [] };
    }
    throw err;
  }

  const expectedAuthority = initialAuthorityDigest(sessionId, authority);
  const events: AuthorityExpansionEvent[] = [];

  // Sorted so a refusal names the LOWEST offending record rather than whichever
  // one the filesystem happened to enumerate first. Four-digit padding makes
  // lexical order sequence order, so this is also sequence order.
  for (const filename of entries.slice().sort()) {
    const match = RECORD_FILENAME_RE.exec(filename);
    if (match === null) continue; // inert temp names and anything else

    const at_path = relPath(sessionId, filename);
    const absolute = join(dir, filename);

    // `lstat`, not `stat`: a symlinked record is REFUSED rather than followed,
    // the same rule `appendCommandsLogEntry` applies to `commands.log`. A
    // symlink is how a tampered session directory would point an authority read
    // at bytes outside it.
    const stats = await lstat(absolute);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      return { kind: "refused", reason: "NOT_A_REGULAR_FILE", at_path };
    }

    let raw: string;
    try {
      raw = await readFile(absolute, "utf8");
    } catch (err) {
      return {
        kind: "refused",
        reason: "MALFORMED_RECORD",
        at_path,
        detail: (err as Error).message,
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      return {
        kind: "refused",
        reason: "MALFORMED_RECORD",
        at_path,
        detail: (err as Error).message,
      };
    }

    const parsed = AuthorityExpansionEventSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return {
        kind: "refused",
        reason: "MALFORMED_RECORD",
        at_path,
        detail: parsed.error.message,
      };
    }
    const event = parsed.data;

    const nameSequence = Number.parseInt(match[1] ?? "", 10);
    if (event.sequence !== nameSequence) {
      // Name and contents disagreeing is not something to pick a winner for.
      return { kind: "refused", reason: "SEQUENCE_NAME_MISMATCH", at_path };
    }
    if (event.session_id !== sessionId) {
      return { kind: "refused", reason: "FOREIGN_SESSION", at_path };
    }
    if (event.initial_authority_digest !== expectedAuthority) {
      return { kind: "refused", reason: "FOREIGN_AUTHORITY", at_path };
    }

    events.push(event);
  }

  return { kind: "read", events: events.sort((a, b) => a.sequence - b.sequence) };
}

/** The head of a chain: its highest sequence and that record's digest. */
export interface ExpansionChainHead {
  readonly sequence: number;
  readonly digest: string;
}

/**
 * The head of a chain, or `null` for an empty one.
 *
 * Used by the report-commit phase: equal heads before and after an evaluation
 * prove no intervening APPEND. They do not prove no intervening rewrite, which
 * is the 1.0 threat and is recorded as out of 0.9's claim in
 * `expansion-chain.ts`.
 */
export function expansionChainHead(
  events: readonly AuthorityExpansionEvent[],
): ExpansionChainHead | null {
  let head: AuthorityExpansionEvent | undefined;
  for (const event of events) {
    if (head === undefined || event.sequence > head.sequence) head = event;
  }
  return head === undefined
    ? null
    : { sequence: head.sequence, digest: expansionEventDigest(head) };
}

/**
 * What an append needs beyond what the store derives.
 *
 * ONLY the payload. Every envelope field that BINDS the record is the store's:
 * `session_id`, `sequence`, `previous_event_digest` and
 * `initial_authority_digest` are all derived from the session and the current
 * chain, and a caller-supplied value never becomes authoritative merely because
 * it happens to match. `sessionId` here selects WHICH session to append to, so
 * core can derive the directory; it is not a binding claim the record inherits.
 */
export interface ExpansionAppendCandidate {
  readonly repoRoot: string;
  readonly sessionId: string;
  /** The payload. Sequence, predecessor and bindings are the store's to fill. */
  readonly event: AuthorityExpansionEvent["event"];
}

export type ExpansionAppendResult =
  | {
      readonly kind: "published";
      readonly event: AuthorityExpansionEvent;
      readonly digest: string;
      /** `incomplete` means the record is published and a temp name survives. */
      readonly cleanup: "complete" | "incomplete";
      readonly tempPath: string;
    }
  | {
      readonly kind: "refused";
      readonly reason: ExpansionStoreRefusal;
      readonly at_path: string;
      readonly detail?: string;
    };

/**
 * Append one event to a session's chain, under the authority capability.
 *
 * `token` is not decoration. It proves the session-lifecycle lock is held AND
 * registers this operation on the token's serial queue, so the whole append,
 * read through publish, is serialized against every other append in the same
 * hold and cannot outlive the lock. See `authority-lock.ts` for the bypass this
 * closes.
 *
 * ## Verify before publication, not after
 *
 * The candidate chain, existing records plus this one, is validated BEFORE any
 * file is written, so a record that would break the chain never reaches the
 * filesystem. Then the bytes are written to an unpublished sibling, read back,
 * compared exactly, re-parsed, and re-validated in place, and only then linked
 * into position. This is `core/session.ts`'s GATE 1 discipline: verify the
 * unpublished candidate, then publish, because verifying after publication
 * would require deleting a published authority record to undo.
 *
 * @throws AuthorityLockNotHeldError, AuthorityLockRegistrationClosedError
 * @throws Error on a verification mismatch, which publishes nothing.
 */
export function appendExpansionEvent(
  token: AuthorityLockToken,
  candidate: ExpansionAppendCandidate,
): Promise<ExpansionAppendResult> {
  return runUnderAuthorityLock(token, candidate.repoRoot, () => appendLocked(candidate));
}

/**
 * Whether a candidate chain is publishable, as a message or `null`.
 *
 * TWO checks, and the second one is not optional.
 *
 * `validateExpansionChain` proves coherence: sequences, predecessors,
 * references, and the decision couplings. It computes no scope, so it cannot
 * see a STALE REQUEST BASE, and that rule lives in the fold.
 *
 * Checking coherence alone was a real defect and not a theoretical one. Two
 * requests built against the same base, both allowed, are each individually
 * coherent; publishing the second one's application makes
 * `foldEffectiveScope` refuse the chain on EVERY LATER READ, which is an
 * unrecoverable state produced by a write that looked valid. So the fold runs
 * over the candidate before anything is written, which is what the
 * verify-before-publication rule actually promises.
 *
 * The fold needs a declared contract. With none there is no effective scope to
 * go stale, so coherence is the whole check.
 */
function candidateChainFault(
  candidate: readonly AuthorityExpansionEvent[],
  authority: AuthoritySnapshot,
): string | null {
  const validation = validateExpansionChain(candidate);
  if (validation.kind !== "valid") {
    return `the candidate chain is invalid (${validation.reason} at sequence ${String(validation.at_sequence)})`;
  }

  const contract = authority.scope?.contract;
  if (contract === undefined) return null;

  const fold = foldEffectiveScope(contract, candidate);
  if (fold.kind === "invalid") {
    return `the candidate chain has no effective scope (${fold.reason}${
      fold.at_sequence === undefined ? "" : ` at sequence ${String(fold.at_sequence)}`
    })`;
  }
  return null;
}

async function appendLocked(candidate: ExpansionAppendCandidate): Promise<ExpansionAppendResult> {
  const { repoRoot, sessionId } = candidate;

  // Loaded INSIDE the lock and inside the token's serial queue, so the snapshot
  // this record is stamped with and the chain it is validated against come from
  // one protected read.
  const stored = await loadStoredAuthority(repoRoot, sessionId);
  if (!stored.ok) {
    return {
      kind: "refused",
      reason: stored.refusal.reason,
      at_path: stored.refusal.at_path,
    };
  }
  const authority = stored.authority;

  const existing = await readChainWithAuthority(repoRoot, sessionId, authority);
  if (existing.kind === "refused") {
    return {
      kind: "refused",
      reason: existing.reason,
      at_path: existing.at_path,
      ...(existing.detail !== undefined ? { detail: existing.detail } : {}),
    };
  }

  const head = expansionChainHead(existing.events);
  const sequence = (head?.sequence ?? 0) + 1;
  if (sequence > MAX_EXPANSION_SEQUENCE) {
    return {
      kind: "refused",
      reason: "SEQUENCE_OVERFLOW",
      at_path: relPath(sessionId, `${String(MAX_EXPANSION_SEQUENCE)}.json`),
    };
  }

  const event = AuthorityExpansionEventSchema.parse({
    schema_version: AUTHORITY_EXPANSION_SCHEMA_VERSION,
    session_id: sessionId,
    sequence,
    ...(head !== null ? { previous_event_digest: head.digest } : {}),
    initial_authority_digest: initialAuthorityDigest(sessionId, authority),
    event: candidate.event,
  });

  const candidateChain = [...existing.events, event];
  const chainFault = candidateChainFault(candidateChain, authority);
  if (chainFault !== null) {
    throw new Error(`appendExpansionEvent: ${chainFault}. Nothing was written.`);
  }

  const digest = expansionEventDigest(event);
  const bytes = Buffer.from(`${JSON.stringify(event, null, 2)}\n`, "utf8");
  const target = recordPath(repoRoot, sessionId, sequence);

  // The directory comes into existence with the first record, not at `init`.
  // Same reasoning as `viberevertObjectsDir`: pre-creating it would leave an
  // empty directory in every repository that never expands a scope.
  await mkdir(expansionsDir(repoRoot, sessionId), { recursive: true });

  // Every rejection below scopes its claim to the CANDIDATE, never to the
  // operation. These messages are surfaced as a diagnostic inside a refusal
  // that may itself report a record which DID publish: an ALLOW whose decision
  // landed and whose application failed here renders both, and an absolute
  // "Nothing was published" then contradicts the refusal carrying it. The
  // narrow claim is the true one at this depth, because only this candidate is
  // in scope here.
  const published = await publishFileNoReplace(target, bytes, async (tempPath) => {
    const readBack = await readFile(tempPath);
    if (!readBack.equals(bytes)) {
      throw new VerificationRejected(
        `appendExpansionEvent: the unpublished record at ${tempPath} does not match the bytes written. This candidate record was not published.`,
      );
    }
    // A `SyntaxError` here is not a rejection and is deliberately left to
    // propagate: the byte comparison above already passed, so these bytes are
    // the ones `JSON.stringify` produced, and unparseable means a defect rather
    // than a bad candidate.
    const reparsed = AuthorityExpansionEventSchema.safeParse(JSON.parse(readBack.toString("utf8")));
    if (!reparsed.success) {
      throw new VerificationRejected(
        `appendExpansionEvent: the unpublished record at ${tempPath} failed schema validation on read-back: ${reparsed.error.message}. This candidate record was not published.`,
      );
    }
    if (expansionEventDigest(reparsed.data) !== digest) {
      throw new VerificationRejected(
        `appendExpansionEvent: the unpublished record at ${tempPath} does not hash to the digest computed before writing it. This candidate record was not published.`,
      );
    }
    const recheck = candidateChainFault([...existing.events, reparsed.data], authority);
    if (recheck !== null) {
      throw new VerificationRejected(
        `appendExpansionEvent: the unpublished record at ${tempPath} does not extend the chain (${recheck}). This candidate record was not published.`,
      );
    }
  });

  return {
    kind: "published",
    event,
    digest,
    cleanup: published.cleanup,
    tempPath: published.tempPath,
  };
}
