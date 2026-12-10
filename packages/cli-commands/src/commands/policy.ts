// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// `viberevert policy explain` and `viberevert policy test`.
//
// M 0.9.0 step 11.
//
// =============================================================================
// Presentation only
// =============================================================================
//
// `explain` renders the model `resolvePolicyIntrospection` returns and computes
// nothing of its own. `test` renders what `runPolicyTest` returns. Neither
// folds a chain, extracts a snapshot or invents an applicability label: the
// labels are FIELDS on the model precisely so two renderers cannot drift.
//
// =============================================================================
// Why the sections are labelled rather than merged
// =============================================================================
//
// A user asking "what policy applies" is asking up to three different
// questions, and merging them would answer none of them:
//
//   - what applies to the NEXT session, from live configuration;
//   - what this session is JUDGED BY, from its own record;
//   - what this session may change NOW, which after step 10b is the declared
//     scope folded with every applied expansion and is therefore not the
//     declared scope.
//
// The guarantee the labels carry: LIVE CONFIGURATION CANNOT CHANGE ANY SESSION
// SECTION. Only a recorded expansion can change the effective scope, and only
// within that session's own chain. "Stable" would be the wrong word, because
// the effective scope may legitimately move.
//
// =============================================================================
// Strict mode, and what it does NOT claim
// =============================================================================
//
// The parser stays LENIENT. `--strict` rejects a project-policy section
// containing a `conflicts_with` or an `unreachable_after` rule, and a
// `redundant_with` rule is a warning that passes. Parse-time rejection would
// remove legitimate temporary shadowing and kill-switch configurations, so this
// is an opt-in introspection gate rather than a parser change. Roadmap gate 12
// is amended to say that rather than to claim the parser refuses.

import {
  explainResolvedPolicy,
  type PolicyIntrospection,
  type PolicyRuleExplanation,
  RepoRootNotFoundError,
  resolvePolicyIntrospection,
  resolveRepoRoot,
  type SessionAuthorityView,
} from "@viberevert/core";
import type { ResolvedProjectPolicy } from "@viberevert/session-format";
import { Command, Option } from "clipanion";

import {
  type PolicyTestRefusal,
  policyTestJson,
  runPolicyTest,
  TESTABLE_CHANGE_TYPES,
} from "../operations/policy-test.js";

