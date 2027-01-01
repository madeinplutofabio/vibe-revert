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
  unestablished: ["cannot establish whether"],
  nothing_changed: ["Nothing was changed"],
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
  /(^|[.;:\n]\s*)(run|inspect|fix|declare|pass|drop|re-run|make|record|request|start|waive)\b/i;

interface CodeContract<C extends ScopeOperationRefusalCode> {
  /** Bound to its own key: a sample filed under the wrong code will not compile. */
  readonly sample: Extract<ScopeOperationRefusal, { readonly code: C }>;
  /** The single claim family this code's copy may make. */
  readonly claim: ClaimFamily;
  /** Evidence values that MUST reach the output. */
  readonly shows: readonly (string | number)[];
  /**
   * Whether the copy states a next safe action, which gate 11 requires.
   *
   * `absent` is a RECORDED GAP, not a licence. The five rows carrying it
   * explain the rule and then stop, which leaves a reader correctly informed
   * and still stuck. The list is pinned below, so neither a sixth gap nor a
   * fix can land without this table being updated to match.
   */
  readonly action?: "absent";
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
    action: "absent",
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
    action: "absent",
  },
  group_not_faulted: {
    sample: { code: "group_not_faulted", change_group_id: GROUP },
    claim: "wrote_nothing",
    shows: [GROUP],
    action: "absent",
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
    action: "absent",
  },
  group_still_violating_proposal: {
    sample: { code: "group_still_violating_proposal", change_group_id: GROUP },
    claim: "wrote_nothing",
    shows: [GROUP],
    action: "absent",
  },
  contribution_unavailable: {
    sample: { code: "contribution_unavailable", phase: "resumption" },
    claim: "wrote_nothing",
    shows: [SESSION],
    // The mildest of the six: it names `viberevert end` as what writes a
    // contribution, but never in the imperative, so a reader is told the
    // mechanism rather than the step.
    action: "absent",
  },
  store_refused: {
    sample: { code: "store_refused", detail: DETAIL, at_path: PATH },
    claim: "no_authority_record",
    shows: [DETAIL, PATH],
  },
  application_store_refused: {
    sample: {
      code: "application_store_refused",
      decision_sequence: SEQ,
      cause: {
        kind: "publication_failed",
        publication: { stage: "publication", certainty: "indeterminate" },
        at_path: PATH,
        detail: DETAIL,
      },
    },
    // The one code entitled to claim nothing at all about the outcome.
    claim: "unestablished",
    shows: [SEQ, PATH, DETAIL],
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

/**
 * The codes whose copy states no next safe action.
 *
 * Presence of the key IS the verdict, since `absent` is its only value. Read
 * with `in` rather than a property access: `as const satisfies` infers the
 * literal object, so the rows without `action` genuinely lack the property and
 * `CONTRACTS[code].action` does not typecheck, even though it runs. Vitest was
 * green on exactly that, which is why `pnpm typecheck` is not optional.
 */
const ACTION_ABSENT: ReadonlySet<string> = new Set(
  Object.entries(CONTRACTS)
    .filter(([, row]) => "action" in row)
    .map(([code]) => code),
);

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
  /** The recorded gaps, pinned so the set cannot change unnoticed. */
  const KNOWN_GAPS = ALL_CODES.filter((code) => ACTION_ABSENT.has(code));

  it("has exactly the gaps the table records, and no others", () => {
    // A ratchet in both directions. A new code whose copy explains a rule and
    // stops fails the per-code test below until it is added here; fixing one of
    // these fails THIS test until it is removed. Either way the list stays a
    // deliberate statement rather than a stale comment.
    expect([...KNOWN_GAPS].sort()).toEqual([
      "contribution_unavailable",
      "group_not_faulted",
      "group_not_in_report",
      "group_not_violating_base",
      "group_still_violating_proposal",
      "relaxation_refused",
    ]);
  });

  it.each(ALL_CODES)("%s states a next safe action", (code) => {
    const copy = render(code);
    const stated = ACTION_RE.test(copy);
    if (ACTION_ABSENT.has(code)) {
      // Asserted, not skipped: the gap is a fact about today's copy, and a
      // drive-by improvement that closes it should turn this red.
      expect(stated, `action unexpectedly present in: ${copy}`).toBe(false);
      return;
    }
    expect(stated, `no imperative action sentence in: ${copy}`).toBe(true);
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

  it.each(FAILURES)("%s gets advice that does not promise a retry it cannot keep", (failure) => {
    const copy = refusalCopy(
      { code: "scope_evaluation_failed", evaluation: "proposed", failure },
      SESSION,
    );
    expect(copy).toContain(failure);
    expect(copy).toContain("does not establish whether the proposal is permitted");
    // An integrity condition re-running cannot fix must not be described as if
    // it could. The two that reach the same state say so explicitly.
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
  const causeFor = (
    stage: "temp_write" | "verification_rejected" | "verification_io",
  ): ScopeOperationRefusal => ({
    code: "application_store_refused",
    decision_sequence: SEQ,
    cause: {
      kind: "publication_failed",
      publication: { stage, certainty: "not_published_by_this_attempt" },
      at_path: PATH,
      detail: DETAIL,
    },
  });

  it.each([
    "temp_write",
    "verification_rejected",
    "verification_io",
  ] as const)("%s says no application was published, and never that nothing was", (stage) => {
    const copy = refusalCopy(causeFor(stage), SESSION);
    expect(copy).toContain("No application record was published");
    expect(copy).toContain(`recorded at sequence ${String(SEQ)}`);
    // The decision is durable, so the strongest claims are forbidden here.
    expect(copy).not.toContain("VibeRevert wrote nothing");
    expect(copy).not.toContain("cannot establish whether");
  });

  it("does not offer a retry for a candidate that was examined and rejected", () => {
    const rejected = refusalCopy(causeFor("verification_rejected"), SESSION);
    expect(rejected).toContain("Re-running is unlikely to differ");
    // While a transient read failure carries no such warning.
    expect(refusalCopy(causeFor("verification_io"), SESSION)).not.toContain(
      "Re-running is unlikely to differ",
    );
  });

  it("reports a structured store refusal without inventing a publication stage", () => {
    const copy = refusalCopy(
      {
        code: "application_store_refused",
        decision_sequence: SEQ,
        cause: { kind: "store_refused", reason: "SEQUENCE_OVERFLOW", at_path: PATH },
      },
      SESSION,
    );
    expect(copy).toContain("SEQUENCE_OVERFLOW");
    expect(copy).toContain(PATH);
    // A structured refusal happens before a temp exists, so none of the
    // publication-stage language may appear.
    expect(copy).not.toContain("prepared record");
    expect(copy).not.toContain("cannot establish whether");
    // And it must not promise a retry: SEQUENCE_OVERFLOW reaches the same state.
    expect(copy).toContain("re-running unchanged reaches the same refusal");
  });
});
