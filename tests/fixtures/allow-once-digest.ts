// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Normalize the ONE golden field an ALLOW_ONCE waiver makes platform-dependent,
// after recomputing it from the record it claims to identify.
//
// M 0.9.0 step 15.
//
// =============================================================================
// Why this field diverges at all
// =============================================================================
//
// An `ALLOW_ONCE` APPLICATION record embeds `allow_once`, whose binding carries
// `source_contribution_sha256` and `source_report_sha256`. The contribution
// digest is platform-dependent through the executable bit, and the preserved
// report's bytes contain it, so both reach the record being hashed. The report
// then publishes `expansionEventDigest` of that record in
// `applied_authority_events[].event_digest`, and the golden cannot be
// byte-identical across platforms.
//
// `EXPAND_SESSION_SCOPE` has no such problem and is NOT normalized: its
// application record carries no binding, as `AuthorityExpansionEventSchema`
// states, so there is nothing platform-dependent inside it to hash. Its digest
// stays pinned, which is what keeps this normalization honest: the exemption is
// the exception, not the rule.
//
// =============================================================================
// Recompute, THEN redact. Never the other way round
// =============================================================================
//
// Matching by identity alone, session plus sequence plus application type,
// would accept a report whose digest was simply wrong and then erase the
// evidence of that defect. So the digest is RECOMPUTED from the persisted
// record with the production function, and a mismatch throws. Normalization is
// the reward for agreeing, never a way of avoiding the comparison.
//
// This proves the report cites the correct record. It does not independently
// prove every field inside that record is right; the binding and
// preserved-object assertions in `scope-expansion-real-journey.test.ts` carry
// that evidence.
//
// =============================================================================
// Why it lives HERE and not in the harness
// =============================================================================
//
// `harness.ts` carries a design lock against workspace dependencies. This module
// imports `@viberevert/session-format` and is passed INTO the harness as a
// function, so the harness itself still imports nothing. Both the verify path
// (`golden-reports.test.ts`) and the regen path (`scripts/regen-goldens.ts`)
// inject the same function, which is what keeps the two byte-identical.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { AuthorityExpansionEventSchema, expansionEventDigest } from "@viberevert/session-format";

// Re-exported so a TEST can build a record and learn its digest without
// importing a workspace package itself: resolution of the specifier above
// happens from THIS file's directory, which is the only place the root
// devDependency is reachable from under `node-linker=isolated`.
export { expansionEventDigest };

/** The placeholder a verified ALLOW_ONCE digest is replaced with. */
export const ALLOW_ONCE_DIGEST_PLACEHOLDER = "<allow-once-event-digest>";

export interface AllowOnceDigestVerifierArgs {
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly reportJson: string;
  /** Whether the fixture declared a waiver, so evidence is REQUIRED. */
  readonly waiverExpected: boolean;
}

export type AllowOnceDigestVerifier = (args: AllowOnceDigestVerifierArgs) => Promise<string>;

/** One applied event as the report publishes it. */
interface AppliedEvent {
  readonly sequence?: unknown;
  readonly event_digest?: unknown;
  readonly application?: unknown;
}

const EXPANSIONS_DIR = "expansions";
const RECORD_NAME = /^\d{4}\.json$/;

/**
 * Every ALLOW_ONCE application record, by sequence, with its RECOMPUTED digest.
 *
 * Multiplicity is legitimate: a session may record more than one waiver, and
 * each is matched independently. Only a DUPLICATE IDENTITY, two application
 * records claiming the same sequence, is a refusal, because then no report
 * entry could name one of them unambiguously.
 */
async function allowOnceDigestsBySequence(
  repoRoot: string,
  sessionId: string,
): Promise<Map<number, string>> {
  const dir = join(repoRoot, ".viberevert", "sessions", sessionId, EXPANSIONS_DIR);
  let names: readonly string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  const bySequence = new Map<number, string>();
  for (const name of [...names].filter((n) => RECORD_NAME.test(n)).sort()) {
    const raw = await readFile(join(dir, name), "utf8");
    // Parsed through the PRODUCTION schema: a record this rejects is not
    // evidence, and silently skipping it would let a malformed chain read as an
    // absent one.
    const record = AuthorityExpansionEventSchema.parse(JSON.parse(raw));
    if (record.event.kind !== "application") continue;
    if (record.event.application !== "ALLOW_ONCE") continue;
    if (bySequence.has(record.sequence)) {
      throw new Error(
        `Fixture golden: session ${sessionId} has TWO ALLOW_ONCE application records at ` +
          `sequence ${String(record.sequence)}. A report entry could not name one of them ` +
          "unambiguously, so the chain is refused rather than normalized.",
      );
    }
    bySequence.set(record.sequence, expansionEventDigest(record));
  }
  return bySequence;
}

/**
 * Replace exactly one `event_digest` value, by field, not by bare string.
 *
 * The pattern includes the field name, so the same digest appearing elsewhere
 * in the document, under `source_report_sha256` for instance, is left alone. The
 * occurrence count must be exactly one: `applied_authority_events` forbids
 * duplicate digests by schema refinement, so two matches mean the document is
 * not what this function assumes and guessing which to replace would be worse
 * than failing.
 */
function replaceDigestField(json: string, digest: string, placeholder: string): string {
  const needle = `"event_digest": "${digest}"`;
  const parts = json.split(needle);
  if (parts.length !== 2) {
    throw new Error(
      `Fixture golden: expected exactly one \`"event_digest": "${digest}"\` field, found ` +
        `${String(parts.length - 1)}. The document is not the shape this normalization assumes.`,
    );
  }
  return parts.join(`"event_digest": "${placeholder}"`);
}

