// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: every `viberevert init` profile must emit a config that
// `loadConfig` can actually load.
//
// =============================================================================
// Why this invariant did not exist, and what it would have caught
// =============================================================================
//
// `init.test.ts` byte-compares golden `.viberevert.yml` output for three
// profiles. A golden is only self-consistent with the template that produced
// it: nothing anywhere parsed a profile's output through `ConfigSchema`.
//
// Step 6 nearly retyped `config.policies` from a string array to an object,
// on the stated grounds that the key had zero consumers. It had zero READERS
// and five WRITERS: laravel, lovable, nextjs, python and rails all emitted
// `policies: [basic/web-app, ...]`. Since `ConfigSchema` is strict and
// `loadConfig` throws on a type mismatch, that retype would have made
// `viberevert init --profile nextjs` write a file VibeRevert then refuses to
// load, and every existing golden would still have matched its template.
//
// So the invariant is the generator against the schema, for every profile, in
// both directions that matter: it parses, and it declares nothing the schema
// does not know about.

import { ConfigSchema } from "@viberevert/core";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { BUILTIN_PROFILES, getProfileGenerator } from "../src/profiles/index.js";

/** Every profile's rendered config, parsed as YAML. */
function renderedConfig(profile: string): unknown {
  const generate = getProfileGenerator(profile);
  if (generate === undefined) {
    throw new Error(`no generator for built-in profile ${profile}`);
  }
  return parseYaml(generate({ projectName: "fixture-project" }));
}

describe("every init profile emits a loadable config", () => {
  it("covers every built-in profile, with none skipped", () => {
    // The list is the oracle: a seventh profile added without a case here
    // fails, rather than quietly shipping unvalidated output.
    expect(BUILTIN_PROFILES.length).toBeGreaterThan(0);
    for (const profile of BUILTIN_PROFILES) {
      expect(getProfileGenerator(profile), profile).toBeDefined();
    }
  });

  it.each([...BUILTIN_PROFILES])("%s parses under ConfigSchema", (profile) => {
    const parsed = ConfigSchema.safeParse(renderedConfig(profile));
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues, null, 2)).toBe(
      true,
    );
  });

  it.each([...BUILTIN_PROFILES])("%s emits valid YAML", (profile) => {
    // Separate from the schema check on purpose: a YAML syntax error and a
    // schema violation are different failures with different fixes, and
    // `loadConfig` reports them as different error classes.
    expect(renderedConfig(profile)).toBeTypeOf("object");
  });

  it.each([...BUILTIN_PROFILES])("%s no longer writes the deprecated policies key", (profile) => {
    // The population of configs carrying `policies` must stop growing. Old
    // files keep loading; new ones do not acquire it.
    const config = ConfigSchema.parse(renderedConfig(profile));
    expect(config.policies).toBeUndefined();
  });

  it("no profile declares project_policy yet", () => {
    // Nothing evaluates policy in step 6, so shipping a generated policy would
    // teach a vocabulary with no effect, which is exactly what `policies` did.
    // The zero-configuration path stays the default an `init` produces.
    for (const profile of BUILTIN_PROFILES) {
      const config = ConfigSchema.parse(renderedConfig(profile));
      expect(config.project_policy, profile).toBeUndefined();
    }
  });
});
