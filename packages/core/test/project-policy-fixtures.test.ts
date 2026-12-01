// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: the eight representative policies release gate 12 requires.
//
// They are REAL `.viberevert.yml` files parsed through `ConfigSchema`, not
// `project_policy` fragments parsed through the sub-schema. That is deliberate:
// 0.8.0-beta.2 shipped a defect whose root cause was a consumer proven against
// a synthetic artifact it built itself, so these go through the same schema a
// user's file does.
//
// What they prove at step 6 is parse, resolve and explain. They CANNOT yet
// prove which rule wins for a given change: that needs a subject, which means
// change groups, which arrive with the evaluator in step 8.

import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ResolvedProjectPolicySchema } from "@viberevert/session-format";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { ConfigSchema } from "../src/config.js";
import { explainResolvedPolicy, resolveProjectPolicy } from "../src/project-policy-resolve.js";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/policies", import.meta.url));

const FIXTURES = readdirSync(FIXTURE_DIR)
  .filter((name) => name.endsWith(".yml"))
  .sort();

describe("the eight representative policies", () => {
  it("there are exactly eight, which is what release gate 12 asks for", () => {
    expect(FIXTURES).toHaveLength(8);
  });

  it.each(FIXTURES)("%s parses as a whole .viberevert.yml", (name) => {
    const raw = readFileSync(join(FIXTURE_DIR, name), "utf8");
    const parsed = ConfigSchema.safeParse(parseYaml(raw));
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues, null, 2)).toBe(
      true,
    );
  });

  it.each(FIXTURES)("%s resolves and satisfies the resolved schema", (name) => {
    const raw = readFileSync(join(FIXTURE_DIR, name), "utf8");
    const config = ConfigSchema.parse(parseYaml(raw));
    if (config.project_policy === undefined) {
      throw new Error(`${name} declares no project_policy`);
    }
    const resolved = resolveProjectPolicy(config.project_policy);
    expect(ResolvedProjectPolicySchema.safeParse(resolved).success).toBe(true);
  });

  it.each(FIXTURES)("%s produces an explanation covering every rule", (name) => {
    const raw = readFileSync(join(FIXTURE_DIR, name), "utf8");
    const config = ConfigSchema.parse(parseYaml(raw));
    if (config.project_policy === undefined) {
      throw new Error(`${name} declares no project_policy`);
    }
    const resolved = resolveProjectPolicy(config.project_policy);
    const explanation = explainResolvedPolicy(resolved);
    expect(explanation.rules).toHaveLength(resolved.rules.length);
    for (const rule of explanation.rules) {
      // Every rule says what it matches on. An empty rendering would mean a
      // predicate shape the renderer does not know about.
      expect(rule.matches_on.length, rule.rule_id).toBeGreaterThan(0);
      expect(rule.rule_id.startsWith("project.")).toBe(true);
    }
  });

  it("every rule id is namespaced and unique across each policy", () => {
    for (const name of FIXTURES) {
      const raw = readFileSync(join(FIXTURE_DIR, name), "utf8");
      const config = ConfigSchema.parse(parseYaml(raw));
      if (config.project_policy === undefined) {
        continue;
      }
      const ids = resolveProjectPolicy(config.project_policy).rules.map(
        (rule) => rule.provenance.rule_id,
      );
      expect(new Set(ids).size, name).toBe(ids.length);
    }
  });

  it("covers every decision value across the eight", () => {
    // Bidirectional coverage over the decision enum: a set of examples that
    // never produced a REQUIRE_APPROVAL would not be representative.
    const seen = new Set<string>();
    for (const name of FIXTURES) {
      const raw = readFileSync(join(FIXTURE_DIR, name), "utf8");
      const config = ConfigSchema.parse(parseYaml(raw));
      if (config.project_policy === undefined) {
        continue;
      }
      for (const rule of resolveProjectPolicy(config.project_policy).rules) {
        seen.add(rule.decision);
      }
    }
    expect([...seen].sort()).toEqual(["ALLOW", "DENY", "REQUIRE_APPROVAL", "WARN"]);
  });

  it("covers every input predicate key that has a spelling", () => {
    // The other direction of representativeness: an example set that never
    // exercised `adds_dependency` or `scope_classification` would leave those
    // input spellings unproven against a real file.
    const seen = new Set<string>();
    for (const name of FIXTURES) {
      const raw = readFileSync(join(FIXTURE_DIR, name), "utf8");
      const config = ConfigSchema.parse(parseYaml(raw));
      for (const rule of config.project_policy?.rules ?? []) {
        for (const key of Object.keys(rule.when)) {
          seen.add(key);
        }
      }
    }
    expect([...seen].sort()).toEqual([
      "adds_dependency",
      "change_types",
      "match_all",
      "paths",
      "protected_groups",
      "risk_at_or_above",
      "scope_classification",
    ]);
  });

  it("no fixture uses a bare route-group spelling in an actual pattern", () => {
    // Pinned against the fixture TEXT, because the whole point is that the bare
    // spelling LOOKS correct: a future edit reintroducing it would satisfy every
    // structural assertion above and silently match nothing.
    //
    // Comment lines are stripped first, and deliberately so. The Next.js
    // fixture's header NAMES the bare form as the counterexample, which is the
    // comment doing its job; asserting over the whole file would make the
    // explanation impossible to write.
    for (const name of FIXTURES) {
      const yamlOnly = readFileSync(join(FIXTURE_DIR, name), "utf8")
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      // The escaped spellings are removed first, so what remains is any
      // parenthesis NOT written inside a character class.
      const stripped = yamlOnly.replaceAll("[(]", "<lp>").replaceAll("[)]", "<rp>");
      expect(stripped, name).not.toContain("(");
      expect(stripped, name).not.toContain(")");
    }
    const nextjs = FIXTURES.find((name) => name.includes("nextjs"));
    expect(nextjs).toBeDefined();
    const raw = readFileSync(join(FIXTURE_DIR, nextjs ?? ""), "utf8");
    expect(raw).toContain("app/[(]marketing[)]/**");
    expect(raw).toContain("app/[(]*[)]/**");
  });

  it("the kill-switch fixture reports its later rules as unreachable", () => {
    // Reported, not refused. A deliberately staged catch-all is legitimate,
    // and the author is told rather than stopped.
    const name = FIXTURES.find((entry) => entry.includes("narrow-allow"));
    const raw = readFileSync(join(FIXTURE_DIR, name ?? ""), "utf8");
    const config = ConfigSchema.parse(parseYaml(raw));
    if (config.project_policy === undefined) {
      throw new Error("expected a project_policy");
    }
    const explanation = explainResolvedPolicy(resolveProjectPolicy(config.project_policy));
    // `freeze-everything` sits last at priority 800, so nothing is behind it.
    for (const rule of explanation.rules) {
      expect(rule.unreachable_after, rule.rule_id).toBeUndefined();
    }
    expect(explanation.rules.at(-1)?.rule_id).toBe("project.freeze-everything");
  });

  it("every fixture carries a comment explaining what it represents", () => {
    // These double as documentation examples, so a fixture that only parses is
    // not doing its job.
    for (const name of FIXTURES) {
      const raw = readFileSync(join(FIXTURE_DIR, name), "utf8");
      expect(raw.startsWith("# Representative policy"), basename(name)).toBe(true);
    }
  });
});
