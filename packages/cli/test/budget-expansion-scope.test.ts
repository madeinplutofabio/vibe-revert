// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The widened effective scope behind the `session-budget-expanded` golden.
//
// M 0.9.0 step 15.
//
// =============================================================================
// What this adds that the golden cannot
// =============================================================================
//
// A golden records whatever the producer emitted, so REGENERATION cannot
// detect a wrong widening. Had the fold widened `max_files` to 4 instead of 3,
// `regen-goldens` would write the resulting governing digest into
// `report.json`, and the fixture would match itself from then on. Nothing in
// the committed output would look wrong either: 3 breaches neither 3 nor 4, so
// the budget events and both human renderings are identical under both values.
// The digest in the JSON would differ, but only from a digest nobody stated.
//
// This file is the only thing that can say the RECORDED digest is the RIGHT
// one, and so the only thing standing between a fold defect and a regeneration
// that blesses it. The expectation is built from the other direction: a
// `SessionScopeContract` written out by hand rather than folded, then digested.
// The fold under test is never invoked.
//
// What is independent here is precisely the CONSTRUCTION of the expected
// contract. The schema and the digest function are both shared with the
// product, deliberately: a second parser, or a reimplemented digest, would be
// free to disagree with the ones the product uses, and the test would then be
// asserting its own arithmetic. The guarantee is narrower than "an independent
// derivation" and is worth stating as what it is.
//
// The negative control carries as much weight as the positive one. Equality
// against a single expected value also passes when the expectation is simply
// wrong in the same direction, so the declared, unwidened contract is derived
// the same way and required to DIFFER. Without it, a fold that ignored the
// expansion entirely would be caught only by the golden.
//
// This file reads the committed golden rather than a report it builds. A
// reconstructed report would re-introduce exactly the gap it exists to close,
// and `golden-reports.test.ts` is what ties the committed bytes to live CLI
// behaviour.

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  effectiveScopeDigest,
  type SessionScopeContract,
  SessionScopeContractSchema,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "..", "..", "..");
const GOLDEN = join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "session-budget-expanded",
  "expected",
  "report.json",
);

/**
 * The scope the session ran under, written out rather than folded.
 *
 * `denied` and `protected` are required by `ScopePathRulesSchema`, so an empty
 * envelope is spelled `[]` and not omitted. `max_deletions` and
 * `deletion_denied` stay absent, which `scopeContractParts` frames as `null`.
 */
const WIDENED: SessionScopeContract = SessionScopeContractSchema.parse({
  paths: { allowed: ["src/**"], denied: [], protected: [] },
  limits: { max_files: 3, max_change_groups: 2 },
});

/** The same contract as the fixture DECLARED it, before the expansion. */
const DECLARED: SessionScopeContract = SessionScopeContractSchema.parse({
  paths: { allowed: ["src/**"], denied: [], protected: [] },
  limits: { max_files: 1, max_change_groups: 1 },
});

type GoldenEvent = {
  readonly initial_authority_digest: string;
  readonly governing_scope_digest?: string;
};

async function goldenEvents(): Promise<readonly GoldenEvent[]> {
  const parsed: unknown = JSON.parse(await readFile(GOLDEN, "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("integrity_events" in parsed)) {
    throw new Error(`${GOLDEN} carries no integrity_events`);
  }
  const events = (parsed as { integrity_events: unknown }).integrity_events;
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error(`${GOLDEN} carries an empty integrity_events`);
  }
  return events as readonly GoldenEvent[];
}

describe("the session-budget-expanded golden ran under the exact widened scope", () => {
  it("governs by the independently derived widened scope", async () => {
    const events = await goldenEvents();
    const governing = [...new Set(events.map((event) => event.governing_scope_digest))];
    expect(governing).toStrictEqual([effectiveScopeDigest(WIDENED)]);
  });

  it("NEGATIVE CONTROL: does NOT govern by the declared, unwidened scope", async () => {
    // A fold that dropped the expansion would still satisfy the assertion above
    // if the expectation were mistyped in the same direction.
    const events = await goldenEvents();
    const declaredDigest = effectiveScopeDigest(DECLARED);
    expect(declaredDigest).not.toBe(effectiveScopeDigest(WIDENED));
    for (const event of events) {
      expect(event.governing_scope_digest).not.toBe(declaredDigest);
    }
  });

  it("carries one initial authority snapshot across every event", async () => {
    // Consistency only. The two digests use different domain separators, so
    // their inequality is true by construction and proves nothing about
    // immutability; `scope-expansion-real-journey` holds that guarantee.
    const events = await goldenEvents();
    const snapshots = [...new Set(events.map((event) => event.initial_authority_digest))];
    expect(snapshots).toHaveLength(1);
    // A set of absent values also has one member, and the cast above is a
    // compile-time claim about runtime JSON, so the shape is asserted too.
    expect(snapshots[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});
