// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Untrusted values in a selective receipt's per-path results (M 0.9.0 step 12).
//
// A receipt's `path` comes from the repository and its `reason` can embed one,
// so both are attacker-influenced in any repository an agent touched. Two
// invocations render them:
//
//   dry run                a preview of what an apply would do
//   refused_before_start   an apply that planning refused
//
// Both go through the SAME renderers, so a sanitization gap on one surface is a
// gap on both. This file is the acceptance condition deferred when the
// directory-target rule first gave the apply a conflict block to print: the gap
// was pre-existing on the preview surface and the rule widened its reach, so
// the fix belongs here rather than in that correction.
//
// =============================================================================
// What each surface owes
// =============================================================================
//
//   terminal   every interpolation through `sanitizeTerminalText`, which
//              ESCAPES rather than deletes, so two different hostile paths
//              never render as the same line
//   markdown   `inlineCode` for paths and ids, `inlineMarkdown` for prose, so a
//              metacharacter cannot restructure the document
//
// Both are identity on clean input, which is why every golden stayed
// byte-identical when the terminal sanitizer was wired in.

import type { SelectiveRollbackReceipt } from "@viberevert/session-format";
import {
  ROLLBACK_OUT_OF_SCOPE_NOTICE,
  SELECTIVE_ROLLBACK_RECEIPT_SCHEMA_VERSION,
} from "@viberevert/session-format";
import { describe, expect, it } from "vitest";

import { renderSelectiveReceiptMarkdown } from "../src/selective-receipt-markdown.js";
import { renderSelectiveReceiptTerminal } from "../src/selective-receipt-terminal.js";

const GROUP = `cg_${"a".repeat(64)}`;
const SESSION = "sess_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ROLLBACK = "rb_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CHECKPOINT = "cp_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DIGEST = "a".repeat(64);
const WHEN = "2026-01-01T00:00:00Z";

/**
 * The hostile vectors, built from code points rather than written literally.
 *
 * A literal ESC or bidi override in a source file is invisible in review and
 * survives a copy-paste into someone's terminal. Constructing them keeps this
 * file readable and keeps the characters out of the repository's own bytes.
 */
const NEWLINE = String.fromCharCode(10);
const CARRIAGE_RETURN = String.fromCharCode(13);
const ESC = String.fromCharCode(27);
const BACKSLASH = String.fromCharCode(92);
/** U+202E RIGHT-TO-LEFT OVERRIDE, and U+2066 LEFT-TO-RIGHT ISOLATE. */
const RTL_OVERRIDE = String.fromCharCode(0x202e);
const LTR_ISOLATE = String.fromCharCode(0x2066);

/** One path carrying every vector at once. */
const HOSTILE_PATH = [
  "src/a",
  NEWLINE,
  "D  src/fake.ts",
  CARRIAGE_RETURN,
  ESC,
  "[31m",
  RTL_OVERRIDE,
  "gnp.exe",
  LTR_ISOLATE,
  BACKSLASH,
  "n",
  ".ts",
].join("");

/** A reason carrying Markdown metacharacters and a control character. */
const HOSTILE_REASON = [
  "would recreate ",
  "`code`",
  " and ",
  "[link](http://example.test)",
  " # heading ",
  "*em* _em_ ",
  BACKSLASH,
  " plus",
  NEWLINE,
  "## injected",
].join("");

function receipt(overrides: Record<string, unknown>): SelectiveRollbackReceipt {
  return {
    schema_version: SELECTIVE_ROLLBACK_RECEIPT_SCHEMA_VERSION,
    rollback_id: ROLLBACK,
    session_id: SESSION,
    checkpoint_id: CHECKPOINT,
    contribution_sha256: DIGEST,
    selection_source: { kind: "selectors", selectors: { only: ["src/**"] } },
    resolved_change_group_ids: [GROUP],
    results: [
      {
        path: HOSTILE_PATH,
        change_group_id: GROUP,
        outcome: "unsupported_state",
        reason: HOSTILE_REASON,
      },
    ],
    assessment_basis: "plan_only",
    written_at: WHEN,
    out_of_scope_notice: ROLLBACK_OUT_OF_SCOPE_NOTICE,
    ...overrides,
  } as SelectiveRollbackReceipt;
}

/** The preview, and the apply planning refused. Same results, both surfaces. */
const SURFACES: readonly (readonly [string, SelectiveRollbackReceipt])[] = [
  [
    "dry run",
    receipt({ mode: "dry_run", eligibility: "ineligible", assessment_basis: "plan_and_oracle" }),
  ],
  ["refused apply", receipt({ mode: "apply", outcome: "refused_before_start" })],
];

