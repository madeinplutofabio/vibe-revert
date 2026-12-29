// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// renderTerminal: ANSI-free plain-text rendering of a ReportFile
// for human-facing CLI output.
//
// =============================================================================
// CONTRACT (D45 + D55 + D54)
// =============================================================================
//
// Output is:
//   - PURE STRING — caller (CLI) writes to stdout; reporters never
//     write to terminal streams per D29.
//   - ANSI-FREE — no color codes, no escape sequences. M C ships
//     without color per D55; the CLI may wrap with a color helper
//     in a later milestone. Plain ASCII keeps the output portable
//     and golden-fixture-friendly (byte-stable across platforms
//     and locales).
//
//     M 0.9.0 step 12 made that claim TRUE OF PASSED-THROUGH TEXT
//     too. Until then it described only what this file emits: every
//     interpolated path, tag, message, recommendation and task came
//     from a report and reached the terminal unchanged, so an ESC
//     byte in a path was printed as an ESC byte. Every untrusted
//     interpolation now routes through `sanitizeTerminalText`,
//     which ESCAPES rather than deletes so two different paths can
//     never render identically. It is identity on clean input, so
//     no existing golden moves.
//   - FIXED 80-COLUMN LAYOUT — no terminal-width probing per the
//     M B D18 precedent. Section dividers are 80-char ASCII rules.
//     Lines that naturally exceed 80 chars (long file paths, long
//     recommendation text) are NOT truncated; the renderer trusts
//     the terminal to wrap them visually.
//   - NEWLINE-TERMINATED — the final character is always '\n', so
//     the CLI can write the string directly without appending.
//
// =============================================================================
// LAYOUT (LOCKED — drives golden fixtures from Step 10)
// =============================================================================
//
// This layout closes the M C plan's last remaining Open Question
// (the "exact terminal column widths" item). Any future layout
// change requires a deliberate `pnpm regen-goldens` run + commit.
//
//   ================================================================================
//   VibeRevert Report
//   ================================================================================
//
//   Report ID:    <id>
//   Kind:         <kind>
//   Since:        <ref> (kind: <since_kind>)
//   Resolved SHA: <sha>
//   Written at:   <iso>
//   Staged-only:  true                              [only when present]
//   Task:         <task>                            [only when present]
//   Frameworks:   <comma-separated, or "(none)">
//
//   Risk Level:   <UPPERCASE>
//   Summary:      <summary string>                  [only when present]
//
//   --------------------------------------------------------------------------------
//   Findings (<N>)
//   --------------------------------------------------------------------------------
//
//   [<LEVEL>] <category>: <title>                   [§14 convention]
//     Message: <message>
//     File: <path>[:<line>]                         [single-evidence form]
//     Command: <command>                            [when evidence.command present]
//     Detail: <detail>
//     Recommendation: <reco>                        [when present]
//
//   [<LEVEL>] <category>: <title>
//     Message: <message>
//     Evidence:                                     [multi-evidence form]
//       - <subject> (<detail>)
//       - <subject> (<detail>)
//     Recommendation: <reco>
//
//   --------------------------------------------------------------------------------
//   Changed Files (<N>)
//   --------------------------------------------------------------------------------
//
//   <S>  <path>  [<tags>]  <LEVEL>
//   R    <new-path>  [<tags>]  <LEVEL>  (was: <previous-path>)
//
//   --------------------------------------------------------------------------------
//   Authority (<N> change groups)        [only when authority was evaluated]
//   --------------------------------------------------------------------------------
//
//   Scope:        declared | not declared
//   <sentence recording that the scope was widened>     [only when it was]
//   <sentence recording waivers recorded afterwards>    [only when any]
//
//   Where the changes sit:
//     <N> inside the scope you declared
//     ...                                [one line per non-zero class]
//
//   <summary sentence>                   [wording comes from
//                                         `violationSummarySentence`, which
//                                         reads the unresolved count, the
//                                         waived count, and how many aggregate
//                                         limits the session exceeded]
//   <sentence counting the groups a waiver cleared>     [only when any]
//
//   Limit <constraint>: you allowed <N>, the session produced <N> across
//   <N> change groups.                   [one per exceeded aggregate limit]
//
//   [!] <change_group_id>
//       Paths: <alias>, <alias>
//       Standing: <plain-English classification>
//       Policy: <plain-English outcome>
//       Signals: <rule-id, ...>                 [eligible findings]
//       Context only: <rule-id, ...>            [excluded findings]
//
//   ... and <N> more change groups (see --json for all of them).
//
//   Next: viberevert rollback --apply --only <alias> [--only <alias>]
//
// Row marker: "[!]" = unresolved scope violation, "[~]" = violation
// cleared by a waiver, "[ ]" = not a violation.
//
// Status codes (S): A = added, M = modified, D = deleted,
// R = renamed, T = type_changed.
//
// Risk tags are joined with ", " inside the square brackets; empty
// tags array renders as "[]". Empty sections (zero findings, zero
// changed files) render the placeholder "(none)" rather than
// vanishing — keeps the layout shape predictable for human
// scanning and byte-stable for golden fixtures.
//
// NO version footer in terminal output. Version-stamping is
// markdown-only per the D45 locked footer ("Generated by
// VibeRevert v<version>") and the types.ts narrowed productVersion
// docs — adding it to terminal would broaden the locked surface
// without a justifying use case. `input.productVersion` is accepted
// on the RenderInput shape for API uniformity across renderers but
// is intentionally NOT consumed by renderTerminal.

