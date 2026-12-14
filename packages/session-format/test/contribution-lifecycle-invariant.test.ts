// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The contribution entry's lifecycle invariant.
//
// =============================================================================
// The artifact these refines exist for
// =============================================================================
//
// `fixtures/defective-0-9/worktree-deletion-as-modified.json` is a REAL entry,
// captured verbatim from a session run against the shipped producer before the
// classifier was corrected. It is the defect in one object:
//
//   operation: "modified"
//   facets:    []
//   before.worktree: regular      after.worktree: absent
//   content_delta:   one pure removal hunk
//
// A file that vanished, with a removal hunk to prove it, labelled a
// modification. Every piece of evidence in the entry contradicts its own
// verdict, and the schema accepted it. The two lifecycle refines are where
// that becomes unrepresentable.
//
// The empty facet set is a SECOND symptom and is deliberately not policed
// here. Requiring a `modified` entry to carry an attributable facet is an
// attribution rule rather than a lifecycle one, and enforcing it in this
// change would pull checkpoint-fixture realism into a focused deletion
// correction. It is tracked as a separate pre-0.9 hardening task.
//
// Hand-building the fixture was rejected for the reason this project already
// paid for in beta.2: a hand-built artifact encodes this file's idea of the
// defect rather than what the producer actually wrote.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  CONTRIBUTION_FILE_SCHEMA_VERSION,
  deriveChangeGroupId,
  indexPresent,
  type PathState,
  SessionContributionEntrySchema,
  SessionContributionFileAnyVersionSchema,
  SessionContributionFileSchema,
  worktreePresent,
} from "../src/index.js";

const DEFECTIVE: unknown = JSON.parse(
  readFileSync(
    new URL("./fixtures/defective-0-9/worktree-deletion-as-modified.json", import.meta.url),
    "utf8",
  ),
);

const GROUP_ID = `cg_${"a".repeat(64)}`;
const REGULAR: PathState = {
  worktree: { kind: "regular", content_ref: "b".repeat(64), executable: null },
  index: { kind: "entry", mode: "100644", oid: "c".repeat(40) },
};
const GONE: PathState = {
  worktree: { kind: "absent" },
  index: { kind: "entry", mode: "100644", oid: "c".repeat(40) },
};
const NOWHERE: PathState = { worktree: { kind: "absent" }, index: { kind: "absent" } };

function entry(overrides: Record<string, unknown>): unknown {
  return {
    path: "src/a.ts",
    operation: "modified",
    facets: ["content_changed"],
    change_group_id: GROUP_ID,
    before: REGULAR,
    after: REGULAR,
    content_delta: { kind: "none" },
    ...overrides,
  };
}

function messages(value: unknown): string {
  const parsed = SessionContributionEntrySchema.safeParse(value);
  return parsed.success ? "" : parsed.error.issues.map((i) => i.message).join(" | ");
}

// =============================================================================
// The captured artifact
// =============================================================================

describe("the captured defective artifact", () => {
  it("is the shape the diagnosis described", () => {
    // Guards the rejection below from passing for the wrong reason. If this
    // fixture were ever replaced with something that fails for an unrelated
    // reason, the rejection test would still pass and prove nothing.
    const raw = DEFECTIVE as {
      operation: string;
      facets: readonly string[];
      before: { worktree: { kind: string } };
      after: { worktree: { kind: string } };
      content_delta: { kind: string; hunks: readonly { lines: readonly { kind: string }[] }[] };
    };
    expect(raw.operation).toBe("modified");
    expect(raw.facets).toEqual([]);
    expect(raw.before.worktree.kind).toBe("regular");
    expect(raw.after.worktree.kind).toBe("absent");
    expect(raw.content_delta.kind).toBe("text");
    expect(raw.content_delta.hunks[0]?.lines.every((l) => l.kind === "remove")).toBe(true);
  });

  it("is REJECTED by the worktree-presence rule, and says why", () => {
    const parsed = SessionContributionEntrySchema.safeParse(DEFECTIVE);
    expect(parsed.success).toBe(false);
    expect(messages(DEFECTIVE)).toContain("unchanged worktree presence");
  });

  it("is ACCEPTED once its operation is corrected to 'deleted'", () => {
    // The fix, applied to the artifact. `facets: []` stays, and stays correct:
    // a deletion's only fact is its operation, which is what the facet-set
    // doc means by a change captured by `operation` alone.
    const corrected = { ...(DEFECTIVE as Record<string, unknown>), operation: "deleted" };
    expect(SessionContributionEntrySchema.safeParse(corrected).success).toBe(true);
  });
});

