// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// `viberevert scope request`, `scope decide` and `scope show`.
//
// M 0.9.0 step 10b.
//
// =============================================================================
// Presentation only
// =============================================================================
//
// Every decision lives in `operations/scope-expansion.ts`. These classes parse
// flags, render, and map a typed refusal to copy. Nothing here reads the
// filesystem or decides anything about authority.
//
// =============================================================================
// `--session` is required on all three, and `--request` on decide
// =============================================================================
//
// Inferring the active session would risk targeting the wrong authority chain,
// which is the one mistake an authority surface must not make cheaply: an
// expansion applied to the wrong session is a real widening of a real envelope.
// A lost request digest is recoverable from `scope show`, so requiring the
// identifier costs nothing and inferring it would cost correctness.
//

import { RepoRootNotFoundError, resolveRepoRoot } from "@viberevert/core";
import { Command, Option } from "clipanion";

import {
  decideExpansion,
  type PersistedReportStatus,
  requestExpansion,
  showScope,
} from "../operations/scope-expansion.js";
import { refusalCopy } from "../operations/scope-refusal-copy.js";

function resolveRoot(stderr: NodeJS.WriteStream | { write(s: string): unknown }): string | null {
  try {
    return resolveRepoRoot();
  } catch (err) {
    if (err instanceof RepoRootNotFoundError) {
      stderr.write(
        "No git repository or VibeRevert project found (walked up from cwd looking for .git or .viberevert.yml).\n",
      );
      stderr.write("Run `viberevert init` to create a project here.\n");
      return null;
    }
    throw err;
  }
}

export class ScopeRequestCommand extends Command {
  static override paths = [["scope", "request"]];

  static override usage = Command.Usage({
    description: "Record a request to widen a session's declared scope",
  });

  session = Option.String("--session", {
    required: true,
    description: "Session id to request against",
  });

  allow = Option.Array("--allow", [], {
    description: "Pattern to add to paths.allowed; repeatable",
  });

  maxFiles = Option.String("--max-files", { description: "Raise the max_files budget" });

  maxChangeGroups = Option.String("--max-change-groups", {
    description: "Raise the max_change_groups budget",
  });

  maxDeletions = Option.String("--max-deletions", {
    description: "Raise the max_deletions budget",
  });

  reason = Option.String("--reason", { description: "Free text recorded for display only" });

  json = Option.Boolean("--json", false, {
    description: "Emit machine-readable JSON to stdout (D20 contract)",
  });