/**
 * Verify every ALLOW_ONCE applied digest, then normalize it.
 *
 * Throws rather than normalizing when the report cites a sequence the chain
 * does not have, when the recomputed digest disagrees, or when a declared
 * waiver produced no applied evidence at all.
 */
export const verifyAndNormalizeAllowOnceDigests: AllowOnceDigestVerifier = async (args) => {
  const applied = appliedEventsOf(args.reportJson);
  const waiverEntries = applied.filter((event) => event.application === "ALLOW_ONCE");

  // DUPLICATE IDENTITY in the REPORT. Two published entries at one sequence
  // cannot both name the single record at that sequence, and substituting for
  // either would assert a binding the chain does not support. Legitimate
  // multiplicity is DIFFERENT and is accepted: several waivers at several
  // sequences are normal.
  const seen = new Set<number>();
  for (const entry of waiverEntries) {
    if (typeof entry.sequence !== "number") {
      throw new Error("Fixture golden: an applied ALLOW_ONCE event carries no numeric `sequence`.");
    }
    if (seen.has(entry.sequence)) {
      throw new Error(
        `Fixture golden: the report publishes TWO applied ALLOW_ONCE events at sequence ` +
          `${String(entry.sequence)}. Duplicate identities are refused; multiple waivers at ` +
          "distinct sequences are not.",
      );
    }
    seen.add(entry.sequence);
  }

  const recomputed = await allowOnceDigestsBySequence(args.repoRoot, args.sessionId);

  // MISSING EVIDENCE is a failure, not a no-op. A fixture that declared a
  // waiver and produced no applied ALLOW_ONCE either did not apply it or did not
  // publish it, and an empty array must not read as "nothing to normalize".
  if (args.waiverExpected && waiverEntries.length === 0) {
    throw new Error(
      `Fixture golden: session ${args.sessionId} declares a waiver, but the report publishes no ` +
        "applied ALLOW_ONCE event. Missing evidence is a failure rather than a no-op.",
    );
  }
  if (args.waiverExpected && recomputed.size === 0) {
    throw new Error(
      `Fixture golden: session ${args.sessionId} declares a waiver, but its expansion chain holds ` +
        "no ALLOW_ONCE application record.",
    );
  }

  // TWO PHASES, and the order is the point. Every entry is verified BEFORE any
  // substitution happens, so a document can never be partially normalized: a
  // failure on the second waiver must not leave the first one redacted.
  const verified: string[] = [];
  for (const entry of waiverEntries) {
    const sequence = entry.sequence as number;
    if (typeof entry.event_digest !== "string") {
      throw new Error(
        `Fixture golden: the applied ALLOW_ONCE event at sequence ${String(sequence)} carries no ` +
          "`event_digest` string.",
      );
    }
    const expected = recomputed.get(sequence);
    if (expected === undefined) {
      throw new Error(
        `Fixture golden: the report publishes an applied ALLOW_ONCE event at sequence ` +
          `${String(sequence)}, but no such application record exists in the chain.`,
      );
    }
    // THE CHECK THIS FUNCTION EXISTS FOR. A wrong digest with a right identity
    // must fail here, before any substitution can hide it. It also binds EACH
    // digest to ITS OWN record: two genuine digests swapped between two valid
    // sequences are both "known good" values and are still rejected, because
    // membership in a set of valid digests is not the same as identifying the
    // record at this sequence.
    if (entry.event_digest !== expected) {
      throw new Error(
        `Fixture golden: the applied ALLOW_ONCE event at sequence ${String(sequence)} publishes ` +
          `digest ${entry.event_digest}, but recomputing it from the persisted application ` +
          `record gives ${expected}. The report does not identify that record, so it is NOT ` +
          "normalized.",
      );
    }
    verified.push(entry.event_digest);
  }

  let out = args.reportJson;
  for (const digest of verified) {
    out = replaceDigestField(out, digest, ALLOW_ONCE_DIGEST_PLACEHOLDER);
  }
  return out;
};

/**
 * The applied authority events a report publishes, read STRUCTURALLY.
 *
 * Exported because the harness needs the same answer to decide whether a
 * verifier was required, and it must not reach that answer by searching the
 * serialized text: `includes('"application": "ALLOW_ONCE"')` depends on
 * whitespace, so compact or differently formatted JSON would bypass the check
 * and the fail-closed guarantee with it.
 */
export function appliedEventsOf(reportJson: string): readonly AppliedEvent[] {
  const parsed: unknown = JSON.parse(reportJson);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Fixture golden: report.json is not a JSON object.");
  }
  const binding = (parsed as { authority_evaluation_binding?: unknown })
    .authority_evaluation_binding;
  const appliedRaw =
    typeof binding === "object" && binding !== null && !Array.isArray(binding)
      ? (binding as { applied_authority_events?: unknown }).applied_authority_events
      : undefined;
  if (appliedRaw !== undefined && !Array.isArray(appliedRaw)) {
    throw new Error("Fixture golden: `applied_authority_events` is present but not an array.");
  }
  return (appliedRaw ?? []) as readonly AppliedEvent[];
}

/** Whether a report carries any ALLOW_ONCE application, read structurally. */
export function hasAllowOnceApplication(reportJson: string): boolean {
  return appliedEventsOf(reportJson).some((event) => event.application === "ALLOW_ONCE");
}