// =============================================================================
// R1: a worktree transition is never a modification
// =============================================================================

describe("lifecycle: worktree presence", () => {
  it("refuses 'modified' when the file disappeared", () => {
    expect(messages(entry({ before: REGULAR, after: GONE }))).toContain(
      "unchanged worktree presence",
    );
  });

  it("refuses 'modified' when the file appeared", () => {
    expect(messages(entry({ before: GONE, after: REGULAR }))).toContain(
      "unchanged worktree presence",
    );
  });

  it("refuses it even when an index facet makes it look attributable", () => {
    // A misclassification that ALSO touched the index carries `index_changed`,
    // so it would look attributable to any facet-counting rule, and it is
    // still a lifecycle event wearing the wrong label. The lifecycle rule is
    // what catches it.
    const value = entry({
      before: REGULAR,
      after: { worktree: { kind: "absent" }, index: { kind: "absent" } },
      facets: ["index_changed"],
    });
    expect(messages(value)).toContain("unchanged worktree presence");
  });

  it("accepts 'deleted' and 'added' across the same transitions", () => {
    expect(
      SessionContributionEntrySchema.safeParse(
        entry({ operation: "deleted", before: REGULAR, after: GONE, facets: [] }),
      ).success,
    ).toBe(true);
    expect(
      SessionContributionEntrySchema.safeParse(
        entry({ operation: "added", before: GONE, after: REGULAR, facets: [] }),
      ).success,
    ).toBe(true);
  });
});

// =============================================================================
// R2: the index decides lifecycle only when no file is on either side
// =============================================================================

describe("lifecycle: index presence, nested under 'modified'", () => {
  it("refuses 'modified' when no file exists on either side and the index moved", () => {
    const text = messages(
      entry({
        before: GONE,
        after: NOWHERE,
        facets: ["index_changed"],
        content_delta: { kind: "none" },
      }),
    );
    expect(text).toContain("unchanged index presence");
  });

  it("ACCEPTS 'deleted' for the same states, which is why R2 is nested", () => {
    // Staging a deletion that predated the session. Worktree absent on both
    // sides, index entry gone. A STANDALONE "both absent implies unchanged
    // index presence" rule would make this correct entry unwritable, which is
    // the correction that mattered during review.
    expect(
      SessionContributionEntrySchema.safeParse(
        entry({
          operation: "deleted",
          before: GONE,
          after: NOWHERE,
          facets: ["index_changed"],
          content_delta: { kind: "none" },
        }),
      ).success,
    ).toBe(true);
  });

  it("permits 'modified' when no file exists and the index merely changed content", () => {
    // Index presence unchanged, index CONTENT changed. Exotic but
    // representable, and honestly a modification of the staged record.
    const before: PathState = {
      worktree: { kind: "absent" },
      index: { kind: "entry", mode: "100644", oid: "1".repeat(40) },
    };
    const after: PathState = {
      worktree: { kind: "absent" },
      index: { kind: "entry", mode: "100644", oid: "2".repeat(40) },
    };
    expect(worktreePresent(before)).toBe(false);
    expect(indexPresent(before)).toBe(true);
    expect(
      SessionContributionEntrySchema.safeParse(
        entry({ before, after, facets: ["index_changed"], content_delta: { kind: "none" } }),
      ).success,
    ).toBe(true);
  });
});

// =============================================================================
// The compatibility repair
// =============================================================================
//
// `0.8.0-beta.2` is released and its classifier recorded an unstaged deletion
// as `modified`. The lifecycle refines refuse that entry, which is right for a
// writer and unacceptable for a reader: an affected session is already on a
// user's disk, and refusing it makes `viberevert rollback` throw on exactly
// the sessions that most need it.
//
// So the reader repairs that ONE shape and nothing else. These tests are as
// much about what it REFUSES to repair as about what it fixes.

const SESSION = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const CHECKPOINT = "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const AT = "2026-12-08T10:00:00Z";

/**
 * A contribution file wrapping one raw entry, bypassing every typed builder.
 *
 * `path` is a parameter rather than read back off `rawEntry`: an index access
 * there is wanted in dot form by `useLiteralKeys` and forbidden in dot form by
 * `noPropertyAccessFromIndexSignature`, so no spelling satisfies both tools.
 */