  override async execute(): Promise<number> {
    const repoRoot = resolveRoot(this.context.stderr);
    if (repoRoot === null) return 1;

    const numeric = parsePositiveInts(this, this.context.stderr);
    if (numeric === null) return 1;

    const result = await requestExpansion({
      repoRoot,
      sessionId: this.session,
      delta: {
        allow: this.allow,
        ...numeric,
      },
      ...(this.reason !== undefined ? { reason: this.reason } : {}),
      env: this.context.env,
    });

    if (result.outcome === "refused") {
      this.context.stderr.write(refusalCopy(result.refusal, this.session));
      return 1;
    }

    warnIncompleteCleanup(this.context.stderr, result.cleanup, result.tempPath);

    if (this.json) {
      this.context.stdout.write(
        `${JSON.stringify(
          {
            session_id: this.session,
            sequence: result.sequence,
            request_digest: result.digest,
            base_effective_scope_digest: result.baseDigest,
            proposed_scope: result.proposed,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    this.context.stdout.write(
      `Recorded expansion request at sequence ${String(result.sequence)}.\n`,
    );
    this.context.stdout.write(`  request digest:  ${result.digest}\n`);
    this.context.stdout.write(`  computed against: ${result.baseDigest}\n`);
    this.context.stdout.write(
      `\nNothing is authorized yet. Decide it with:\n  viberevert scope decide --session ${this.session} --request ${result.digest} --allow\n`,
    );
    return 0;
  }
}

export class ScopeDecideCommand extends Command {
  static override paths = [["scope", "decide"]];

  static override usage = Command.Usage({
    description: "Allow or deny a recorded expansion request",
  });

  session = Option.String("--session", {
    required: true,
    description: "Session id the request belongs to",
  });

  request = Option.String("--request", {
    required: true,
    description: "Request digest, from `scope request` or `scope show`",
  });

  allow = Option.Boolean("--allow", false, { description: "Permit the request" });

  deny = Option.Boolean("--deny", false, { description: "Refuse the request" });

  report = Option.String("--report", {
    description: "Report id the waiver was granted against; required for an ended session",
  });

  group = Option.Array("--group", [], {
    description: "Change group to waive; repeatable, required for an ended session",
  });

  json = Option.Boolean("--json", false, {
    description: "Emit machine-readable JSON to stdout (D20 contract)",
  });

  override async execute(): Promise<number> {
    const repoRoot = resolveRoot(this.context.stderr);
    if (repoRoot === null) return 1;

    if (this.allow === this.deny) {
      this.context.stderr.write(
        "Pass exactly one of --allow or --deny.\nVibeRevert wrote nothing. A decision records one verdict, so deciding is unavailable with both flags or with neither. Pass the one you mean; a request with no decision stays pending, which is a valid state.\n",
      );
      return 1;
    }

    const result = await decideExpansion({
      repoRoot,
      sessionId: this.session,
      requestDigest: this.request,
      allow: this.allow,
      ...(this.report !== undefined ? { reportId: this.report } : {}),
      ...(this.group.length > 0 ? { groupIds: this.group } : {}),
      env: this.context.env,
    });

    if (result.outcome === "refused") {
      this.context.stderr.write(refusalCopy(result.refusal, this.session));
      return 1;
    }

    if (result.outcome === "already_applied") {
      if (this.json) {
        this.context.stdout.write(
          `${JSON.stringify({ outcome: "already_applied", application_sequence: result.applicationSequence }, null, 2)}\n`,
        );
      } else {
        this.context.stdout.write(
          `Already applied at sequence ${String(result.applicationSequence)}. Nothing to do.\n`,
        );
      }
      return 0;
    }

    warnIncompleteCleanup(this.context.stderr, result.cleanup, undefined);

    if (this.json) {
      this.context.stdout.write(
        `${JSON.stringify(
          {
            outcome: "decided",
            decision: result.decision,
            decision_sequence: result.decisionSequence,
            ...(result.applicationSequence !== undefined
              ? { application_sequence: result.applicationSequence }
              : {}),
            resumed: result.resumed,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    if (result.decision === "DENY") {
      this.context.stdout.write(
        `Denied at sequence ${String(result.decisionSequence)}. The effective scope is unchanged.\n`,
      );
      return 0;
    }
    this.context.stdout.write(
      `${result.resumed ? "Resumed and applied" : "Allowed and applied"}: decision at sequence ${String(result.decisionSequence)}, application at sequence ${String(result.applicationSequence ?? 0)}.\n`,
    );
    this.context.stdout.write(
      "\nThis is recorded authority, not prevention: nothing was blocked before it happened, and a later `viberevert check` is what evaluates against it.\n",
    );
    return 0;
  }
}

export class ScopeShowCommand extends Command {
  static override paths = [["scope", "show"]];

  static override usage = Command.Usage({
    description: "Show a session's authority state, pending requests and waivers",
  });

  session = Option.String("--session", { required: true, description: "Session id to inspect" });

  json = Option.Boolean("--json", false, {
    description: "Emit machine-readable JSON to stdout (D20 contract)",
  });

  override async execute(): Promise<number> {
    const repoRoot = resolveRoot(this.context.stderr);
    if (repoRoot === null) return 1;

    const result = await showScope({ repoRoot, sessionId: this.session });
    if (result.outcome === "refused") {
      this.context.stderr.write(refusalCopy(result.refusal, this.session));
      return 1;
    }
    const view = result.view;

    if (this.json) {
      this.context.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
      return view.chain_valid ? 0 : 1;
    }

    this.context.stdout.write(`Session ${view.session_id} (${view.ended ? "ended" : "active"})\n`);
    if (!view.chain_valid) {
      this.context.stdout.write(
        `  authority chain: INVALID (${view.chain_detail ?? "unknown"}${view.chain_at_sequence === undefined ? "" : ` at sequence ${String(view.chain_at_sequence)}`})\n`,
      );
      this.context.stdout.write(
        "  Nothing was deleted. No authority mutation is possible until the chain reads cleanly.\n",
      );
    } else {
      this.context.stdout.write(`  effective scope: ${view.effective_scope_digest ?? "none"}\n`);
      this.context.stdout.write(
        `  expansions applied: ${view.applied_expansions.length === 0 ? "none" : view.moved_at_sequences.map(String).join(", ")}\n`,
      );
    }

    this.context.stdout.write(`\nPending requests: ${String(view.pending_requests.length)}\n`);
    for (const pending of view.pending_requests) {
      this.context.stdout.write(`  seq ${String(pending.sequence)}  ${pending.digest}\n`);
      if (pending.reason !== undefined) {
        this.context.stdout.write(`      reason: ${pending.reason}\n`);
      }
    }

    this.context.stdout.write(
      `\nDecisions awaiting application: ${String(view.awaiting_application.length)}\n`,
    );
    for (const awaiting of view.awaiting_application) {
      this.context.stdout.write(
        `  seq ${String(awaiting.decision_sequence)}  ${awaiting.intended_application.application}  request ${awaiting.request_digest}\n`,
      );
    }

    this.context.stdout.write(`\nWaivers: ${String(view.waivers.length)}\n`);
    for (const waiver of view.waivers) {
      this.context.stdout.write(
        `  seq ${String(waiver.sequence)}  report ${waiver.report_id}  groups ${waiver.change_group_ids.join(", ")}\n`,
      );
    }

    this.context.stdout.write(`\nPersisted report: ${reportCopy(view)}\n`);
    return view.chain_valid ? 0 : 1;
  }
}

function reportCopy(view: { readonly report: PersistedReportStatus }): string {
  switch (view.report.kind) {
    case "none":
      return "none written";
    case "unreadable":
      return `unreadable (${view.report.detail})`;
    case "no_authority":
      return `${view.report.report_id} (records no authority evaluation)`;
    case "current":
      return `${view.report.report_id} (current)`;
    case "stale":
      return `${view.report.report_id} (stale: ${String(view.report.added)} applied authority event(s) landed after it; re-run check)`;
    case "unusable":
      return `unusable (${view.report.detail}); left on disk unchanged`;
  }
}

/**
 * A published record whose temporary name survived.
 *
 * Reported as a WARNING and never as a failure: once the link succeeded the
 * record is published, and calling that unpublished would make a caller retry a
 * publication that already happened, which on a chain means claiming the next
 * sequence for a duplicate.
 */
function warnIncompleteCleanup(
  stderr: { write(s: string): unknown },
  cleanup: "complete" | "incomplete",
  tempPath: string | undefined,
): void {
  if (cleanup === "complete") return;
  stderr.write(
    `Warning: the authority record was published, but its temporary name could not be removed${tempPath === undefined ? "" : `: ${tempPath}`}.\nNothing is wrong with the record. Readers ignore the leftover name; delete it manually if you want the directory clean.\n`,
  );
}

function parsePositiveInts(
  cmd: {
    readonly maxFiles?: string | undefined;
    readonly maxChangeGroups?: string | undefined;
    readonly maxDeletions?: string | undefined;
  },
  stderr: { write(s: string): unknown },
): { maxFiles?: number; maxChangeGroups?: number; maxDeletions?: number } | null {
  const out: { maxFiles?: number; maxChangeGroups?: number; maxDeletions?: number } = {};
  const fields: readonly [keyof typeof out, string | undefined, boolean][] = [
    ["maxFiles", cmd.maxFiles, true],
    ["maxChangeGroups", cmd.maxChangeGroups, true],
    // `max_deletions: 0` is meaningful ("delete nothing"), so it is
    // nonnegative where the other two are positive. Same split the schema makes.
    ["maxDeletions", cmd.maxDeletions, false],
  ];
  for (const [key, raw, positive] of fields) {
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || (positive ? value < 1 : value < 0)) {
      stderr.write(
        `--${key === "maxFiles" ? "max-files" : key === "maxChangeGroups" ? "max-change-groups" : "max-deletions"} must be a${positive ? " positive" : " nonnegative"} integer; got ${JSON.stringify(raw)}.\nVibeRevert wrote nothing. A budget is a count, so expressing one is unavailable for any other value. Pass ${positive ? "a whole number above zero" : "zero or a whole number above it"}, or omit the flag to leave that budget as it stands.\n`,
      );
      return null;
    }
    out[key] = value;
  }
  return out;
}
