// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The refusal renderer's contract, for every code at once.
//
// M 0.9.0 step 15.
//
// =============================================================================
// What this file is NOT
// =============================================================================
//
// It does not freeze the wording. A snapshot of thirty messages would fail on
// every improvement and catch nothing that matters, and the audit that produced
// this file found the opposite problem: messages that were confidently worded
// and WRONG. So each assertion here is a property the copy has to have, and the
// per-code table below records a decision rather than a string.
//
// =============================================================================
// The property that actually bites
// =============================================================================
//
// CLAIM DISCIPLINE. A refusal tells an operator what VibeRevert did, and that
// sentence has to be true for every path that reaches the code. `store_refused`
// said "Nothing was published" at a site where a decision had already been
// published, which is how a half-recorded ALLOW was reported as a no-op. The
// claim families below are mutually exclusive by construction: a code declares
// exactly one, the test asserts that one is present, and asserts that NO OTHER
// family's phrase appears. A code cannot say both "wrote nothing" and "cannot
// establish whether", and a new code that copies a stronger sentence than it is
// entitled to fails here rather than in front of a user.
//
// The samples use sentinel evidence values, so an interpolation the renderer
// drops is visible: a message that stops naming WHICH record is still a fluent
// sentence, which is exactly why a reader cannot catch that one.

