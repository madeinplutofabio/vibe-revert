// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 12: the reason-code carrier partition, and the classification
// axis recovered from stored path codes.
//
// What these prove is narrow and load-bearing: that the two stored reason-code
// positions admit exactly the codes they should, that the three carrier sets
// really do partition the registry, and that classification and violation
// candidacy stay ORTHOGONAL rather than one being derived from the other.

import {
  authorityViolationCandidacy,
  classificationFromPathCodes,
  EVENT_ONLY_REASON_CODES,
  EXPANSION_OUTCOME_CODES,
  type GroupEvidence,
  groupClassification,
  INTEGRITY_EVENT_REASON_CODES,
  PATH_EVIDENCE_REASON_CODES,
  PathEvidenceSchema,
  REASON_CODE_CARRIER,
  REASON_CODES,
  type ReasonCode,
  sortedUniqueIntegrityEventCodes,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

describe("the carrier table partitions the registry", () => {
  it("declares a carrier for every registered code and nothing else", () => {
    // Both directions. A code added to the registry without a carrier would
    // otherwise land in no stored domain at all, which is worse than landing
    // in the wrong one: it would be unwritable with no error saying why.
    expect(Object.keys(REASON_CODE_CARRIER).sort()).toEqual([...REASON_CODES].sort());
  });

  it("partitions 13 codes into 6 path, 5 event-only and 2 expansion-outcome", () => {
    expect(PATH_EVIDENCE_REASON_CODES).toHaveLength(6);
    expect(EVENT_ONLY_REASON_CODES).toHaveLength(5);
    expect(EXPANSION_OUTCOME_CODES).toHaveLength(2);
    expect(REASON_CODES).toHaveLength(13);

    // Disjoint and exhaustive, stated as one assertion rather than three
    // lengths that happen to sum. The earlier design draft said "six, eleven
    // and two, partitioning all thirteen", which is not a partition: 11
    // ALREADY CONTAINS the 6.
    const union = new Set<ReasonCode>([
      ...PATH_EVIDENCE_REASON_CODES,
      ...EVENT_ONLY_REASON_CODES,
      ...EXPANSION_OUTCOME_CODES,
    ]);
    expect(union.size).toBe(REASON_CODES.length);
    expect([...union].sort()).toEqual([...REASON_CODES].sort());
  });

  it("makes the event domain the UNION, with path codes a strict subset", () => {
    // The admissibility relationship, asserted rather than assumed. An event
    // summarizes its paths, so every path code is admissible at event level;
    // the reverse is false, and that asymmetry is the whole point of having
    // two domains instead of one.
    expect(INTEGRITY_EVENT_REASON_CODES).toHaveLength(11);
    for (const code of PATH_EVIDENCE_REASON_CODES) {
      expect(INTEGRITY_EVENT_REASON_CODES).toContain(code);
    }
    expect(PATH_EVIDENCE_REASON_CODES.length).toBeLessThan(INTEGRITY_EVENT_REASON_CODES.length);
    for (const code of EXPANSION_OUTCOME_CODES) {
      expect(INTEGRITY_EVENT_REASON_CODES).not.toContain(code);
    }
  });

  it("keeps the expansion namespace property as a cross-check", () => {
    // Step 12 moved this set from a namespace filter to the carrier table. The
    // namespace is still true today, and a code that belonged to a decision
    // record while being named outside `expansion.` would be a naming problem
    // worth catching here rather than a silent widening of a stored domain.
    expect([...EXPANSION_OUTCOME_CODES].sort()).toEqual(
      REASON_CODES.filter((c) => c.startsWith("expansion.")).sort(),
    );
  });
});

describe("the two stored positions refuse codes they cannot explain", () => {
  it("path evidence refuses an event-only code", () => {
    // A budget is not a property of one alias. Before step 12 this parsed.
    const result = PathEvidenceSchema.safeParse({
      path: "src/a.ts",
      reason_codes: ["scope.budget_files_exceeded"],
    });
    expect(result.success).toBe(false);
  });

  it("path evidence refuses an expansion outcome", () => {
    const result = PathEvidenceSchema.safeParse({
      path: "src/a.ts",
      reason_codes: ["expansion.cli_allowed"],
    });
    expect(result.success).toBe(false);
  });

  it("path evidence accepts every path code, and the empty list", () => {
    // Empty stays valid: it is the honest representation of a session with no
    // bound scope, and of a policy-only session where nothing classified the
    // path. Narrowing the DOMAIN must not have narrowed CARDINALITY.
    expect(PathEvidenceSchema.safeParse({ path: "src/a.ts", reason_codes: [] }).success).toBe(true);
    expect(
      PathEvidenceSchema.safeParse({
        path: "src/a.ts",
        reason_codes: [...PATH_EVIDENCE_REASON_CODES].sort(),
      }).success,
    ).toBe(true);
  });

  it("an event refuses an expansion outcome but accepts every other code", () => {
    expect(sortedUniqueIntegrityEventCodes.safeParse(["expansion.cli_denied"]).success).toBe(false);
    expect(
      sortedUniqueIntegrityEventCodes.safeParse([...INTEGRITY_EVENT_REASON_CODES].sort()).success,
    ).toBe(true);
    expect(sortedUniqueIntegrityEventCodes.safeParse([]).success).toBe(true);
  });
});

describe("classification is recovered from path codes, on its own axis", () => {
  it("maps each classifying code to its class", () => {
    expect(classificationFromPathCodes(["scope.path_protected"])).toBe("protected");
    expect(classificationFromPathCodes(["scope.path_denied"])).toBe("outside_scope");
    expect(classificationFromPathCodes(["scope.path_outside_declared_scope"])).toBe(
      "outside_scope",
    );
    expect(classificationFromPathCodes(["scope.path_within_declared_scope"])).toBe("within_scope");
    expect(classificationFromPathCodes(["scope.path_unclassified"])).toBe("unclassified");
  });

  it("returns undefined when nothing classified the path", () => {
    // NOT `within_scope`. With no bound scope the evaluator emits no
    // classification code, and defaulting would assert the path was declared
    // in scope when nothing declared anything.
    expect(classificationFromPathCodes([])).toBeUndefined();
    expect(classificationFromPathCodes(["scope.deletion_denied_path"])).toBeUndefined();
  });

  it("IGNORES scope.deletion_denied_path, which is the orthogonal axis", () => {
    // The decisive case. A deletion denial says nothing about where the path
    // sits in the envelope, so it must not move the classification, and it
    // must not be the only thing that produces one.
    expect(
      classificationFromPathCodes([
        "scope.deletion_denied_path",
        "scope.path_within_declared_scope",
      ]),
    ).toBe("within_scope");
  });

  it("takes the worst alias, so a rename counts once as the worse of the two", () => {
    const group: GroupEvidence = {
      change_group_id: "grp-rename",
      paths: [
        { path: "src/a.ts", reason_codes: ["scope.path_within_declared_scope"] },
        { path: "vendor/a.ts", reason_codes: ["scope.path_outside_declared_scope"] },
      ],
    };
    expect(groupClassification(group)).toBe("outside_scope");
  });

  it("ranks unclassified above within_scope", () => {
    // A group is the atomic unit recovery acts on, so an alias nobody declared
    // must not let the group read as fully declared.
    const group: GroupEvidence = {
      change_group_id: "grp-mixed",
      paths: [
        { path: "docs/a.md", reason_codes: ["scope.path_unclassified"] },
        { path: "src/a.ts", reason_codes: ["scope.path_within_declared_scope"] },
      ],
    };
    expect(groupClassification(group)).toBe("unclassified");
  });
});

describe("an in-scope deletion of a deletion_denied path is BOTH inside and a violation", () => {
  // The sharpest case in the step-12 design review. The first draft derived
  // "crossed" from the classification and would have reported this group as
  // inside the scope and not a violation; the over-correction made the two
  // mutually exclusive and would have reported it as outside the scope. Both
  // are false. The group is inside on the path axis AND faulted on the
  // violation axis, and the two statements are printed separately.
  const group: GroupEvidence = {
    change_group_id: "grp-deleted-in-scope",
    paths: [
      {
        path: "src/migrations/0001.sql",
        reason_codes: ["scope.deletion_denied_path", "scope.path_within_declared_scope"],
      },
    ],
  };

  it("classifies within_scope", () => {
    expect(groupClassification(group)).toBe("within_scope");
  });

  it("and is nonetheless a violation candidate", () => {
    expect(authorityViolationCandidacy(group)).toBe(true);
  });
});