function fileWith(
  rawEntry: Record<string, unknown>,
  path: string = "src/a.ts",
): Record<string, unknown> {
  return {
    schema_version: CONTRIBUTION_FILE_SCHEMA_VERSION,
    session_id: SESSION,
    checkpoint_id: CHECKPOINT,
    before_head_sha: "0".repeat(40),
    after_head_sha: "1".repeat(40),
    captured_at: AT,
    ended_at: AT,
    entries: [{ ...rawEntry, change_group_id: deriveChangeGroupId(SESSION, [path]) }],
  };
}

/** The released defect, as `0.8.0-beta.2` wrote it. */
const RELEASED_DELETION = {
  path: "src/gone.sql",
  operation: "modified",
  facets: [],
  before: {
    worktree: { kind: "regular", content_ref: "d".repeat(64), executable: null },
    index: { kind: "entry", mode: "100644", oid: "e".repeat(40) },
  },
  after: {
    worktree: { kind: "absent" },
    // THE SIGNATURE: the index still holds the HEAD blob.
    index: { kind: "entry", mode: "100644", oid: "e".repeat(40) },
  },
  content_delta: { kind: "none" },
} as const;

/** The mirror: a file recreated after a pre-session deletion. */
const RELEASED_RECREATE = {
  path: "src/back.ts",
  operation: "modified",
  facets: [],
  before: {
    worktree: { kind: "absent" },
    index: { kind: "entry", mode: "100644", oid: "e".repeat(40) },
  },
  after: {
    worktree: { kind: "regular", content_ref: "d".repeat(64), executable: null },
    index: { kind: "entry", mode: "100644", oid: "e".repeat(40) },
  },
  content_delta: { kind: "none" },
} as const;