import type { ChangedFile, CheckResult, Evidence, ReportFile } from "@viberevert/session-format";

import { changeGroupNoun, violationSummarySentence } from "./authority-copy.js";
import type { AuthorityGroupRow, AuthorityView } from "./authority-section.js";
import { buildAuthorityView } from "./authority-section.js";
import { sanitizeTerminalText as safe } from "./terminal-sanitize.js";
import { applyThreshold } from "./threshold.js";
import type { RenderInput } from "./types.js";

// =============================================================================
// Locked layout constants
// =============================================================================

const TERMINAL_WIDTH = 80;
const RULE_DOUBLE = "=".repeat(TERMINAL_WIDTH);
const RULE_SINGLE = "-".repeat(TERMINAL_WIDTH);

// Header label column width. Chosen so the widest label
// ("Resolved SHA:" = 13 chars) aligns with the rest, plus one
// trailing space → 14. If a longer label is ever added, bump this
// constant AND regenerate goldens.
const HEADER_LABEL_WIDTH = 14;

// 1-char status codes mirror git porcelain conventions.
const STATUS_CODES: Readonly<Record<string, string>> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  type_changed: "T",
};

// =============================================================================
// Tiny formatting helpers
// =============================================================================

/** Pad a string to `width` columns with trailing spaces. */
function padRight(text: string, width: number): string {
  if (text.length >= width) return text;
  return text + " ".repeat(width - text.length);
}

/** Map a ChangedFileStatus value to a 1-char status code. */
function statusCode(status: string): string {
  return STATUS_CODES[status] ?? "?";
}

/** Format a labeled header line: "Label:        value". */
function headerLine(label: string, value: string): string {
  return padRight(`${label}:`, HEADER_LABEL_WIDTH) + value;
}

/** Format the level token in brackets: "[CRITICAL]". */
function levelToken(level: string): string {
  return `[${level.toUpperCase()}]`;
}

/**
 * Format an evidence entry as the inline-form string used in the
 * multi-evidence list. Builds a "subject (detail)" form when a
 * subject (file:line, file, or command) is available; otherwise
 * just the detail alone.
 */
function evidenceLine(ev: Evidence): string {
  let subject = "";
  if (ev.file !== undefined) {
    subject = ev.line !== undefined ? `${safe(ev.file)}:${ev.line}` : safe(ev.file);
  } else if (ev.command !== undefined) {
    subject = `command: ${safe(ev.command)}`;
  }
  return subject === "" ? safe(ev.detail) : `${subject} (${safe(ev.detail)})`;
}

// =============================================================================
// Section builders
// =============================================================================