function resolveRoot(stderr: { write(s: string): unknown }): string | null {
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

/** A rule that fails strict mode, as opposed to one that merely warns. */
function strictFailures(policy: ResolvedProjectPolicy): readonly PolicyRuleExplanation[] {
  return explainResolvedPolicy(policy).rules.filter(
    (rule) => rule.conflicts_with !== undefined || rule.unreachable_after !== undefined,
  );
}

function renderRules(stdout: { write(s: string): unknown }, policy: ResolvedProjectPolicy): void {
  const { rules } = explainResolvedPolicy(policy);
  if (rules.length === 0) {
    stdout.write("    (no rules)\n");
    return;
  }
  for (const rule of rules) {
    stdout.write(`    ${rule.rule_id}  priority ${String(rule.priority)}  ${rule.decision}\n`);
    stdout.write(`      matches: ${rule.matches_on}\n`);
    if (rule.redundant_with !== undefined) {
      stdout.write(`      note: same predicate and decision as ${rule.redundant_with}\n`);
    }
    if (rule.conflicts_with !== undefined) {
      stdout.write(
        `      CONFLICT: same predicate as ${rule.conflicts_with}, different decision\n`,
      );
    }
    if (rule.unreachable_after !== undefined) {
      stdout.write(`      UNREACHABLE: ${rule.unreachable_after} matches everything before it\n`);
    }
  }
}

function renderAuthority(
  stdout: { write(s: string): unknown },
  authority: SessionAuthorityView,
): void {
  switch (authority.status) {
    case "none":
      stdout.write("    no authority was recorded at start (the zero-configuration path)\n");
      return;
    case "unusable":
      // The bound policy and the initial declaration are still VERIFIED facts:
      // the session record's digests are re-verified on parse, and an invalid
      // expansion chain says nothing about them. Only the effective scope is
      // unknown, and no value is invented for it.
      stdout.write(
        `    effective scope: UNUSABLE (${authority.reason}${
          authority.at_sequence === undefined ? "" : ` at sequence ${String(authority.at_sequence)}`
        })\n`,
      );
      stdout.write("    the bound policy and initial declaration below are still verified\n");
      stdout.write(
        `    initial declared scope: ${authority.initial_scope === null ? "none" : "declared"}\n`,
      );
      if (authority.project_policy === null) {
        stdout.write("    bound project policy: none\n");
      } else {
        stdout.write("    bound project policy:\n");
        renderRules(stdout, authority.project_policy);
      }
      return;
    case "valid":
      stdout.write(
        `    initial declared scope: ${authority.initial_scope === null ? "none" : "declared"}\n`,
      );
      stdout.write(
        `    effective scope: ${
          authority.effective_scope === null ? "none" : (authority.effective_scope_digest ?? "")
        }\n`,
      );
      stdout.write(
        `    expansions that moved it: ${
          authority.effective_scope_sequences.length === 0
            ? "none"
            : authority.effective_scope_sequences.map(String).join(", ")
        }\n`,
      );
      if (authority.project_policy === null) {
        stdout.write("    bound project policy: none\n");
      } else {
        stdout.write("    bound project policy:\n");
        renderRules(stdout, authority.project_policy);
      }
      return;
  }
}

export class PolicyExplainCommand extends Command {
  static override paths = [["policy", "explain"]];

  static override usage = Command.Usage({
    description: "Show the policy that applies now, and what a session is judged by",
  });

  session = Option.String("--session", {
    description: "Also show the policy and scope this session is bound to",
  });

  strict = Option.Boolean("--strict", false, {
    description: "Exit non-zero when a project policy has a conflicting or unreachable rule",
  });

  json = Option.Boolean("--json", false, {
    description: "Emit machine-readable JSON to stdout (D20 contract)",
  });

  override async execute(): Promise<number> {
    const repoRoot = resolveRoot(this.context.stderr);
    if (repoRoot === null) return 1;

    const model: PolicyIntrospection = await resolvePolicyIntrospection({
      repoRoot,
      selector:
        this.session === undefined ? { kind: "none" } : { kind: "id", session_id: this.session },
    });

    // Strict applies per project-policy SECTION, so a clean live policy and a
    // conflicting bound one are distinguishable.
    const failures: string[] = [];
    if (this.strict) {
      if (model.live.project_policy.value !== null) {
        for (const rule of strictFailures(model.live.project_policy.value)) {
          failures.push(`current project policy: ${rule.rule_id}`);
        }
      }
      const bound =
        model.session?.authority.status === "valid" ||
        model.session?.authority.status === "unusable"
          ? model.session.authority.project_policy
          : null;
      if (bound !== null) {
        for (const rule of strictFailures(bound)) {
          failures.push(`session project policy: ${rule.rule_id}`);
        }
      }
    }
    const unusable = model.session?.authority.status === "unusable";

    if (this.json) {
      this.context.stdout.write(`${JSON.stringify(model, null, 2)}\n`);
    } else {
      this.renderHuman(model);
    }

    for (const failure of failures) {
      this.context.stderr.write(
        `Strict: ${failure} is conflicting or unreachable.\nVibeRevert changed nothing. Remove or reorder the rule, or drop --strict to report it as a warning.\n`,
      );
    }
    if (unusable) {
      this.context.stderr.write(
        `The expansion chain for this session does not fold, so its effective scope is unusable.\nVibeRevert changed nothing and deleted nothing. The bound policy and initial declaration above are still verified. Run \`viberevert scope show --session ${this.session ?? ""}\` for the chain state.\n`,
      );
    }
    return failures.length > 0 || unusable ? 1 : 0;
  }

  private renderHuman(model: PolicyIntrospection): void {
    const out = this.context.stdout;
    out.write("Current check policy (applies to ad-hoc checks now and to future sessions)\n");
    const checks = model.live.check_policy.value;
    out.write(`  block on: ${checks.riskBlockOn}    warn on: ${checks.riskWarnOn}\n`);
    out.write(
      `  enabled: ${Object.entries(checks.checks)
        .filter(([, on]) => on)
        .map(([name]) => name)
        .sort()
        .join(", ")}\n`,
    );

    out.write("\nCurrent project policy (applies to future sessions)\n");
    if (model.live.project_policy.value === null) {
      out.write("  no project policy configured\n");
    } else {
      renderRules(out, model.live.project_policy.value);
    }

    if (model.session === null) {
      if (this.session !== undefined) {
        out.write("\nNo session matched.\n");
      }
      return;
    }

    out.write(`\nSession ${model.session.session_id} (what this session is judged by)\n`);
    out.write("  Live configuration cannot change anything below this line.\n");
    out.write(
      `  session check policy: ${
        model.session.check_policy === null
          ? "none recorded; a session-bound check reads live configuration"
          : `block on ${model.session.check_policy.risk_block_on}, warn on ${model.session.check_policy.risk_warn_on}`
      }\n`,
    );
    renderAuthority(out, model.session.authority);
  }
}

function testRefusalCopy(refusal: PolicyTestRefusal): string {
  switch (refusal.code) {
    case "no_project_policy":
      return "No project policy is configured, so there is no rule to test.\nVibeRevert evaluated nothing and invented no decision. Declare `project_policy` in .viberevert.yml first.\n";
    case "no_paths":
      return "Pass at least one --path.\nA policy decides about a change, and a change has a path.\n";
    case "duplicate_path":
      return `--path ${refusal.detail ?? ""} was given more than once.\nVibeRevert evaluated nothing. Repeating a path does not widen the subject, so this is refused rather than ignored.\n`;
    case "invalid_path":
      return `\`${refusal.detail ?? ""}\` is not a repository-relative path.\nVibeRevert evaluated nothing. Paths must be relative to the repository root, with no \`..\` segments, matching what a contribution records.\n`;
    case "duplicate_change_type":
      return `--change-type ${refusal.detail ?? ""} was given more than once.\nVibeRevert evaluated nothing.\n`;
    case "invalid_change_type":
      return `\`${refusal.detail ?? ""}\` is not a change type.\nVibeRevert evaluated nothing. Valid values: ${TESTABLE_CHANGE_TYPES.join(", ")}.\n`;
    case "invalid_risk":
      return `\`${refusal.detail ?? ""}\` is not a risk value.\nVibeRevert evaluated nothing. Use none, low, medium, high or critical, or omit --risk to mean "unknown".\n`;
    case "invalid_pattern":
      return `A declared pattern cannot be compiled: ${refusal.detail ?? "unknown field"}.\nVibeRevert evaluated nothing. Fix the pattern in .viberevert.yml; see docs/scope-contract.md for the grammar.\n`;
  }
}

export class PolicyTestCommand extends Command {
  static override paths = [["policy", "test"]];

  static override usage = Command.Usage({
    description: "Ask what the current project policy would decide about a hypothetical change",
  });

  // NOT named `path`: clipanion's `Command` declares its own `path` member for
  // the resolved command path, and shadowing it would break its bookkeeping
  // while still type-checking under `override`.
  pathValues = Option.Array("--path", [], {
    description: "A path of the hypothetical change group; repeatable for rename aliases",
  });

  changeType = Option.Array("--change-type", [], {
    description: "added, deleted, modified or renamed; repeatable (default: modified)",
  });

  risk = Option.String("--risk", {
    description: "none, low, medium, high or critical; omitted means the risk is unknown",
  });

  json = Option.Boolean("--json", false, {
    description: "Emit machine-readable JSON to stdout (D20 contract)",
  });

  override async execute(): Promise<number> {
    const repoRoot = resolveRoot(this.context.stderr);
    if (repoRoot === null) return 1;

    const result = await runPolicyTest({
      repoRoot,
      paths: this.pathValues,
      changeTypes: this.changeType,
      ...(this.risk !== undefined ? { risk: this.risk } : {}),
    });

    if (result.outcome === "refused") {
      this.context.stderr.write(testRefusalCopy(result.refusal));
      return 1;
    }

    if (this.json) {
      this.context.stdout.write(`${JSON.stringify(policyTestJson(result), null, 2)}\n`);
      return 0;
    }

    const out = this.context.stdout;
    const v = result.verdict;
    out.write("Against the CURRENT project policy, which applies to future sessions.\n\n");
    out.write(`  paths:        ${result.subject.paths.join(", ")}\n`);
    out.write(`  change types: ${result.subject.change_types.join(", ")}\n`);
    out.write(
      `  risk:         ${result.subject.risk === null ? "unknown (risk rules cannot be evaluated)" : result.subject.risk}\n`,
    );
    if (v.classification !== undefined) {
      out.write(`  scope:        ${v.classification}\n`);
    }
    if (v.matched_protected_groups.length > 0) {
      out.write(`  protected:    ${v.matched_protected_groups.join(", ")}\n`);
    }

    out.write("\n");
    if (v.first_matched_rule_id === undefined) {
      out.write("No rule matched.\n");
    } else if (v.undetermined_by.length > 0) {
      // Deliberately NOT called a winner. A higher-precedence rule could not be
      // evaluated, so this rule is not proven to govern.
      out.write(
        `First match: ${v.first_matched_rule_id} would decide ${v.provisional_decision ?? ""}.\n`,
      );
      out.write(
        `NO GOVERNING RULE IS PROVEN: ${v.undetermined_by.join(", ")} has higher precedence and could not be evaluated.\n`,
      );
    } else {
      out.write(
        `First match: ${v.first_matched_rule_id} decides ${v.provisional_decision ?? ""}.\n`,
      );
    }
    if (v.undetermined_by.length > 0 && v.first_matched_rule_id === undefined) {
      out.write(`Could not be evaluated: ${v.undetermined_by.join(", ")}.\n`);
    }

    out.write("\nEvery rule, in precedence order:\n");
    for (const rule of v.rules) {
      out.write(
        `  ${rule.rule_id}  priority ${String(rule.priority)}  ${rule.decision}  -> ${rule.verdict}\n`,
      );
      for (const field of rule.fields) {
        out.write(
          `      ${field.field}: ${field.verdict}${
            field.matched_values.length > 0 ? ` (${field.matched_values.join(", ")})` : ""
          }\n`,
        );
      }
    }
    return 0;
  }
}
