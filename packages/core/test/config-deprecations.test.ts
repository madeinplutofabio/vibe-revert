// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: the deprecated-config diagnostic.

import { describe, expect, it } from "vitest";

import { type Config, ConfigSchema } from "../src/config.js";
import {
  CONFIG_DEPRECATION_CODES,
  configDeprecations,
  renderConfigDeprecation,
} from "../src/config-deprecations.js";

function config(raw: Record<string, unknown>): Config {
  return ConfigSchema.parse({ version: 1, ...raw });
}

describe("configDeprecations", () => {
  it("is silent for a config with nothing deprecated", () => {
    // The common case, and it must cost nothing visible: a warning on every
    // clean project would train people to ignore warnings.
    expect(configDeprecations(config({}))).toEqual([]);
    expect(
      configDeprecations(
        config({
          project_policy: {
            rules: [{ id: "a", when: { match_all: true }, decision: "ALLOW" }],
          },
        }),
      ),
    ).toEqual([]);
  });

  it("reports policies when it is present and NON-EMPTY", () => {
    const found = configDeprecations(config({ policies: ["basic/web-app", "basic/secrets"] }));
    expect(found).toHaveLength(1);
    expect(found[0]?.code).toBe("CONFIG_DEPRECATED_POLICIES");
    expect(found[0]?.key).toBe("policies");
  });

  it("is silent for an EMPTY policies list", () => {
    // An empty list carries no false expectation: there are no entries to
    // believe in. Warning about it would be noise on a config that is already
    // effectively clean.
    expect(configDeprecations(config({ policies: [] }))).toEqual([]);
  });

  it("states that the key was never enforced, not merely that it has no effect yet", () => {
    // The wording matters. "No runtime effect in this beta" reads as "not yet",
    // which is what the old docs said and is why a user could reasonably
    // believe a policy pack was coming into force. It never was.
    const found = configDeprecations(config({ policies: ["basic/secrets"] }));
    expect(found[0]?.message).toContain("never been enforced");
    expect(found[0]?.message).toContain("project_policy");
  });

  it("keeps the code registry closed and in sync with what can be emitted", () => {
    expect([...CONFIG_DEPRECATION_CODES]).toEqual(["CONFIG_DEPRECATED_POLICIES"]);
    const emittable = new Set(
      configDeprecations(config({ policies: ["x"] })).map((entry) => entry.code),
    );
    for (const code of CONFIG_DEPRECATION_CODES) {
      expect(emittable.has(code), code).toBe(true);
    }
  });
});

describe("renderConfigDeprecation", () => {
  const deprecation = configDeprecations(config({ policies: ["basic/web-app"] }))[0];

  it("carries the code in BOTH output modes", () => {
    // A structured consumer keys on the code, and a human reporting a problem
    // needs something to quote. Neither mode may drop it.
    if (deprecation === undefined) {
      throw new Error("expected a deprecation");
    }
    expect(renderConfigDeprecation(deprecation, "human")).toContain("CONFIG_DEPRECATED_POLICIES");
    expect(renderConfigDeprecation(deprecation, "structured")).toContain(
      "CONFIG_DEPRECATED_POLICIES",
    );
  });

  it("leads with the sentence for a human and with the code for a machine", () => {
    if (deprecation === undefined) {
      throw new Error("expected a deprecation");
    }
    expect(renderConfigDeprecation(deprecation, "human").startsWith("Warning:")).toBe(true);
    expect(
      renderConfigDeprecation(deprecation, "structured").startsWith("CONFIG_DEPRECATED_POLICIES "),
    ).toBe(true);
  });

  it("renders a single line in both modes", () => {
    // It goes to stderr beside other output, so a multi-line warning would
    // interleave badly with a command's own progress reporting.
    if (deprecation === undefined) {
      throw new Error("expected a deprecation");
    }
    for (const mode of ["human", "structured"] as const) {
      expect(renderConfigDeprecation(deprecation, mode)).not.toContain("\n");
    }
  });
});
