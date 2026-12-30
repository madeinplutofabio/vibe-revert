// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 12: the authority section, in both human renderers.
//
// What these prove:
//
//   - the three derivations stay separate, so an in-scope deletion of a
//     protected-from-deletion path is reported as inside AND as a violation;
//   - the suggested rollback command appears only when it is provably exact;
//   - release gate 10 holds: no reason code, digest or expansion vocabulary
//     reaches the human output;
//   - the section is immune to threshold filtering;
//   - a zero-authority report gets no section at all.

import {
  REASON_CODES,
  REPORT_FILE_SCHEMA_VERSION,
  type ReportFile,
  ReportFileSchema,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { AUTHORITY_GROUP_DISPLAY_CAP, buildAuthorityView } from "../src/authority-section.js";
import { isExactSelector, recoveryAssessment } from "../src/authority-selector.js";
import { renderMarkdown } from "../src/markdown.js";
import { renderTerminal } from "../src/terminal.js";

const SESSION = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const AT = "2026-12-08T10:00:00Z";
const AUTHORITY_DIGEST = "a".repeat(64);
const SCOPE_DIGEST = "b".repeat(64);
const CONTRIBUTION = "d".repeat(64);
const WAIVER_DIGEST = "9".repeat(64);
const EXPANSION_DIGEST = "8".repeat(64);

type Group = {
  readonly change_group_id: string;
  readonly paths: readonly { readonly path: string; readonly reason_codes: readonly string[] }[];
  readonly waived_by_sequence?: number;
};

function makeReport(opts: {
  readonly groups?: readonly Group[];
  readonly applied?: readonly {
    readonly sequence: number;
    readonly event_digest: string;
    readonly application: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE";
  }[];
  readonly scopeDeclared?: boolean;
  readonly rollbackAvailable?: boolean;
  readonly findings?: readonly {
    readonly rule_id: string;
    readonly affected_paths: readonly string[];
    readonly eligibility: "authoritative_policy_eligible" | "context_only";
    readonly attributed_change_group_ids: readonly string[];
  }[];
  readonly budget?: {
    readonly constraint: "max_files";
    readonly limit: number;
    readonly actual: number;
    readonly contributing_change_group_ids: readonly string[];
  };
  readonly withAuthority?: boolean;
}): ReportFile {
  const scopeDeclared = opts.scopeDeclared ?? true;
  const groups = opts.groups ?? [];
  const events: Record<string, unknown>[] = [];
  if (groups.length > 0) {
    events.push({
      report_id: SESSION,
      source_contribution_sha256: CONTRIBUTION,
      initial_authority_digest: AUTHORITY_DIGEST,
      ...(scopeDeclared ? { governing_scope_digest: SCOPE_DIGEST } : {}),
      evaluated_at: AT,
      capability_timing: "post_write",
      enforcement_effect: "detected_after_write",
      reason_codes: [],
      subject: { kind: "change_groups", groups },
      outcome: { kind: "no_policy_configured" },
      findings: opts.findings ?? [],
    });
  }
  if (opts.budget !== undefined) {
    events.push({
      report_id: SESSION,
      source_contribution_sha256: CONTRIBUTION,
      initial_authority_digest: AUTHORITY_DIGEST,
      ...(scopeDeclared ? { governing_scope_digest: SCOPE_DIGEST } : {}),
      evaluated_at: AT,
      capability_timing: "post_write",
      enforcement_effect: "detected_after_write",
      reason_codes: ["scope.budget_files_exceeded"],
      subject: { kind: "authority_budget", ...opts.budget },
      outcome: { kind: "not_decidable_by_rule" },
      findings: [],
    });
  }
  const withAuthority = opts.withAuthority ?? true;
  return ReportFileSchema.parse({
    schema_version: REPORT_FILE_SCHEMA_VERSION,
    kind: "session_bound",
    report_id: SESSION,
    since_kind: "session_id",
    since_ref: SESSION,
    since_resolved_sha: "0".repeat(40),
    source_contribution_sha256: CONTRIBUTION,
    written_at: AT,
    report: {
      schema_version: "1.0",
      session_id: SESSION,
      started_at: AT,
      ended_at: AT,
      detected_frameworks: [],
      risk_level: "low",
      changed_files: [],
      results: [],
      rollback_available: opts.rollbackAvailable ?? true,
    },
    rule_provenance: [],
    task_provenance: { source: "none" },
    ...(withAuthority
      ? {
          integrity_events: events,
          authority_evaluation_binding: {
            initial_authority_digest: AUTHORITY_DIGEST,
            ...(scopeDeclared ? { governing_scope_digest: SCOPE_DIGEST } : {}),
            applied_authority_events: opts.applied ?? [],
          },
        }
      : {}),
  });
}

function terminal(file: ReportFile): string {
  return renderTerminal({ file, productVersion: "0.9.0-beta.0" });
}
function markdown(file: ReportFile): string {
  return renderMarkdown({ file, productVersion: "0.9.0-beta.0" });
}

const INSIDE: Group = {
  change_group_id: "cg_inside",
  paths: [{ path: "src/a.ts", reason_codes: ["scope.path_within_declared_scope"] }],
};
const OUTSIDE: Group = {
  change_group_id: "cg_outside",
  paths: [{ path: "vendor/b.ts", reason_codes: ["scope.path_outside_declared_scope"] }],
};
const PROTECTED: Group = {
  change_group_id: "cg_protected",
  paths: [{ path: ".github/workflows/ci.yml", reason_codes: ["scope.path_protected"] }],
};
/**
 * The decisive fixture: an IN-SCOPE deletion of a path the scope forbids
 * deleting.
 */
const DELETED_IN_SCOPE: Group = {
  change_group_id: "cg_deleted",
  paths: [
    {
      path: "src/migrations/0001.sql",
      reason_codes: ["scope.deletion_denied_path", "scope.path_within_declared_scope"],
    },
  ],
};

// =============================================================================
// No authority, no section
// =============================================================================

describe("a report with no bound authority gets no section", () => {
  it("prints no Authority heading in either renderer", () => {
    // Release gate 9: the zero-configuration path stays intact, and a user who
    // declared nothing must not be shown an empty authority heading.
    const file = makeReport({ withAuthority: false });
    expect(buildAuthorityView(file)).toBeUndefined();
    expect(terminal(file)).not.toContain("Authority");
    expect(markdown(file)).not.toContain("## Authority");
  });

  it("says 'change group' for ONE and 'change groups' otherwise", () => {
    // `Authority (1 change groups)` shipped in the first authority golden. The
    // noun has one owner now, so this pins both arms of it rather than the one
    // that was wrong.
    const one = makeReport({
      groups: [
        {
          change_group_id: "cg_single",
          paths: [{ path: "src/a.ts", reason_codes: ["scope.path_within_declared_scope"] }],
        },
      ],
    });
    expect(terminal(one)).toContain("Authority (1 change group)");
    expect(terminal(one)).not.toContain("1 change groups");

    const two = makeReport({
      groups: [
        {
          change_group_id: "cg_one",
          paths: [{ path: "src/a.ts", reason_codes: ["scope.path_within_declared_scope"] }],
        },
        {
          change_group_id: "cg_two",
          paths: [{ path: "src/b.ts", reason_codes: ["scope.path_within_declared_scope"] }],
        },
      ],
    });
    expect(terminal(two)).toContain("Authority (2 change groups)");
  });

  it("says 'more change group' when exactly ONE row is hidden", () => {
    // The display cap is 20, so 21 groups hide exactly one. The plural was
    // hardcoded here too.
    const groups: Group[] = Array.from({ length: 21 }, (_, i) => ({
      change_group_id: `cg_${String(i).padStart(3, "0")}`,
      paths: [{ path: `src/f${String(i)}.ts`, reason_codes: ["scope.path_within_declared_scope"] }],
    }));
    const file = makeReport({ groups });
    expect(terminal(file)).toContain("... and 1 more change group.");
    expect(terminal(file)).not.toContain("1 more change groups");
    expect(markdown(file)).toContain("... and 1 more change group.");
    expect(markdown(file)).not.toContain("1 more change groups");

    // Built explicitly rather than spread from `groups[0]`: indexed access is
    // `T | undefined` here, so the spread would make `paths` optional and the
    // result is not a `Group`.
    const twoHidden = makeReport({
      groups: [
        ...groups,
        {
          change_group_id: "cg_x",
          paths: [{ path: "src/x.ts", reason_codes: ["scope.path_within_declared_scope"] }],
        },
      ],
    });
    expect(terminal(twoHidden)).toContain("... and 2 more change groups.");
  });

  it("prints the section for an evaluation that found nothing", () => {
    // The OTHER state: binding present with `integrity_events: []` means
    // authority was evaluated and had no subjects, which is a fact worth
    // reporting rather than silence.
    const file = makeReport({ groups: [] });
    const view = buildAuthorityView(file);
    expect(view).toBeDefined();
    expect(view?.groupCount).toBe(0);
    expect(terminal(file)).toContain("Authority (0 change groups)");
    expect(terminal(file)).toContain(
      "No change group violated a constraint in the scope you declared.",
    );
  });
});

// =============================================================================
// Three derivations, three statements
// =============================================================================

describe("classification counts are DISJOINT", () => {
  it("counts a rename once, as the worse of its two aliases", () => {
    const rename: Group = {
      change_group_id: "cg_rename",
      paths: [
        { path: "src/a.ts", reason_codes: ["scope.path_within_declared_scope"] },
        { path: "vendor/a.ts", reason_codes: ["scope.path_outside_declared_scope"] },
      ],
    };
    const view = buildAuthorityView(makeReport({ groups: [rename] }));
    expect(view?.classificationCounts).toEqual({
      within_scope: 0,
      outside_scope: 1,
      protected: 0,
      unclassified: 0,
    });
    expect(view?.groupCount).toBe(1);
  });

  it("sums the buckets to the group count", () => {
    const view = buildAuthorityView(
      makeReport({
        groups: [INSIDE, OUTSIDE, PROTECTED].sort((a, b) =>
          a.change_group_id < b.change_group_id ? -1 : 1,
        ),
      }),
    );
    const counts = view?.classificationCounts;
    expect(counts).toBeDefined();
    if (counts === undefined) return;
    const total =
      counts.within_scope + counts.outside_scope + counts.protected + counts.unclassified;
    expect(total + (view?.notClassifiedCount ?? 0)).toBe(view?.groupCount);
  });
});

describe("an in-scope deletion of a deletion-denied path is reported on BOTH axes", () => {
  // The case that nearly shipped wrong twice: once counted as inside and not a
  // violation, once as a violation and therefore outside. Both are false.
  const file = makeReport({ groups: [DELETED_IN_SCOPE] });

  it("counts as inside on the path axis", () => {
    expect(buildAuthorityView(file)?.classificationCounts.within_scope).toBe(1);
    expect(buildAuthorityView(file)?.classificationCounts.outside_scope).toBe(0);
  });

  it("and appears as a scope violation on the violation axis", () => {
    expect(buildAuthorityView(file)?.violationCount).toBe(1);
  });

  it("and receives rollback guidance", () => {
    const assessment = recoveryAssessment(file);
    expect(assessment.kind).toBe("offerable");
    expect(terminal(file)).toContain("viberevert rollback --apply --only src/migrations/0001.sql");
  });

  it("INVARIANT: path classification and scope-constraint violation are orthogonal", () => {
    // The same group is inside the declared paths AND faulted. Both are true,
    // and the output has to say both without contradicting itself.
    //
    // It used to say "1 change group left the scope you declared" beside
    // "Standing: inside the scope you declared", which is self-contradictory:
    // this path never left the scope, it violated a limit the same scope
    // declares. The sentence now names the CONSTRAINT, so the two axes read as
    // two facts rather than as a disagreement.
    const out = terminal(file);
    expect(out).toContain("1 inside the scope you declared");
    expect(out).toContain("Standing: inside the scope you declared");
    expect(out).toContain(
      "1 change group violated a constraint in the scope you declared, and nothing has cleared it.",
    );
    // And it must not reacquire the wording that caused the contradiction.
    expect(out).not.toContain("left the scope you declared");
  });

  it("states the same sentence in Markdown, byte for byte", () => {
    // One owner for the sentence, so a reader comparing the two surfaces sees
    // one claim rather than two that happen to agree today.
    expect(markdown(file)).toContain(
      "1 change group violated a constraint in the scope you declared, and nothing has cleared it.",
    );
  });
});

describe("a waived violation is separated from an unresolved one", () => {
  const waived: Group = { ...OUTSIDE, waived_by_sequence: 3 };
  const file = makeReport({
    groups: [waived],
    applied: [{ sequence: 3, event_digest: WAIVER_DIGEST, application: "ALLOW_ONCE" }],
  });

  it("is excluded from the unresolved count and named separately", () => {
    const view = buildAuthorityView(file);
    expect(view?.violationCount).toBe(0);
    expect(view?.waivedViolationCount).toBe(1);
  });

  it("is not offered as a scope-recovery candidate", () => {
    // Deliberately NOT "not offered for removal": an ALLOW_ONCE clears the
    // recovery candidacy and does not override an independently matched
    // project-policy DENY.
    expect(recoveryAssessment(file).kind).toBe("nothing_to_recover");
    expect(terminal(file)).not.toContain("viberevert rollback --apply");
  });

  it("still shows the group with its classification", () => {
    const out = terminal(file);
    expect(out).toContain("1 change group was cleared by a waiver you recorded.");
    expect(out).toContain("[~] cg_outside");
  });
});

// =============================================================================
// The widening count
// =============================================================================

describe("the widening sentence", () => {
  it("names a widening once, in the singular", () => {
    const file = makeReport({
      groups: [INSIDE],
      applied: [
        { sequence: 2, event_digest: EXPANSION_DIGEST, application: "EXPAND_SESSION_SCOPE" },
      ],
    });
    expect(buildAuthorityView(file)?.wideningCount).toBe(1);
    expect(terminal(file)).toContain("The declared scope was widened once during this session.");
  });

  it("IGNORES an ALLOW_ONCE, which widens nothing", () => {
    const file = makeReport({
      groups: [{ ...OUTSIDE, waived_by_sequence: 3 }],
      applied: [{ sequence: 3, event_digest: WAIVER_DIGEST, application: "ALLOW_ONCE" }],
    });
    const view = buildAuthorityView(file);
    expect(view?.appliedCount).toBe(1);
    expect(view?.wideningCount).toBe(0);
    expect(view?.waiverCount).toBe(1);
    expect(terminal(file)).not.toContain("widened");
    expect(terminal(file)).toContain("You recorded 1 waiver after the session ended.");
  });

  it("separates the two in a mixed binding", () => {
    const file = makeReport({
      groups: [{ ...OUTSIDE, waived_by_sequence: 3 }],
      applied: [
        { sequence: 3, event_digest: WAIVER_DIGEST, application: "ALLOW_ONCE" },
        { sequence: 6, event_digest: EXPANSION_DIGEST, application: "EXPAND_SESSION_SCOPE" },
      ],
    });
    const view = buildAuthorityView(file);
    expect(view?.wideningCount).toBe(1);
    expect(view?.waiverCount).toBe(1);
    expect(terminal(file)).toContain("The declared scope was widened once during this session.");
  });

  it("says nothing about widening when nothing was applied", () => {
    expect(terminal(makeReport({ groups: [INSIDE] }))).not.toContain("widened");
  });
});

// =============================================================================
// The selector guard
// =============================================================================

describe("the violation summary states which of FOUR histories happened", () => {
  // `violationCount` and `waivedViolationCount` are independent, so four
  // combinations exist and each is a different fact. The sentence took ONE
  // count until M 0.9.0 step 15, which made a cleared violation read as "no
  // change group violated a constraint" directly above "1 change group was
  // cleared by a waiver you recorded": two statements that contradict.
  const CLEAN: Group = {
    change_group_id: "cg_clean",
    paths: [{ path: "src/ok.ts", reason_codes: ["scope.path_within_declared_scope"] }],
  };
  const SECOND_OUTSIDE: Group = {
    change_group_id: "cg_outside_two",
    paths: [{ path: "vendor/c.ts", reason_codes: ["scope.path_outside_declared_scope"] }],
  };
  const WAIVED = { ...OUTSIDE, waived_by_sequence: 3 };
  const APPLIED = [
    { sequence: 3, event_digest: WAIVER_DIGEST, application: "ALLOW_ONCE" },
  ] as const;

  const NONE = "No change group violated a constraint in the scope you declared.";
  const ALL_CLEARED = "No scope-constraint violations remain unresolved.";

  it("0 unresolved, 0 waived: nothing violated anything", () => {
    const file = makeReport({ groups: [CLEAN] });
    for (const out of [terminal(file), markdown(file)]) {
      expect(out).toContain(NONE);
      expect(out).not.toContain(ALL_CLEARED);
      expect(out).not.toContain("cleared by a waiver you recorded");
    }
  });

  it("0 unresolved, 1 waived: nothing REMAINS, and the history is kept", () => {
    const file = makeReport({ groups: [WAIVED], applied: [...APPLIED] });
    for (const out of [terminal(file), markdown(file)]) {
      // The false sentence must be absent: a violation DID occur here.
      expect(out).not.toContain(NONE);
      expect(out).toContain(ALL_CLEARED);
      // And the cleared count still explains the history beside it.
      expect(out).toContain("1 change group was cleared by a waiver you recorded.");
    }
  });

  it("2 unresolved, 0 waived: the existing wording, unchanged", () => {
    const file = makeReport({ groups: [OUTSIDE, SECOND_OUTSIDE] });
    for (const out of [terminal(file), markdown(file)]) {
      expect(out).toContain(
        "2 change groups violated constraints in the scope you declared, and nothing has cleared them.",
      );
      expect(out).not.toContain("cleared by a waiver you recorded");
    }
  });

  it("1 unresolved, 1 waived: states what is OPEN, not what nothing cleared", () => {
    const file = makeReport({ groups: [WAIVED, SECOND_OUTSIDE], applied: [...APPLIED] });
    for (const out of [terminal(file), markdown(file)]) {
      expect(out).toContain("1 change group still has an unresolved scope-constraint violation.");
      expect(out).toContain("1 change group was cleared by a waiver you recorded.");
      // "nothing has cleared them" is true only of the unresolved groups and
      // reads as a contradiction beside a cleared count, so the mixed case must
      // not use it.
      expect(out).not.toContain("nothing has cleared");
      expect(out).not.toContain(NONE);
      expect(out).not.toContain(ALL_CLEARED);
    }
  });

  it("pluralizes the mixed case", () => {
    const third: Group = {
      change_group_id: "cg_outside_three",
      paths: [{ path: "vendor/d.ts", reason_codes: ["scope.path_outside_declared_scope"] }],
    };
    // Sorted by `change_group_id` ascending, which the schema REFUSES to
    // accept otherwise: `cg_outside_three` sorts before `cg_outside_two`.
    const file = makeReport({
      groups: [WAIVED, third, SECOND_OUTSIDE],
      applied: [...APPLIED],
    });
    expect(terminal(file)).toContain(
      "2 change groups still have unresolved scope-constraint violations.",
    );
  });

  it("0 unresolved, 0 waived, 1 BUDGET exceeded: names the aggregate, singular", () => {
    // The group sentence was literally true here and still misleading: an
    // aggregate breach belongs to no single group, yet "No change group
    // violated a constraint in the scope you declared" sat directly above
    // "you allowed 1, the session produced 3" for a limit the scope declared.
    const file = makeReport({
      groups: [CLEAN],
      budget: {
        constraint: "max_files",
        limit: 1,
        actual: 3,
        contributing_change_group_ids: ["cg_clean"],
      },
    });
    for (const out of [terminal(file), markdown(file)]) {
      expect(out).toContain(
        "No individual change group violated a scope constraint, but the session exceeded its declared limit.",
      );
      expect(out).not.toContain(NONE);
      // SINGULAR, because exactly one budget was exceeded.
      expect(out).not.toContain("its declared limits");
    }
  });

  it("0 unresolved, 1 waived, 1 budget exceeded: a waiver settles NEITHER", () => {
    // The load-bearing case. `ALLOW_ONCE` clears individual candidacy and has
    // no effect on an aggregate breach, so the all-waived wording must not
    // imply the limits were settled too.
    const file = makeReport({
      groups: [WAIVED],
      applied: [...APPLIED],
      budget: {
        constraint: "max_files",
        limit: 1,
        actual: 3,
        contributing_change_group_ids: ["cg_outside"],
      },
    });
    for (const out of [terminal(file), markdown(file)]) {
      expect(out).toContain(
        "No individual scope-constraint violations remain unresolved, but the session exceeded its declared limit.",
      );
      expect(out).not.toContain(ALL_CLEARED);
      expect(out).toContain("1 change group was cleared by a waiver you recorded.");
    }
  });

  it("uses the SHARED noun on the aggregate-limit line", () => {
    // `change group(s)` was the last site bypassing `changeGroupNoun`, and
    // fixture 4 is the first golden that renders this line at all.
    const one = makeReport({
      groups: [CLEAN],
      budget: {
        constraint: "max_files",
        limit: 1,
        actual: 2,
        contributing_change_group_ids: ["cg_clean"],
      },
    });
    for (const out of [terminal(one), markdown(one)]) {
      expect(out).toContain("across 1 change group.");
      expect(out).not.toContain("change group(s)");
    }
    const many = makeReport({
      groups: [CLEAN, SECOND_OUTSIDE],
      budget: {
        constraint: "max_files",
        limit: 1,
        actual: 3,
        contributing_change_group_ids: ["cg_clean", "cg_outside_two"],
      },
    });
    for (const out of [terminal(many), markdown(many)]) {
      expect(out).toContain("across 2 change groups.");
      expect(out).not.toContain("change group(s)");
    }
  });

  it("offers recovery for ONLY the unresolved group in a mixed history", () => {
    const file = makeReport({ groups: [WAIVED, SECOND_OUTSIDE], applied: [...APPLIED] });
    const recovery = recoveryAssessment(file);
    expect(recovery.kind).toBe("offerable");
    if (recovery.kind !== "offerable") return;
    // The waived group's alias must NOT be selectable: a waiver removes
    // recovery candidacy without rewriting history.
    expect(recovery.groups).toEqual(["cg_outside_two"]);
    expect(recovery.selectors).toEqual(["vendor/c.ts"]);
    expect(terminal(file)).toContain("--only vendor/c.ts");
    // The waived group still gets its own ROW, correctly: a waiver clears
    // recovery candidacy, it does not hide what happened. What it must not do
    // is appear in the suggested command.
    expect(terminal(file)).toContain("vendor/b.ts");
    expect(terminal(file)).not.toContain("--only vendor/b.ts");
  });

  it("offers NO command when every violation is waived", () => {
    const file = makeReport({ groups: [WAIVED], applied: [...APPLIED] });
    expect(recoveryAssessment(file).kind).toBe("nothing_to_recover");
    expect(terminal(file)).not.toContain("Next: viberevert rollback");
    expect(markdown(file)).not.toContain("viberevert rollback --apply");
  });
});

describe("the printed selector must be provably exact", () => {
  it("accepts an ordinary repository path", () => {
    expect(isExactSelector("src/auth/login.ts")).toBe(true);
    expect(isExactSelector("a.ts")).toBe(true);
    expect(isExactSelector("a-b_c.d/e.ts")).toBe(true);
  });

  it("refuses every glob metacharacter", () => {
    // `--only` matches through picomatch with everything but negation live, so
    // a path carrying one of these would select something other than itself.
    for (const hostile of [
      "src/*.ts",
      "src/a?.ts",
      "src/a[1].ts",
      "src/{a,b}.ts",
      "src/a+(b).ts",
      "src/@(a).ts",
      "src/!(a).ts",
      "src/a).ts",
      "src/a(b.ts",
    ]) {
      expect(isExactSelector(hostile), `${hostile} must be refused`).toBe(false);
    }
  });

  it("refuses shell-hostile and leading-dash paths", () => {
    for (const hostile of [
      "src/a b.ts", // would split into two arguments
      'src/a".ts',
      "src/a'.ts",
      "src/a;rm -rf.ts",
      "src/a$(id).ts",
      "src/a`id`.ts",
      "-rf", // would read as an option
      "/etc/passwd", // absolute
      "src/a\\b.ts", // a backslash is glob-significant AND not canonical
      "src/a\nb.ts",
      "src/a‮b.ts",
    ]) {
      expect(isExactSelector(hostile), `${hostile} must be refused`).toBe(false);
    }
  });

  it("names the groups but prints no command when no alias is safe", () => {
    const hostile: Group = {
      change_group_id: "cg_hostile",
      paths: [{ path: "src/a[1].ts", reason_codes: ["scope.path_outside_declared_scope"] }],
    };
    const file = makeReport({ groups: [hostile] });
    expect(recoveryAssessment(file).kind).toBe("not_exact");
    const out = terminal(file);
    expect(out).toContain("cg_hostile");
    expect(out).toContain("No exact selector reaches these change groups");
    expect(out).not.toContain("viberevert rollback --apply");
  });

  it("REGRESSION: recommends a preview the CLI actually accepts, never --dry-run", () => {
    // `rollback` registers --apply, --force, --json, --markdown, --only,
    // --except, --finding and --risk. It has NO --dry-run, so the previous
    // copy named a next action Clipanion rejects, which is a gate 11 failure:
    // a refusal has to name an action the user can run.
    const hostile: Group = {
      change_group_id: "cg_preview",
      paths: [{ path: "src/a[1].ts", reason_codes: ["scope.path_outside_declared_scope"] }],
    };
    const file = makeReport({ groups: [hostile] });
    expect(recoveryAssessment(file).kind).toBe("not_exact");
    const out = terminal(file);
    expect(out).not.toContain("--dry-run");
    expect(out).toContain("without `--apply`");
    expect(out).toContain("narrow it with the available selectors");
  });

  it("refuses an alias that names TWO groups", () => {
    // The allowlist alone does not establish uniqueness: path uniqueness is
    // refined WITHIN a group, and nothing forbids the same alias appearing in
    // two groups, so a schema-valid report can carry an ambiguous alias.
    const shared = "src/shared.ts";
    const first: Group = {
      change_group_id: "cg_one",
      paths: [{ path: shared, reason_codes: ["scope.path_outside_declared_scope"] }],
    };
    const second: Group = {
      change_group_id: "cg_two",
      paths: [{ path: shared, reason_codes: ["scope.path_outside_declared_scope"] }],
    };
    const file = makeReport({ groups: [first, second] });
    expect(isExactSelector(shared)).toBe(true);
    expect(recoveryAssessment(file).kind).toBe("not_exact");
  });

  /**
   * The mixed case: one violating group a selector CAN name, one it cannot.
   *
   * Every other `not_exact` test above makes EVERY violating group unusable, so
   * none of them reaches the branch the contract calls the worse failure: a
   * partial command, covering only the groups the renderer could name,
   * presented as the fix.
   *
   * Both orders run, because they are not the same code path.
   * `recoveryAssessment` accumulates one selector per group as it walks the
   * violating ids in sorted order, so when the unusable group sorts FIRST the
   * function refuses before any selector exists, and when it sorts SECOND a
   * valid selector is already held and has to be discarded rather than escape
   * as a partial command. The ids carry the order: the assessment sorts by
   * `change_group_id`, and the schema requires the stored groups to be sorted
   * and unique. The two paths stay fixed, so the aliases under test do not
   * change between the cases.
   *
   * The `session-recovery-not-exact` fixture pins these same two paths end to
   * end through the real producer, but its ids put the unusable group first, so
   * it exercises one order only. The ordering proof therefore lives here.
   */
  describe.each([
    { order: "unusable alias sorts FIRST", usableId: "cg_b_usable", unusableId: "cg_a_unusable" },
    { order: "usable alias sorts FIRST", usableId: "cg_a_usable", unusableId: "cg_b_unusable" },
  ])("no partial command survives the mixed case ($order)", ({ usableId, unusableId }) => {
    const USABLE_PATH = "src/generated/schema.ts";
    const UNUSABLE_PATH = "src/generated/api+types.ts";

    const usableGroup: Group = {
      change_group_id: usableId,
      paths: [{ path: USABLE_PATH, reason_codes: ["scope.path_denied"] }],
    };
    const unusableGroup: Group = {
      change_group_id: unusableId,
      paths: [{ path: UNUSABLE_PATH, reason_codes: ["scope.path_denied"] }],
    };
    const both: readonly Group[] = [usableGroup, unusableGroup].sort((a, b) =>
      a.change_group_id < b.change_group_id ? -1 : 1,
    );

    it("POSITIVE CONTROL: the usable group ALONE is offerable", () => {
      expect(isExactSelector(USABLE_PATH)).toBe(true);
      const file = makeReport({ groups: [usableGroup] });
      const assessment = recoveryAssessment(file);
      if (assessment.kind !== "offerable") {
        throw new Error(`expected offerable, got ${assessment.kind}`);
      }
      expect(assessment.groups).toStrictEqual([usableId]);
      expect(assessment.selectors).toStrictEqual([USABLE_PATH]);
      expect(terminal(file)).toContain(`--only ${USABLE_PATH}`);
    });

    it("adding the unusable group turns the SAME report not_exact", () => {
      expect(isExactSelector(UNUSABLE_PATH)).toBe(false);
      const assessment = recoveryAssessment(makeReport({ groups: both }));
      if (assessment.kind !== "not_exact") {
        throw new Error(`expected not_exact, got ${assessment.kind}`);
      }
      // Both stay named. A refusal that dropped the group it could not name
      // would hide half the violation instead of declining to act on it.
      expect(assessment.groups).toStrictEqual([usableId, unusableId].sort());
    });

    it("neither renderer offers a partial command, and both keep the preview guidance", () => {
      const file = makeReport({ groups: both });
      for (const out of [terminal(file), markdown(file)]) {
        expect(out).toContain(usableId);
        expect(out).toContain(unusableId);
        // No selector for EITHER path: the usable one is withheld too.
        expect(out).not.toContain("--only");
        expect(out).not.toContain("--dry-run");
        expect(out).toContain("No exact selector reaches these change groups");
        expect(out).toContain("without `--apply`");
        expect(out).toContain("narrow it with the available selectors");
      }
    });
  });

  it("prints the selector UNQUOTED, because single quotes are not quoting on cmd.exe", () => {
    const file = makeReport({ groups: [OUTSIDE] });
    const out = terminal(file);
    expect(out).toContain("--only vendor/b.ts");
    expect(out).not.toContain("--only 'vendor/b.ts'");
    expect(out).not.toContain('--only "vendor/b.ts"');
  });

  it("says recovery is unavailable rather than suggesting a command", () => {
    const file = makeReport({ groups: [OUTSIDE], rollbackAvailable: false });
    expect(recoveryAssessment(file).kind).toBe("rollback_unavailable");
    expect(terminal(file)).toContain("Recovery is not available");
  });
});

// =============================================================================
// Release gate 10 and principle 12
// =============================================================================

describe("progressive disclosure: the human output carries no machine vocabulary", () => {
  const file = makeReport({
    groups: [OUTSIDE, PROTECTED, DELETED_IN_SCOPE].sort((a, b) =>
      a.change_group_id < b.change_group_id ? -1 : 1,
    ),
    applied: [
      { sequence: 2, event_digest: EXPANSION_DIGEST, application: "EXPAND_SESSION_SCOPE" },
      { sequence: 4, event_digest: WAIVER_DIGEST, application: "ALLOW_ONCE" },
    ],
    budget: {
      constraint: "max_files",
      limit: 2,
      actual: 3,
      contributing_change_group_ids: ["cg_deleted", "cg_outside"],
    },
  });

  it("the fixture's rule ids are disjoint from the reason-code registry", () => {
    // Guards the assertion below rather than the product. A user may
    // legitimately name a rule exactly `scope.path_denied`, and a renderer
    // printing THAT is printing the user's own string, not leaking a code. The
    // invariant is that the renderer never emits the `reason_codes` field
    // verbatim as system copy, so the fixture has to be controlled.
    const ruleIds = (file.integrity_events ?? []).flatMap((event) =>
      event.findings.map((finding) => finding.rule_id),
    );
    for (const id of ruleIds) {
      expect(REASON_CODES as readonly string[]).not.toContain(id);
    }
  });

  it("prints no registered reason code", () => {
    for (const out of [terminal(file), markdown(file)]) {
      for (const code of REASON_CODES) {
        expect(out, `must not print the reason code ${code}`).not.toContain(code);
      }
      expect(out).not.toContain("reason_codes");
    }
  });

  it("prints no digest and no expansion vocabulary", () => {
    for (const out of [terminal(file), markdown(file)]) {
      expect(out).not.toContain(AUTHORITY_DIGEST);
      expect(out).not.toContain(SCOPE_DIGEST);
      expect(out).not.toContain(EXPANSION_DIGEST);
      expect(out).not.toContain(WAIVER_DIGEST);
      expect(out).not.toContain("initial_authority_digest");
      expect(out).not.toContain("governing_scope_digest");
      expect(out).not.toContain("applied_authority_events");
      expect(out).not.toContain("ALLOW_ONCE");
      expect(out).not.toContain("EXPAND_SESSION_SCOPE");
      expect(out).not.toContain("waived_by_sequence");
    }
  });

  it("makes every claim HISTORICAL, never preventive", () => {
    // Principle 12 and release gate 11. No 0.9 surface gates a write before it
    // happens, so nothing may be described as blocked or stopped.
    for (const out of [terminal(file), markdown(file)]) {
      for (const forbidden of ["blocked", "prevented", "stopped", "was not written"]) {
        expect(out.toLowerCase(), `must not claim "${forbidden}"`).not.toContain(forbidden);
      }
    }
  });
});

// =============================================================================
// Evidence, not only conclusions
// =============================================================================

describe("the section renders evidence", () => {
  const file = makeReport({
    groups: [OUTSIDE],
    // Sorted by (rule_id, affected_paths), which the event schema refines.
    // `scope-` sorts before `secrets` on the hyphen.
    findings: [
      {
        rule_id: "scope-expansion.unrelated",
        affected_paths: ["vendor/b.ts"],
        eligibility: "context_only",
        attributed_change_group_ids: ["cg_outside"],
      },
      {
        rule_id: "secrets.aws-key",
        affected_paths: ["vendor/b.ts"],
        eligibility: "authoritative_policy_eligible",
        attributed_change_group_ids: ["cg_outside"],
      },
    ],
  });

  it("names every alias of a group", () => {
    expect(terminal(file)).toContain("Paths: vendor/b.ts");
  });

  it("separates eligible signals from CONTEXT-ONLY ones", () => {
    // The step-8 control. Task-text drift reads the intent string, and intent
    // is never an authoritative policy input, so its findings are carried as
    // context and must be LABELLED as context. A reader who saw them beside
    // the eligible rules with no distinction would believe the decision rested
    // on them.
    const out = terminal(file);
    expect(out).toContain("Signals: secrets.aws-key");
    expect(out).toContain("Context only: scope-expansion.unrelated");
  });

  it("states what the policy concluded in plain English", () => {
    expect(terminal(file)).toContain("Policy: you have not configured a project policy");
  });

  it("reports a budget overrun with its limit and its actual", () => {
    const withBudget = makeReport({
      groups: [INSIDE],
      budget: {
        constraint: "max_files",
        limit: 2,
        actual: 7,
        contributing_change_group_ids: ["cg_inside"],
      },
    });
    expect(terminal(withBudget)).toContain(
      "Limit max_files: you allowed 2, the session produced 7 across 1 change group.",
    );
  });
});

// =============================================================================
// Bounded human output, complete JSON
// =============================================================================

describe("the row list is bounded", () => {
  function manyGroups(count: number): readonly Group[] {
    return Array.from({ length: count }, (_, i) => ({
      change_group_id: `cg_${String(i).padStart(4, "0")}`,
      paths: [
        {
          path: `src/f${String(i).padStart(4, "0")}.ts`,
          reason_codes: ["scope.path_within_declared_scope"],
        },
      ],
    }));
  }

  it("caps the rows and names the remainder as a count", () => {
    const total = AUTHORITY_GROUP_DISPLAY_CAP + 7;
    const file = makeReport({ groups: manyGroups(total) });
    const view = buildAuthorityView(file);
    expect(view?.rows).toHaveLength(AUTHORITY_GROUP_DISPLAY_CAP);
    expect(view?.hiddenRowCount).toBe(7);
    expect(view?.groupCount).toBe(total);
    expect(terminal(file)).toContain("... and 7 more change groups. Use --json for all of them.");
  });

  it("keeps the counts COMPLETE even when the rows are capped", () => {
    const total = AUTHORITY_GROUP_DISPLAY_CAP + 7;
    const view = buildAuthorityView(makeReport({ groups: manyGroups(total) }));
    expect(view?.classificationCounts.within_scope).toBe(total);
  });

  it("orders unresolved violations first, so the cap never hides one", () => {
    const filler = manyGroups(AUTHORITY_GROUP_DISPLAY_CAP + 5);
    const groups = [...filler, OUTSIDE].sort((a, b) =>
      a.change_group_id < b.change_group_id ? -1 : 1,
    );
    const view = buildAuthorityView(makeReport({ groups }));
    expect(view?.rows[0]?.changeGroupId).toBe("cg_outside");
    expect(view?.rows[0]?.rank).toBe(0);
  });
});

// =============================================================================
// Threshold immunity
// =============================================================================

describe("threshold filtering cannot hide a scope violation", () => {
  it("renders the section identically at every threshold", () => {
    // `applyThreshold` rebuilds `report.results` and spreads the rest of the
    // wrapper, so the binding and the events pass through untouched. This is
    // threshold immunity by construction rather than by a guard.
    const file = makeReport({ groups: [OUTSIDE] });
    const plain = renderTerminal({ file, productVersion: "0.9.0-beta.0" });
    const filtered = renderTerminal({
      file,
      productVersion: "0.9.0-beta.0",
      threshold: "critical",
    });
    for (const out of [plain, filtered]) {
      expect(out).toContain(
        "1 change group violated a constraint in the scope you declared, and nothing has cleared it.",
      );
      expect(out).toContain("--only vendor/b.ts");
    }
  });
});

// =============================================================================
// Both renderers agree
// =============================================================================

describe("the two human renderers state the same facts", () => {
  const file = makeReport({
    groups: [OUTSIDE, DELETED_IN_SCOPE].sort((a, b) =>
      a.change_group_id < b.change_group_id ? -1 : 1,
    ),
    applied: [{ sequence: 2, event_digest: EXPANSION_DIGEST, application: "EXPAND_SESSION_SCOPE" }],
  });

  it("agrees on the widening, the counts and the suggested command", () => {
    const term = terminal(file);
    const md = markdown(file);
    for (const out of [term, md]) {
      expect(out).toContain("widened once during this session");
      expect(out).toContain(
        "2 change groups violated constraints in the scope you declared, and nothing has cleared them.",
      );
      expect(out).toContain("--only src/migrations/0001.sql --only vendor/b.ts");
    }
  });

  it("NAMES the axis a group is or is not violating, in markdown", () => {
    // `: not a violation` beside `Policy: your policy does not allow it` reads
    // as a contradiction until you know the two are orthogonal. The axis is
    // named now, which is what makes both lines readable together.
    const clean = makeReport({
      groups: [
        {
          change_group_id: "cg_clean",
          paths: [{ path: "src/a.ts", reason_codes: ["scope.path_within_declared_scope"] }],
        },
      ],
    });
    expect(markdown(clean)).toContain("not a scope-constraint violation");
    expect(markdown(clean)).not.toMatch(/: not a violation$/m);

    const faulted = makeReport({ groups: [OUTSIDE] });
    expect(markdown(faulted)).toContain("unresolved scope-constraint violation");
    expect(markdown(faulted)).not.toMatch(/: unresolved$/m);

    // The third state names the axis too. Bare `cleared by a waiver` beside a
    // policy line invites the reader to think the DECISION was cleared, which
    // `ALLOW_ONCE` explicitly does not do.
    const waived = makeReport({
      groups: [{ ...OUTSIDE, waived_by_sequence: 3 }],
      applied: [{ sequence: 3, event_digest: WAIVER_DIGEST, application: "ALLOW_ONCE" }],
    });
    expect(markdown(waived)).toContain("scope-constraint violation cleared by a waiver");
    expect(markdown(waived)).not.toMatch(/: cleared by a waiver$/m);
  });

  it("escapes a path in markdown as a code span, never as escaped prose", () => {
    const hostile: Group = {
      change_group_id: "cg_md",
      paths: [{ path: "src/a_b*c.ts", reason_codes: ["scope.path_outside_declared_scope"] }],
    };
    const md = markdown(makeReport({ groups: [hostile] }));
    // Inside a code span, so the markdown-active characters stay literal.
    expect(md).toContain("`src/a_b*c.ts`");
    // And no command, because the alias is not an exact selector.
    expect(md).toContain("No exact selector reaches these change groups");
  });

  it("REGRESSION: recommends a preview the CLI actually accepts, never --dry-run", () => {
    // The terminal half of this is asserted beside the other `not_exact`
    // cases. Both renderers carried the same wrong option, so both are pinned:
    // one renderer corrected alone would make the two reports disagree about
    // what the user should run.
    const hostile: Group = {
      change_group_id: "cg_md_preview",
      paths: [{ path: "src/a[1].ts", reason_codes: ["scope.path_outside_declared_scope"] }],
    };
    const md = markdown(makeReport({ groups: [hostile] }));
    expect(md).not.toContain("--dry-run");
    expect(md).toContain("without `--apply`");
    expect(md).toContain("narrow it with the available selectors");
  });
});