import {
  EXPANSION_STORE_REFUSALS,
  type ExpansionStoreRefusal,
  PublicationFailure,
  type PublicationStage,
} from "@viberevert/core";
import {
  RELAXATION_REFUSAL_REASONS,
  type RelaxationRefusalReason,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";
import {
  SCOPE_OPERATION_REFUSALS,
  type ScopeOperationRefusal,
  type ScopeOperationRefusalCode,
} from "../src/operations/scope-expansion.js";
import { refusalCopy } from "../src/operations/scope-refusal-copy.js";
import type { ScopeEvaluationFailure } from "../src/scope-evaluator.js";

const SESSION = "sess_01J8CONTRACT0000000000000";

// Distinctive on purpose: a sentinel that survives into the output proves the
// renderer read its evidence, and one that does not is a dropped interpolation.
const DETAIL = "SENTINEL_DETAIL_TEXT";
const PATH = "SENTINEL/at/path.json";
const GROUP = "cg_SENTINELGROUP";
const SEQ = 4242;

/** A real errno cause, so the diagnostic is derived the way production does. */
const ERRNO = Object.assign(new Error("SENTINEL_ERRNO_MESSAGE"), {
  code: "ESENTINEL",
  syscall: "link",
  errno: -4075,
});

function failureAt(stage: PublicationStage): PublicationFailure {
  return new PublicationFailure(stage, PATH, ERRNO);
}

/**
 * What a code's copy is ENTITLED to claim about what was published.
 *
 * Mutually exclusive: see the header. The phrases are the ones the renderer
 * actually uses, and the scanner below rejects a code carrying a phrase from a
 * family it did not declare.
 */
const CLAIM_PHRASES = {
  wrote_nothing: ["VibeRevert wrote nothing"],
  no_authority_record: [
    "VibeRevert wrote no authority record",
    "VibeRevert published no new authority record",
  ],
  no_application_record: ["No application record was published"],
  unestablished: ["cannot establish whether", "could not confirm whether"],
  nothing_changed: ["Nothing was changed"],
  /**
   * Declared by NO code, on purpose.
   *
   * An unscoped "nothing was published" is never true of a refusal that can
   * also report a record which DID publish. Because the scanner asserts that no
   * family other than the declared one appears, listing it here makes any code
   * carrying the phrase fail, whether it was written into the copy or arrived
   * through an interpolated diagnostic. It arrived the second way once: the
   * store's four verification messages ended with it, the renderer showed the
   * verifier's message verbatim, and the rendered refusal read "The decision
   * stands" and "Nothing was published" in the same paragraph.
   */
  unscoped_nothing_published: ["Nothing was published", "nothing was published"],
} as const satisfies Record<string, readonly string[]>;

type ClaimFamily = keyof typeof CLAIM_PHRASES;

/**
 * An imperative the operator can act on, in a closed vocabulary.
 *
 * Position is flexible because the copy legitimately varies: `no_authority`
 * puts its action after a semicolon and `no_delta` after a colon, and both are
 * perfectly clear. What is NOT flexible is that an action has to be there.
 */
const ACTION_RE =
  /(^|[.;:\n]\s*)(run|inspect|fix|declare|pass|drop|re-run|make|record|request|start|waive|review|omit)\b/i;

interface CodeContract<C extends ScopeOperationRefusalCode> {
  /** Bound to its own key: a sample filed under the wrong code will not compile. */
  readonly sample: Extract<ScopeOperationRefusal, { readonly code: C }>;
  /** The single claim family this code's copy may make. */
  readonly claim: ClaimFamily;
  /** Evidence values that MUST reach the output. */
  readonly shows: readonly (string | number)[];
}

type ContractTable = { [C in ScopeOperationRefusalCode]: CodeContract<C> };

/**
 * One row per refusal code. Exhaustive by type, so a new code fails `pnpm
 * typecheck` here until someone decides what it may claim.
 */
const CONTRACTS = {
  no_authority: { sample: { code: "no_authority" }, claim: "wrote_nothing", shows: [SESSION] },
  no_declared_scope: {
    sample: { code: "no_declared_scope" },
    claim: "wrote_nothing",
    shows: [SESSION],
  },
  chain_unreadable: {
    sample: { code: "chain_unreadable", detail: DETAIL, at_path: PATH },
    claim: "wrote_nothing",
    shows: [DETAIL, PATH],
  },
  chain_invalid: {
    sample: { code: "chain_invalid", detail: DETAIL, sequence: SEQ },
    claim: "wrote_nothing",
    shows: [DETAIL, SEQ],
  },
  invalid_pattern: {
    sample: { code: "invalid_pattern", detail: DETAIL, field: "paths.allowed" },
    claim: "wrote_nothing",
    shows: [DETAIL, "paths.allowed"],
  },
  relaxation_refused: {
    sample: {
      code: "relaxation_refused",
      relaxation: "LIMIT_TIGHTENED",
      field: "limits.max_files",
    },
    claim: "wrote_nothing",
    shows: ["limits.max_files"],
  },
  scope_evaluation_failed: {
    sample: { code: "scope_evaluation_failed", evaluation: "base", failure: "unbound_waiver" },
    claim: "no_authority_record",
    shows: ["unbound_waiver"],
  },
  no_delta: { sample: { code: "no_delta" }, claim: "wrote_nothing", shows: [] },
  sequence_capacity_exhausted: {
    sample: { code: "sequence_capacity_exhausted", required: 2, remaining: 1 },
    claim: "no_authority_record",
    shows: [2, 1],
  },
  request_not_found: {
    sample: { code: "request_not_found", detail: DETAIL },
    claim: "wrote_nothing",
    shows: [DETAIL],
  },
  stale_request_base: {
    sample: { code: "stale_request_base", detail: DETAIL },
    claim: "wrote_nothing",
    shows: [DETAIL],
  },
  already_decided: {
    sample: { code: "already_decided", detail: "ALLOW", sequence: SEQ },
    claim: "wrote_nothing",
    shows: ["ALLOW", SEQ],
  },
  application_conflict: {
    sample: { code: "application_conflict", detail: DETAIL, sequence: SEQ },
    claim: "wrote_nothing",
    shows: [SEQ],
  },
  groups_required: { sample: { code: "groups_required" }, claim: "wrote_nothing", shows: [] },
  groups_not_permitted: {
    sample: { code: "groups_not_permitted", detail: DETAIL },
    claim: "wrote_nothing",
    shows: [],
  },
  report_required: {
    sample: { code: "report_required" },
    claim: "wrote_nothing",
    shows: [SESSION],
  },
  report_not_permitted: {
    sample: { code: "report_not_permitted", detail: DETAIL },
    claim: "wrote_nothing",
    shows: [DETAIL],
  },
  report_missing: { sample: { code: "report_missing" }, claim: "wrote_nothing", shows: [SESSION] },
  report_unreadable: {
    sample: { code: "report_unreadable", detail: DETAIL, source: "preserved" },
    claim: "wrote_nothing",
    shows: [DETAIL],
  },
  report_superseded: {
    sample: { code: "report_superseded", detail: DETAIL },
    claim: "wrote_nothing",
    shows: [DETAIL],
  },
  report_binding_mismatch: {
    sample: { code: "report_binding_mismatch", detail: DETAIL },
    claim: "wrote_nothing",
    shows: [DETAIL],
  },
  report_stale: {
    sample: { code: "report_stale", detail: DETAIL },
    claim: "wrote_nothing",
    shows: [DETAIL],
  },
  group_not_in_report: {
    sample: { code: "group_not_in_report", change_group_id: GROUP },
    claim: "wrote_nothing",
    shows: [GROUP],
  },
  group_not_faulted: {
    sample: { code: "group_not_faulted", change_group_id: GROUP },
    claim: "wrote_nothing",
    shows: [GROUP],
  },
  group_already_waived: {
    sample: { code: "group_already_waived", change_group_id: GROUP, sequence: SEQ },
    claim: "wrote_nothing",
    shows: [GROUP, SEQ],
  },
  group_not_violating_base: {
    sample: { code: "group_not_violating_base", change_group_id: GROUP },
    claim: "wrote_nothing",
    shows: [GROUP],
  },
  group_still_violating_proposal: {
    sample: { code: "group_still_violating_proposal", change_group_id: GROUP },
    claim: "wrote_nothing",
    shows: [GROUP],
  },
  contribution_unavailable: {
    sample: { code: "contribution_unavailable", phase: "resumption" },
    claim: "wrote_nothing",
    shows: [SESSION],
  },
  store_refused: {
    sample: { code: "store_refused", detail: DETAIL, at_path: PATH },
    claim: "no_authority_record",
    shows: [DETAIL, PATH],
  },
  publication_failed: {
    sample: {
      code: "publication_failed",
      record: "request",
      publication: { stage: "publication", certainty: "indeterminate" },
      at_path: PATH,
      failure: failureAt("publication"),
    },
    claim: "unestablished",
    shows: [PATH, "ESENTINEL"],
  },
  application_store_refused: {
    sample: {
      code: "application_store_refused",
      decision_sequence: SEQ,
      cause: {
        kind: "publication_failed",
        publication: { stage: "publication", certainty: "indeterminate" },
        at_path: PATH,
        failure: failureAt("publication"),
      },
    },
    // The one code entitled to claim nothing at all about the outcome.
    claim: "unestablished",
    shows: [SEQ, PATH, "ESENTINEL"],
  },
  authority_changed_during_read: {
    sample: { code: "authority_changed_during_read", detail: DETAIL },
    claim: "nothing_changed",
    shows: [DETAIL],
  },
} as const satisfies ContractTable;

const ALL_CODES: readonly ScopeOperationRefusalCode[] = SCOPE_OPERATION_REFUSALS;

function render(code: ScopeOperationRefusalCode): string {
  return refusalCopy(CONTRACTS[code].sample, SESSION);
}

describe("every refusal code renders", () => {
  it("covers the whole registry, with no row left out of the table", () => {
    // Belt to the type's braces: the table is exhaustive by type, and this
    // proves the runtime registry and the table agree on the SAME codes.
    expect(Object.keys(CONTRACTS).sort()).toEqual([...ALL_CODES].sort());
  });

  it.each(ALL_CODES)("%s produces a complete, newline-terminated message", (code) => {
    const copy = render(code);
    expect(copy.length).toBeGreaterThan(40);
    expect(copy.endsWith("\n")).toBe(true);
    expect(copy.endsWith("\n\n")).toBe(false);
  });

  it.each(ALL_CODES)("%s leaks no placeholder or fabricated value", (code) => {
    const copy = render(code);
    // The defect the required-evidence model exists to prevent: a missing
    // interpolation rendering as a confident `sequence 0` or an empty name.
    expect(copy).not.toContain("undefined");
    expect(copy).not.toContain("[object Object]");
    expect(copy).not.toMatch(/``/);
    expect(copy).not.toMatch(/\s{2,}\S/);
  });
});

describe("a refusal interpolates the evidence it was given", () => {
  it.each(ALL_CODES)("%s names every value the table says it must", (code) => {
    const copy = render(code);
    for (const value of CONTRACTS[code].shows) {
      expect(copy).toContain(String(value));
    }
  });
});

describe("claim discipline", () => {
  it.each(ALL_CODES)("%s makes exactly the claim it is entitled to", (code) => {
    const copy = render(code);
    const declared = CONTRACTS[code].claim;

    // The declared family is present.
    expect(CLAIM_PHRASES[declared].some((phrase) => copy.includes(phrase))).toBe(true);

    // And no other family's phrase is, so a code cannot assert two different
    // outcomes or borrow a stronger one than it can support.
    for (const [family, phrases] of Object.entries(CLAIM_PHRASES)) {
      if (family === declared) continue;
      for (const phrase of phrases) {
        expect(copy).not.toContain(phrase);
      }
    }
  });

  it("only the codes that cannot have published may say so absolutely", () => {
    // `wrote_nothing` is the strongest claim available and is false anywhere a
    // record or a preserved object may already exist. These are the codes that
    // refuse before any write, and the list is deliberately explicit: adding a
    // code to it is a decision, not an accident of wording.
    const absolute = ALL_CODES.filter((code) => CONTRACTS[code].claim === "wrote_nothing");
    expect(absolute).not.toContain("sequence_capacity_exhausted");
    expect(absolute).not.toContain("scope_evaluation_failed");
    expect(absolute).not.toContain("store_refused");
    expect(absolute).not.toContain("application_store_refused");
  });
});

describe("a refusal ends in something the operator can do", () => {
  it.each(ALL_CODES)("%s states a next safe action", (code) => {
    // No exceptions. Six codes used to explain a rule and stop, which leaves a
    // reader correctly informed and still stuck, and a release gate should not
    // knowingly carry exceptions at step closure.
    const copy = render(code);
    expect(ACTION_RE.test(copy), `no imperative action sentence in: ${copy}`).toBe(true);
  });
});

describe("the relaxation variants", () => {
  const GENERIC = "is not a permitted relaxation of the effective scope";

  // NO_OP is the documented exception: the producer maps it to `no_delta`
  // before any refusal is built, so it must never arrive here. That mapping is
  // exercised end to end by "refuses a no-op proposal" in
  // `scope-expansion-real-journey.test.ts`; this file holds the other five.
  const DECIDED: readonly RelaxationRefusalReason[] = RELAXATION_REFUSAL_REASONS.filter(
    (reason) => reason !== "NO_OP",
  );

  it("has five reasons to cover, which is every one the renderer can receive", () => {
    expect(DECIDED).toHaveLength(5);
  });

  it.each(DECIDED)("%s gets its own explanation rather than the fallback", (relaxation) => {
    const copy = refusalCopy(
      { code: "relaxation_refused", relaxation, field: "limits.max_files" },
      SESSION,
    );
    // A sixth reason added without copy would land on the fallback, and this is
    // what notices.
    expect(copy).not.toContain(GENERIC);
    expect(copy).toContain("limits.max_files");
  });

  it("falls back rather than crashing if NO_OP ever reaches it", () => {
    // Defence in depth, not a licence: the producer is still responsible.
    const copy = refusalCopy({ code: "relaxation_refused", relaxation: "NO_OP" }, SESSION);
    expect(copy).toContain(GENERIC);
  });
});

describe("the evaluation failures", () => {
  const FAILURES: readonly ScopeEvaluationFailure["code"][] = [
    "invalid_scope_pattern",
    "unknown_finding_rule",
    "unattributed_finding",
    "duplicate_finding_identity",
    "governing_scope_mismatch",
    "unbound_waiver",
  ];

  const CONTEXTS = ["base", "proposed"] as const;
  const PAIRS = CONTEXTS.flatMap((evaluation) =>
    FAILURES.map((failure) => [evaluation, failure] as const),
  );

  it("covers both evaluation contexts for all six failures", () => {
    expect(PAIRS).toHaveLength(12);
  });

  it.each(
    PAIRS,
  )("%s/%s gets advice that does not promise a retry it cannot keep", (evaluation, failure) => {
    const copy = refusalCopy({ code: "scope_evaluation_failed", evaluation, failure }, SESSION);
    expect(copy).toContain(failure);
    expect(copy).toContain("does not establish whether the proposal is permitted");
    // An integrity condition re-running cannot fix must not be described as
    // if it could. The two that reach the same state say so explicitly, in
    // BOTH contexts: the advice must not depend on which scope was being
    // evaluated, because the condition does not.
    if (failure === "governing_scope_mismatch" || failure === "unbound_waiver") {
      expect(copy).toContain("will reach the same state");
    }
  });

  it("distinguishes which scope could not be evaluated", () => {
    const base = refusalCopy(
      { code: "scope_evaluation_failed", evaluation: "base", failure: "unbound_waiver" },
      SESSION,
    );
    const proposed = refusalCopy(
      { code: "scope_evaluation_failed", evaluation: "proposed", failure: "unbound_waiver" },
      SESSION,
    );
    expect(base).not.toBe(proposed);
    expect(base).toContain("effective scope");
    expect(proposed).toContain("proposed scope");
  });
});

describe("the application failure variants", () => {
  const ALL_STAGES: readonly PublicationStage[] = [
    "temp_write",
    "verification_rejected",
    "verification_io",
    "publication",
  ];
  const CONFIRMED = ALL_STAGES.filter((stage) => stage !== "publication");

  const stageCause = (stage: PublicationStage): ScopeOperationRefusal => ({
    code: "application_store_refused",
    decision_sequence: SEQ,
    cause: {
      kind: "publication_failed",
      publication:
        stage === "publication"
          ? { stage, certainty: "indeterminate" }
          : { stage, certainty: "not_published_by_this_attempt" },
      at_path: PATH,
      failure: failureAt(stage),
    },
  });

  it("covers every publication stage core defines", () => {
    // A fifth stage fails the renderer's switch at compile time; this keeps the
    // TEST from silently exercising three of four.
    expect(ALL_STAGES).toHaveLength(4);
  });

  it.each(CONFIRMED)("%s says this attempt did not publish, from the first sentence", (stage) => {
    const copy = refusalCopy(stageCause(stage), SESSION);
    expect(copy).toContain(`recorded at sequence ${String(SEQ)}`);
    // The INTRODUCTION has to agree with the certainty, not only the body.
    expect(copy).toContain("but this attempt did not publish its application");
    expect(copy).toContain("No application record was published");
    // The decision is durable, so the strongest claims are forbidden here.
    expect(copy).not.toContain("VibeRevert wrote nothing");
    expect(copy).not.toContain("cannot establish whether");
    expect(copy).not.toContain("could not confirm whether");
  });

  it("never says an indeterminate application FAILED, in any sentence", () => {
    const copy = refusalCopy(stageCause("publication"), SESSION);
    // The defect this model exists to prevent, and the first line is where a
    // reader forms the belief.
    expect(copy).toContain("could not confirm whether its application was published");
    expect(copy).not.toContain("applying it failed");
    expect(copy).not.toContain("did not publish its application");
    expect(copy).not.toContain("No application record was published");
    expect(copy).toContain("cannot establish whether");
  });

  it("does not recommend an unconditional retry while the outcome is unknown", () => {
    // Independent of the claim itself: a message can be honest about
    // uncertainty and still hand over advice that is only safe afterwards.
    const copy = refusalCopy(stageCause("publication"), SESSION);
    expect(copy).toContain("Inspect the authority state before re-running");
    expect(copy).not.toMatch(/^\s*Re-run\b/m);
    expect(copy).not.toMatch(/(just|simply|safely) re-?run/i);
    expect(copy).not.toMatch(/re-?run (the command|it) (again|now)/i);

    // It must REJECT the inference, not offer it. An earlier version said "If
    // the record is there, the expansion took effect", which reads presence as
    // proof: a record can be malformed, can belong to another operation, or can
    // fail chain validation, and each of those is a chain fault rather than an
    // application. That sentence was the reassuring-but-unsupported claim this
    // whole model exists to prevent, and this test required it.
    expect(copy).toContain("does not establish that the decision was applied");
    expect(copy).not.toMatch(/if the record is there/i);
    expect(copy).not.toMatch(/the expansion took effect/i);
    expect(copy).not.toMatch(/reports it as already applied/i);
  });

  it("does not offer a retry for a candidate that was examined and rejected", () => {
    const rejected = refusalCopy(stageCause("verification_rejected"), SESSION);
    expect(rejected).toContain("Re-running is unlikely to differ");
    // While a transient read failure carries no such warning.
    expect(refusalCopy(stageCause("verification_io"), SESSION)).not.toContain(
      "Re-running is unlikely to differ",
    );
  });

  it.each(CONFIRMED)("%s shows the filesystem's code rather than its prose", (stage) => {
    const copy = refusalCopy(stageCause(stage), SESSION);
    if (stage === "verification_rejected") {
      // VibeRevert's own verifier wrote this one, so it is shown.
      expect(copy).toContain("SENTINEL_ERRNO_MESSAGE");
      return;
    }
    expect(copy).toContain("ESENTINEL");
    expect(copy).toContain("on link");
    // A foreign error's prose is evidence, not guidance.
    expect(copy).not.toContain("SENTINEL_ERRNO_MESSAGE");
  });

  const storeCause = (reason: ExpansionStoreRefusal): ScopeOperationRefusal => ({
    code: "application_store_refused",
    decision_sequence: SEQ,
    cause: { kind: "store_refused", reason, at_path: PATH },
  });

  it("covers every store refusal reason", () => {
    expect(EXPANSION_STORE_REFUSALS).toHaveLength(8);
  });

  it.each(
    EXPANSION_STORE_REFUSALS,
  )("%s reports without inventing a publication stage, and promises no retry", (reason) => {
    const copy = refusalCopy(storeCause(reason), SESSION);
    expect(copy).toContain(reason);
    expect(copy).toContain(PATH);
    expect(copy).toContain("but this attempt did not publish its application");
    // A structured refusal is decided before a temp exists, so none of the
    // publication-stage language may appear.
    expect(copy).not.toContain("prepared record");
    expect(copy).not.toContain("cannot establish whether");
    expect(copy).not.toContain("could not confirm whether");
    // Every one of the eight reaches the same state until something outside
    // this command changes, so none may promise that re-running helps.
    expect(copy).toMatch(/reaches the same (refusal|limit)/);
  });
});

describe("the context-dependent variants", () => {
  it("separates a live report failure from a preserved-object one", () => {
    const live = refusalCopy(
      { code: "report_unreadable", detail: DETAIL, source: "live" },
      SESSION,
    );
    const preserved = refusalCopy(
      { code: "report_unreadable", detail: DETAIL, source: "preserved" },
      SESSION,
    );
    // The distinction exists because re-running `check` writes a new LIVE
    // report and cannot restore a content-addressed object. Offering the live
    // advice for a preserved failure would contradict the preservation
    // guarantee, so the two must not render the same sentence.
    expect(live).toContain(DETAIL);
    expect(preserved).toContain(DETAIL);
    expect(preserved).not.toBe(live);
    expect(live).toContain("check --since");
    // And the preserved branch must NOT promise that a new check repairs it.
    // Saying so ALONGSIDE the true sentence is just as wrong as saying it
    // instead, which is what an earlier version of this test allowed through.
    expect(preserved).toContain("cannot repair it");
    expect(preserved).toContain(".viberevert/objects");
    expect(preserved).not.toContain("check --since");
  });

  it("separates an initial contribution failure from a resumed one", () => {
    const initial = refusalCopy({ code: "contribution_unavailable", phase: "initial" }, SESSION);
    const resumed = refusalCopy({ code: "contribution_unavailable", phase: "resumption" }, SESSION);
    expect(initial).toContain(SESSION);
    expect(resumed).toContain(SESSION);
    expect(resumed).not.toBe(initial);
    // NEITHER branch may advise ending the session. The discriminator separates
    // a fresh verification from a resumption, not an active session from an
    // ended one: an active session returns before this code is reachable, so
    // both branches render only after `end` has run. The initial branch used to
    // say "Run `viberevert end`", which is advice for a state already passed.
    expect(initial).not.toMatch(/Run `viberevert end`/);
    expect(initial).toContain("This session has ended");
    expect(initial).toContain("is not the fix");
    expect(resumed).not.toMatch(/Run `viberevert end`/);
    expect(resumed).toContain("ending the session again is not the fix");
  });
});

describe("a record published where nothing of the operation exists yet", () => {
  const cause = (
    record: "request" | "decision",
    stage: PublicationStage,
  ): ScopeOperationRefusal => ({
    code: "publication_failed",
    record,
    publication:
      stage === "publication"
        ? { stage, certainty: "indeterminate" }
        : { stage, certainty: "not_published_by_this_attempt" },
    at_path: PATH,
    failure: failureAt(stage),
  });

  it.each([
    "request",
    "decision",
  ] as const)("%s: a confirmed non-publication says so plainly", (record) => {
    const copy = refusalCopy(cause(record, "temp_write"), SESSION);
    expect(copy).toContain("VibeRevert published no new authority record");
    expect(copy).toContain("was not published by this attempt");
    expect(copy).not.toContain("could not confirm whether");
    expect(copy).not.toContain("may exist");
  });

  it.each([
    "request",
    "decision",
  ] as const)("%s: an indeterminate outcome is never reported as a failure", (record) => {
    const copy = refusalCopy(cause(record, "publication"), SESSION);
    expect(copy).toContain("could not confirm whether");
    expect(copy).toContain("may exist");
    // The three claims it must never make.
    expect(copy).not.toContain("published no new authority record");
    expect(copy).not.toContain("was not published by this attempt");
    expect(copy).not.toContain("VibeRevert wrote nothing");
    // And it must send the operator to look before acting.
    expect(copy).toContain(
      `Inspect \`viberevert scope show --session ${SESSION}\` before re-running`,
    );
  });

  it("warns that retrying a request duplicates it, and that retrying a decision does not", () => {
    // The asymmetry is the whole reason `record` exists. A request's digest
    // covers its sequence, its predecessor and its timestamp, so a retry cannot
    // land on the same identity; a decision's retry converges instead.
    const request = refusalCopy(cause("request", "publication"), SESSION);
    expect(request).toContain("publishes a SECOND, separate request");
    expect(request).not.toContain("Re-running is safe");

    // A session may hold several pending requests, so finding one establishes
    // nothing about which one this attempt was recording. "Decide the one you
    // find" invited exactly that mistake.
    expect(request).toContain("A session may hold several pending requests");
    expect(request).toContain("does not identify it as this one");
    expect(request).not.toMatch(/decide the one you find/i);

    const decision = refusalCopy(cause("decision", "publication"), SESSION);
    // Conditioned on what the authority state REPORTS, never on the file being
    // present. And an identical DENY retry does not refuse: the command returns
    // the recorded denial with exit 0, so saying "already decided" here would
    // describe a refusal the product does not produce.
    expect(decision).toContain("once the authority state says what is there");
    expect(decision).toContain("reports the denial already recorded");
    expect(decision).not.toMatch(/reported as already decided/i);
    expect(decision).not.toContain("SECOND, separate request");
  });

  it("offers a plain retry only where publication is confirmed not to have happened", () => {
    const request = refusalCopy(cause("request", "temp_write"), SESSION);
    expect(request).toContain("Re-run the request");
    // Scoped to THIS attempt. "Nothing is pending" was a session-wide claim a
    // failed operation cannot make: other requests may already be pending.
    expect(request).toContain("This attempt did not publish the request record");
    expect(request).toContain("Any requests this session already held are unaffected");
    expect(request).not.toMatch(/nothing is pending/i);

    const decision = refusalCopy(cause("decision", "verification_io"), SESSION);
    expect(decision).toContain("Re-run the same decision");
    expect(decision).toContain("This attempt recorded no decision");
  });
});