function buildHeader(file: ReportFile): string[] {
  const lines: string[] = [];
  lines.push(RULE_DOUBLE);
  lines.push("VibeRevert Report");
  lines.push(RULE_DOUBLE);
  lines.push("");
  // `report_id`, `kind`, `since_kind`, `written_at` and `risk_level` are
  // schema-controlled: a ULID, an enum, an ISO timestamp. They are sanitized
  // anyway, because "this field happens to be constrained today" is a reason a
  // later schema change silently reopens the hole, and the function is identity
  // on all of them.
  lines.push(headerLine("Report ID", safe(file.report_id)));
  lines.push(headerLine("Kind", safe(file.kind)));
  lines.push(headerLine("Since", `${safe(file.since_ref)} (kind: ${safe(file.since_kind)})`));
  lines.push(headerLine("Resolved SHA", safe(file.since_resolved_sha)));
  lines.push(headerLine("Written at", safe(file.written_at)));
  if (file.staged_only === true) {
    lines.push(headerLine("Staged-only", "true"));
  }
  if (file.report.task !== undefined) {
    lines.push(headerLine("Task", safe(file.report.task)));
  }
  const frameworks =
    file.report.detected_frameworks.length === 0
      ? "(none)"
      : file.report.detected_frameworks.map(safe).join(", ");
  lines.push(headerLine("Frameworks", frameworks));
  lines.push("");
  lines.push(headerLine("Risk Level", safe(file.report.risk_level.toUpperCase())));
  if (file.report.summary !== undefined) {
    lines.push(headerLine("Summary", safe(file.report.summary)));
  }
  return lines;
}

function buildFinding(result: CheckResult): string[] {
  const lines: string[] = [];
  lines.push(`${levelToken(result.level)} ${safe(result.category)}: ${safe(result.title)}`);
  lines.push(`  Message: ${safe(result.message)}`);

  if (result.evidence.length === 1) {
    const ev = result.evidence[0];
    if (ev !== undefined) {
      if (ev.file !== undefined) {
        const path = ev.line !== undefined ? `${safe(ev.file)}:${ev.line}` : safe(ev.file);
        lines.push(`  File: ${path}`);
      }
      if (ev.command !== undefined) {
        lines.push(`  Command: ${safe(ev.command)}`);
      }
      lines.push(`  Detail: ${safe(ev.detail)}`);
    }
  } else {
    lines.push("  Evidence:");
    for (const ev of result.evidence) {
      lines.push(`    - ${evidenceLine(ev)}`);
    }
  }

  if (result.recommendation !== undefined && result.recommendation.length > 0) {
    lines.push(`  Recommendation: ${safe(result.recommendation)}`);
  }

  return lines;
}

function buildFindingsSection(results: readonly CheckResult[]): string[] {
  const lines: string[] = [];
  lines.push(RULE_SINGLE);
  lines.push(`Findings (${results.length})`);
  lines.push(RULE_SINGLE);
  lines.push("");

  if (results.length === 0) {
    lines.push("(none)");
    return lines;
  }

  for (const [i, finding] of results.entries()) {
    for (const line of buildFinding(finding)) {
      lines.push(line);
    }
    if (i < results.length - 1) {
      lines.push("");
    }
  }
  return lines;
}

function buildChangedFile(cf: ChangedFile): string {
  const tags = cf.risk_tags.length === 0 ? "[]" : `[${cf.risk_tags.map(safe).join(", ")}]`;
  const level = safe(cf.risk_level.toUpperCase());
  const base = `${statusCode(cf.status)}  ${safe(cf.path)}  ${tags}  ${level}`;
  if (cf.status === "renamed" && cf.previous_path !== undefined) {
    return `${base}  (was: ${safe(cf.previous_path)})`;
  }
  return base;
}

function buildChangedFilesSection(changedFiles: readonly ChangedFile[]): string[] {
  const lines: string[] = [];
  lines.push(RULE_SINGLE);
  lines.push(`Changed Files (${changedFiles.length})`);
  lines.push(RULE_SINGLE);
  lines.push("");
  if (changedFiles.length === 0) {
    lines.push("(none)");
    return lines;
  }
  for (const cf of changedFiles) {
    lines.push(buildChangedFile(cf));
  }
  return lines;
}

// =============================================================================
// The authority section (M 0.9.0 step 12)
// =============================================================================