describe("terminal rendering of untrusted result values", () => {
  it.each(SURFACES)("escapes every control character on the %s surface", (_label, file) => {
    const out = renderSelectiveReceiptTerminal({ file, productVersion: "0.9.0-beta.0" });

    // No RAW control character survives. A newline would let a path forge its
    // own result row, and an ESC would let it repaint the terminal.
    for (const [name, character] of [
      ["newline", NEWLINE],
      ["carriage return", CARRIAGE_RETURN],
      ["ESC", ESC],
      ["RTL override", RTL_OVERRIDE],
      ["LTR isolate", LTR_ISOLATE],
    ] as const) {
      // The renderer emits newlines of its own, so the check is that the
      // hostile value's characters are not present IN the rendered path.
      const pathLine = out.split(NEWLINE).find((line) => line.includes("src/a"));
      expect(pathLine, "the result line must be rendered").toBeDefined();
      expect(pathLine ?? "", `${name} must not survive raw`).not.toContain(character);
    }

    // ESCAPED, not deleted: the value stays distinguishable from a different
    // hostile value that would otherwise collapse onto the same text.
    //
    // Newline, carriage return and tab take their familiar two-character
    // spellings; everything else takes the four-hex-digit form. Both are
    // injective, so no input maps onto another input's output.
    expect(out).toContain(`${BACKSLASH}n`);
    expect(out).toContain(`${BACKSLASH}r`);
    expect(out).toContain(`${BACKSLASH}u001b`);
    expect(out).toContain(`${BACKSLASH}u202e`);
    expect(out).toContain(`${BACKSLASH}u2066`);

    // And the forged row never appears as a row of its own.
    expect(out.split(NEWLINE).some((line) => line.startsWith("D  src/fake.ts"))).toBe(false);
  });

  it.each(SURFACES)("escapes the reason as well as the path on the %s surface", (_label, file) => {
    const out = renderSelectiveReceiptTerminal({ file, productVersion: "0.9.0-beta.0" });
    const reasonLine = out.split(NEWLINE).find((line) => line.includes("Reason:"));
    expect(reasonLine, "the reason line must be rendered").toBeDefined();
    expect(reasonLine ?? "").not.toContain(NEWLINE);
    expect(reasonLine ?? "").not.toContain(ESC);
    // The injected heading cannot become a line of its own.
    expect(out.split(NEWLINE).some((line) => line.trim() === "## injected")).toBe(false);
  });
});

describe("Markdown rendering of untrusted result values", () => {
  it.each(SURFACES)("renders the path as a code span on the %s surface", (_label, file) => {
    const out = renderSelectiveReceiptMarkdown({ file, productVersion: "0.9.0-beta.0" });

    // A path is DATA, so it is a code span rather than escaped prose. A raw
    // newline inside one would break the span and spill the rest into the
    // document structure.
    const pathLine = out.split(NEWLINE).find((line) => line.includes("src/a"));
    expect(pathLine, "the result line must be rendered").toBeDefined();
    expect(pathLine ?? "").not.toContain(NEWLINE);
    expect(pathLine ?? "").not.toContain(ESC);
    expect(pathLine ?? "").not.toContain(RTL_OVERRIDE);

    // Control and invisible characters are escaped here too, for the reasons in
    // the renderer: a `.md` someone `cat`s runs an ESC sequence, and a bidi
    // override misrepresents which file a rollback would touch.
    expect(pathLine ?? "").toContain(`${BACKSLASH}u001b`);
    expect(pathLine ?? "").toContain(`${BACKSLASH}u202e`);

    // ONE result row, not two. `- **[` is the renderer's own prefix, so the
    // property is that the hostile path did not manufacture a second row, not
    // that the prefix is absent.
    const rows = out.split(NEWLINE).filter((line) => line.startsWith("- **["));
    expect(rows).toHaveLength(1);

    // And no forged heading appears.
    for (const forged of ["## injected", "# heading"]) {
      expect(
        out.split(NEWLINE).some((line) => line.trimStart().startsWith(forged)),
        `${forged} must not become structure`,
      ).toBe(false);
    }
  });

  it.each(
    SURFACES,
  )("neutralizes metacharacters in the reason on the %s surface", (_label, file) => {
    const out = renderSelectiveReceiptMarkdown({ file, productVersion: "0.9.0-beta.0" });
    const reasonLine = out.split(NEWLINE).find((line) => line.includes("Reason:"));
    expect(reasonLine, "the reason line must be rendered").toBeDefined();

    // The link must not remain a link, and the emphasis must not remain
    // emphasis: both would let a reason restyle or redirect the document.
    expect(reasonLine ?? "").not.toContain("[link](http://example.test)");
    expect(reasonLine ?? "").not.toContain(NEWLINE);
  });
});

describe("clean input is untouched", () => {
  it("renders an ordinary path and reason verbatim on both surfaces", () => {
    // The identity property. Without it, wiring the sanitizer in would have
    // rewritten every golden, and a reviewer could not tell a real change from
    // escaping noise.
    const clean = receipt({
      mode: "apply",
      outcome: "refused_before_start",
      results: [
        {
          path: "src/legacy.ts",
          change_group_id: GROUP,
          outcome: "unsupported_state",
          reason: "restoring this path would recreate a directory",
        },
      ],
    });

    const terminal = renderSelectiveReceiptTerminal({
      file: clean,
      productVersion: "0.9.0-beta.0",
    });
    expect(terminal).toContain("src/legacy.ts");
    expect(terminal).toContain("Reason: restoring this path would recreate a directory");
    expect(terminal).not.toContain(`${BACKSLASH}u`);

    const markdown = renderSelectiveReceiptMarkdown({
      file: clean,
      productVersion: "0.9.0-beta.0",
    });
    expect(markdown).toContain("`src/legacy.ts`");
    expect(markdown).toContain("restoring this path would recreate a directory");
  });
});