describe("the reader repairs the released defect", () => {
  it("the strict schema still REJECTS the captured real artifact", () => {
    // The writer contract is unchanged, which is what keeps the defect pinned.
    expect(SessionContributionEntrySchema.safeParse(DEFECTIVE).success).toBe(false);
    expect(
      SessionContributionFileSchema.safeParse(fileWith(RELEASED_DELETION, RELEASED_DELETION.path))
        .success,
    ).toBe(false);
  });

  it("the any-version schema accepts it and derives 'deleted'", () => {
    const parsed = SessionContributionFileAnyVersionSchema.safeParse(
      fileWith(RELEASED_DELETION, RELEASED_DELETION.path),
    );
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.entries[0]?.operation).toBe("deleted");
  });

  it("the recreate mirror derives 'added'", () => {
    const parsed = SessionContributionFileAnyVersionSchema.safeParse(
      fileWith(RELEASED_RECREATE, RELEASED_RECREATE.path),
    );
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.entries[0]?.operation).toBe("added");
  });

  it("an entry with NO index on the absent side stays rejected", () => {
    // The third precondition. The released classifier could never have written
    // this: with the index also absent, its union predicate would already have
    // said `deleted`. So it is not this defect, it is an unexplained
    // contradiction, and repairing it would be inventing a producer.
    const notTheDefect = {
      ...RELEASED_DELETION,
      after: { worktree: { kind: "absent" }, index: { kind: "absent" } },
    };
    expect(
      SessionContributionFileAnyVersionSchema.safeParse(fileWith(notTheDefect, notTheDefect.path))
        .success,
    ).toBe(false);
  });

  it("an R2 violation stays rejected", () => {
    // No file on either side, index presence changed, labelled `modified`.
    // Out of scope for the repair by design.
    const r2Violation = {
      ...RELEASED_DELETION,
      before: {
        worktree: { kind: "absent" },
        index: { kind: "entry", mode: "100644", oid: "e".repeat(40) },
      },
      after: { worktree: { kind: "absent" }, index: { kind: "absent" } },
    };
    expect(
      SessionContributionFileAnyVersionSchema.safeParse(fileWith(r2Violation, r2Violation.path))
        .success,
    ).toBe(false);
  });

  it("unrelated contradictions stay rejected", () => {
    for (const broken of [
      // A rename with no previous_path.
      { ...RELEASED_DELETION, operation: "renamed" },
      // previous_path on a non-rename.
      { ...RELEASED_DELETION, previous_path: "src/old.sql" },
      // A change-group id that does not derive from the alias set.
      { ...RELEASED_DELETION, change_group_id: `cg_${"f".repeat(64)}` },
    ]) {
      const file = fileWith(broken, broken.path);
      if ("change_group_id" in broken) {
        (file as { entries: Record<string, unknown>[] }).entries[0] = {
          ...broken,
        } as Record<string, unknown>;
      }
      expect(
        SessionContributionFileAnyVersionSchema.safeParse(file).success,
        `${JSON.stringify(broken.operation)} variant must stay rejected`,
      ).toBe(false);
    }
  });

  it("a facetless 'modified' outside the repair signature stays rejected", () => {
    // The negative boundary for the ATTRIBUTION invariant specifically, chosen
    // so no other rule can account for the refusal: worktree presence is
    // unchanged on both sides, so the lifecycle refines pass and the repair's
    // first precondition is not even met. Only the facet rule is left.
    //
    // This is what keeps the attribution invariant from quietly becoming a
    // second legacy normalization rule. The repair covers ONE released defect
    // family and must never grow to cover "any facetless entry".
    const facetlessModification = {
      ...RELEASED_DELETION,
      before: {
        worktree: { kind: "regular", content_ref: "d".repeat(64), executable: null },
        index: { kind: "absent" },
      },
      after: {
        worktree: { kind: "regular", content_ref: "f".repeat(64), executable: null },
        index: { kind: "absent" },
      },
    };
    const file = fileWith(facetlessModification, facetlessModification.path);

    const parsed = SessionContributionFileAnyVersionSchema.safeParse(file);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    // Refused for the facet rule, and not normalized on the way.
    expect(parsed.error.issues.map((i) => i.message).join(" | ")).toContain(
      "at least one facet naming what changed",
    );
  });

  it("the released defect violates attribution as well as lifecycle", () => {
    // Recorded deliberately rather than left incidental: `deriveFacets` returns
    // nothing for a worktree-only deletion, so the shipped artifact breaks both
    // rules and either one alone would have caught it. The lifecycle message
    // must still be among the reasons, which is what the cases above assert.
    const parsed = SessionContributionEntrySchema.safeParse(DEFECTIVE);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const joined = parsed.error.issues.map((i) => i.message).join(" | ");
    expect(joined).toContain("unchanged worktree presence");
    expect(joined).toContain("at least one facet naming what changed");
  });

  it("an already-correct artifact passes through UNCHANGED", () => {
    const correct = {
      ...RELEASED_DELETION,
      operation: "deleted",
    };
    const file = fileWith(correct, correct.path);
    const viaAny = SessionContributionFileAnyVersionSchema.safeParse(file);
    const viaStrict = SessionContributionFileSchema.safeParse(file);
    expect(viaAny.success).toBe(true);
    expect(viaStrict.success).toBe(true);
    if (!viaAny.success || !viaStrict.success) return;
    expect(viaAny.data).toEqual(viaStrict.data);
  });

  it("the change-group id is identical before and after the repair", () => {
    // `deriveChangeGroupId` covers the session id and the path aliases only, so
    // correcting an operation cannot move a group. Asserted because the whole
    // safety argument for repairing in memory rests on it.
    const raw = fileWith(RELEASED_DELETION, RELEASED_DELETION.path);
    const declared = (raw as { entries: { change_group_id: string }[] }).entries[0]
      ?.change_group_id;
    const parsed = SessionContributionFileAnyVersionSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.entries[0]?.change_group_id).toBe(declared);
  });

  it("the repair leaves the raw bytes, and therefore the digest, untouched", () => {
    // Nothing is rewritten on disk, so `contribution_sha256` keeps describing
    // exactly what is persisted and every authority binding citing it verifies.
    const bytes = Buffer.from(
      JSON.stringify(fileWith(RELEASED_DELETION, RELEASED_DELETION.path), null, 2),
      "utf8",
    );
    const before = createHash("sha256").update(bytes).digest("hex");
    const parsed = SessionContributionFileAnyVersionSchema.safeParse(JSON.parse(bytes.toString()));
    expect(parsed.success).toBe(true);
    const after = createHash("sha256").update(bytes).digest("hex");
    expect(after).toBe(before);
  });

  it("re-serializing the repaired result yields a strict-valid artifact", () => {
    // The repair's output must be something a writer could legitimately have
    // produced, not merely something the reader tolerates.
    const parsed = SessionContributionFileAnyVersionSchema.safeParse(
      fileWith(RELEASED_DELETION, RELEASED_DELETION.path),
    );
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const round = JSON.parse(JSON.stringify(parsed.data));
    expect(SessionContributionFileSchema.safeParse(round).success).toBe(true);
  });
});