/**
 * Row marker. `[!]` unresolved, `[~]` cleared by a waiver, `[ ]` not a
 * violation.
 *
 * A marker rather than a severity word, because the three states are not a
 * severity scale: a cleared violation is not "less severe", it is a violation
 * someone has explicitly accepted responsibility for.
 */
function rowMarker(row: AuthorityGroupRow): string {
  if (!row.faulted) return "[ ]";
  return row.waivedBy === undefined ? "[!]" : "[~]";
}

function buildAuthorityRow(row: AuthorityGroupRow): string[] {
  const lines: string[] = [`${rowMarker(row)} ${safe(row.changeGroupId)}`];
  lines.push(`    Paths: ${row.paths.map(safe).join(", ")}`);
  // `classificationText` and `outcomeText` are this renderer's own copy, so
  // they need no sanitizing. The rule id inside a decided outcome is the
  // USER's string, which is why the view composes it through `safe` at the
  // point of use rather than trusting the whole sentence.
  lines.push(`    Standing: ${safe(row.classificationText)}`);
  lines.push(`    Policy: ${safe(row.outcomeText)}`);
  if (row.eligibleRuleIds.length > 0) {
    lines.push(`    Signals: ${row.eligibleRuleIds.map(safe).join(", ")}`);
  }
  if (row.contextOnlyRuleIds.length > 0) {
    // Labelled, not merged. These findings were deliberately kept out of
    // policy evaluation, and a reader must not take them as what decided.
    lines.push(`    Context only: ${row.contextOnlyRuleIds.map(safe).join(", ")}`);
  }
  return lines;
}

function buildAuthorityCounts(view: AuthorityView): string[] {
  const lines: string[] = ["Where the changes sit:"];
  // One line per NON-ZERO bucket, so a reader is not asked to scan four zeros
  // to find the one number that matters. The buckets are disjoint and sum to
  // the group count, which is what makes omitting the zeros lossless.
  const order: readonly [keyof AuthorityView["classificationCounts"], string][] = [
    ["protected", "in an area you marked as protected"],
    ["outside_scope", "outside the scope you declared"],
    ["unclassified", "in an area your scope does not mention"],
    ["within_scope", "inside the scope you declared"],
  ];
  for (const [key, text] of order) {
    const count = view.classificationCounts[key];
    if (count > 0) lines.push(`  ${String(count)} ${text}`);
  }
  if (view.notClassifiedCount > 0) {
    lines.push(`  ${String(view.notClassifiedCount)} not classified, no scope was declared`);
  }
  if (lines.length === 1) lines.push("  (no change groups)");
  return lines;
}

function buildAuthorityRecovery(view: AuthorityView): string[] {
  const recovery = view.recovery;
  switch (recovery.kind) {
    case "nothing_to_recover":
      return [];
    case "rollback_unavailable":
      return ["Recovery is not available for this report's base."];
    case "not_exact":
      // NAMED but not offered. The groups are above; what is missing is a
      // selector that provably reaches exactly them.
      return [
        "No exact selector reaches these change groups, so no command is suggested.",
        // The preview is rollback's DEFAULT, reached by omitting `--apply`.
        // There is no `--dry-run` option on this command, and recommending one
        // made a refusal name a next action the CLI rejects.
        "Run `viberevert rollback` without `--apply` to preview the rollback, then narrow it with the available selectors.",
      ];
    default: {
      const selectors = recovery.selectors.map((s) => `--only ${s}`).join(" ");
      return [
        // A SUGGESTED next action derived from this report, not a recorded
        // one: the renderer composes this command, nothing persisted it.
        `Next: viberevert rollback --apply ${selectors}`,
      ];
    }
  }
}

function buildAuthoritySection(view: AuthorityView): string[] {
  const lines: string[] = [];
  lines.push(RULE_SINGLE);
  lines.push(`Authority (${view.groupCount} ${changeGroupNoun(view.groupCount)})`);
  lines.push(RULE_SINGLE);
  lines.push("");
  lines.push(headerLine("Scope", view.scopeDeclared ? "declared" : "not declared"));
  if (view.wideningCount > 0) {
    // Derivable only because every applied record states its mode. The
    // sentence names no record, no sequence and no digest: gate 10 forbids the
    // machine vocabulary, and the COUNT is the whole user-facing fact.
    const times = view.wideningCount === 1 ? "once" : `${String(view.wideningCount)} times`;
    lines.push(`The declared scope was widened ${times} during this session.`);
  }
  if (view.waiverCount > 0) {
    const noun = view.waiverCount === 1 ? "waiver" : "waivers";
    lines.push(`You recorded ${String(view.waiverCount)} ${noun} after the session ended.`);
  }
  lines.push("");
  for (const line of buildAuthorityCounts(view)) lines.push(line);
  lines.push("");

  // One sentence, one owner. Says CONSTRAINT rather than scope because the
  // count is of faulted groups, and a group can sit inside the declared paths
  // while violating a limit the same scope declares. HISTORICAL wording lives
  // with the sentence in `authority-copy.ts`.
  lines.push(
    violationSummarySentence({
      unresolved: view.violationCount,
      waived: view.waivedViolationCount,
      // Every row here is an EXCEEDED budget: the evaluator emits an
      // `authority_budget` event only when `actual > limit`.
      exceededBudgetCount: view.budgets.length,
    }),
  );
  if (view.waivedViolationCount > 0) {
    // No "more than that": with no unresolved violations there is nothing for
    // "more" to be more than, and the sentence has to read correctly on its
    // own because the two counts are independent.
    const noun = changeGroupNoun(view.waivedViolationCount);
    const verb = view.waivedViolationCount === 1 ? "was" : "were";
    lines.push(
      `${String(view.waivedViolationCount)} ${noun} ${verb} cleared by a waiver you recorded.`,
    );
  }

  for (const budget of view.budgets) {
    lines.push("");
    lines.push(
      `Limit ${safe(budget.constraint)}: you allowed ${String(budget.limit)}, the session produced ${String(budget.actual)} across ${String(budget.contributingGroupCount)} ${changeGroupNoun(budget.contributingGroupCount)}.`,
    );
  }

  if (view.rows.length > 0) {
    lines.push("");
    for (const [index, row] of view.rows.entries()) {
      if (index > 0) lines.push("");
      for (const line of buildAuthorityRow(row)) lines.push(line);
    }
  }
  if (view.hiddenRowCount > 0) {
    lines.push("");
    lines.push(
      `... and ${String(view.hiddenRowCount)} more ${changeGroupNoun(view.hiddenRowCount)}. Use --json for all of them.`,
    );
  }

  const recovery = buildAuthorityRecovery(view);
  if (recovery.length > 0) {
    lines.push("");
    for (const line of recovery) lines.push(line);
  }
  return lines;
}

// =============================================================================
// renderTerminal
// =============================================================================

/**
 * Render a ReportFile as ANSI-free plain text suitable for CLI
 * terminal output. Applies `input.threshold` per D38 before
 * formatting. The output is newline-terminated.
 *
 * `input.productVersion` is intentionally NOT consumed — terminal
 * output has no locked version footer (markdown owns the
 * "Generated by VibeRevert v<version>" line per D45). The field
 * remains on RenderInput for API uniformity across renderers; the
 * render() dispatcher passes the same shape to all.
 *
 * Pure synchronous: no I/O, no Date.now(), no Math.random().
 *
 * The caller (CLI) is responsible for writing the returned string
 * to stdout per the D29 boundary — reporters never write to
 * terminal streams.
 */
export function renderTerminal(input: RenderInput): string {
  const file = applyThreshold(input.file, input.threshold);

  const sections: string[][] = [
    buildHeader(file),
    [""],
    buildFindingsSection(file.report.results),
    [""],
    buildChangedFilesSection(file.report.changed_files),
  ];

  // M 0.9.0 step 12. CONDITIONAL, following the `staged_only` and `task`
  // precedent in the header: a report with no bound authority gets no heading
  // at all, because a zero-configuration user must not be shown an empty
  // authority section they did not ask for (release gate 9).
  //
  // `view` is derived from `file` AFTER `applyThreshold`, which spreads the
  // wrapper and so leaves the binding and the events untouched. Raising the
  // threshold cannot hide a scope violation.
  const view = buildAuthorityView(file);
  if (view !== undefined) {
    sections.push([""]);
    sections.push(buildAuthoritySection(view));
  }

  return `${sections.flat().join("\n")}\n`;
}
