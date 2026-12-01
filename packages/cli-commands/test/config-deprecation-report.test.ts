// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 6: the deprecated-config diagnostic, as users see it.
//
// Three properties are asserted against a REAL command driven end to end
// rather than against the helper alone, because the helper cannot prove any of
// them on its own:
//
//   1. the exit code is unchanged;
//   2. STDOUT IS BYTE-FOR-BYTE UNCHANGED, which is what lets this land on six
//      commands without regenerating a single stdout golden;
//   3. stderr carries the stable code.
//
// `doctor` is the vehicle because it is the cheapest command to drive with a
// real config and no git work. The helper-level cases below then cover what a
// single command cannot: both output modes, and the collecting-sink form that
// `shell --pty` uses to satisfy its returns-copy-never-writes contract.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import { ConfigSchema } from "@viberevert/core";
import { Cli } from "clipanion";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { DoctorCommand } from "../src/commands/doctor.js";
import { reportConfigDeprecations } from "../src/config-deprecation-report.js";

const CONFIG_WITHOUT = `version: 1
project:
  name: deprecation-fixture
`;

const CONFIG_WITH = `version: 1
project:
  name: deprecation-fixture
policies:
  - basic/web-app
  - basic/secrets
`;

/** A Writable that accumulates everything written to it. */
function capturingStream(): { stream: Writable; text: () => string } {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += String(chunk);
      callback();
    },
  });
  return { stream, text: () => text };
}

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

describe("the deprecated-config diagnostic, through viberevert doctor", () => {
  let tmpRoot: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmpRoot = await mkdtemp(join(tmpdir(), "vr-deprecation-"));
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function runDoctor(configYaml: string): Promise<RunResult> {
    await writeFile(join(tmpRoot, ".viberevert.yml"), configYaml, "utf8");
    process.chdir(tmpRoot);
    const out = capturingStream();
    const err = capturingStream();
    const cli = new Cli();
    cli.register(DoctorCommand);
    const exitCode = await cli.run(["doctor"], {
      stdin: process.stdin,
      stdout: out.stream,
      stderr: err.stream,
    });
    return { exitCode, stdout: out.text(), stderr: err.text() };
  }

  it("leaves STDOUT byte-for-byte identical whether or not the key is present", async () => {
    // The load-bearing assertion. If this ever fails, every stdout golden on
    // every one of the six wired commands becomes sensitive to a deprecated
    // config key, which is exactly what keeping the warning on stderr avoids.
    const without = await runDoctor(CONFIG_WITHOUT);
    const withKey = await runDoctor(CONFIG_WITH);
    expect(withKey.stdout).toBe(without.stdout);
  });

  it("leaves the exit code unchanged", async () => {
    const without = await runDoctor(CONFIG_WITHOUT);
    const withKey = await runDoctor(CONFIG_WITH);
    expect(withKey.exitCode).toBe(without.exitCode);
  });

  it("writes the stable code to stderr, and only when the key is non-empty", async () => {
    const withKey = await runDoctor(CONFIG_WITH);
    expect(withKey.stderr).toContain("CONFIG_DEPRECATED_POLICIES");

    const without = await runDoctor(CONFIG_WITHOUT);
    expect(without.stderr).not.toContain("CONFIG_DEPRECATED_POLICIES");
  });

  it("still reports the config as VALID, because a deprecated key is not invalid", async () => {
    const withKey = await runDoctor(CONFIG_WITH);
    expect(withKey.stdout).toContain("valid (.viberevert.yml)");
    expect(withKey.stdout).not.toContain("INVALID");
  });

  it("warns exactly ONCE per invocation", async () => {
    const withKey = await runDoctor(CONFIG_WITH);
    const occurrences = withKey.stderr.split("CONFIG_DEPRECATED_POLICIES").length - 1;
    expect(occurrences).toBe(1);
  });

  it("says the key was never enforced, not that it is not enforced yet", async () => {
    // The whole reason this warning exists: those `basic/*` values read as
    // though a policy pack were in force, and nothing ever enforced them.
    const withKey = await runDoctor(CONFIG_WITH);
    expect(withKey.stderr).toContain("never been enforced");
  });
});

describe("reportConfigDeprecations", () => {
  function config(yaml: string) {
    return ConfigSchema.parse(parseYaml(yaml));
  }

  it("returns the number written, so a caller can assert it without scraping", () => {
    const sink = capturingStream();
    expect(reportConfigDeprecations(config(CONFIG_WITH), sink.stream, "human")).toBe(1);
    expect(reportConfigDeprecations(config(CONFIG_WITHOUT), sink.stream, "human")).toBe(0);
  });

  it("writes nothing at all for a clean config", () => {
    const sink = capturingStream();
    reportConfigDeprecations(config(CONFIG_WITHOUT), sink.stream, "human");
    expect(sink.text()).toBe("");
  });

  it("carries the code in both modes and renders one newline-terminated line", () => {
    for (const mode of ["human", "structured"] as const) {
      const sink = capturingStream();
      reportConfigDeprecations(config(CONFIG_WITH), sink.stream, mode);
      expect(sink.text(), mode).toContain("CONFIG_DEPRECATED_POLICIES");
      expect(sink.text().endsWith("\n"), mode).toBe(true);
      expect(sink.text().trimEnd().split("\n"), mode).toHaveLength(1);
    }
  });

  it("differs between the two modes, so the mode argument is not decorative", () => {
    const human = capturingStream();
    const structured = capturingStream();
    reportConfigDeprecations(config(CONFIG_WITH), human.stream, "human");
    reportConfigDeprecations(config(CONFIG_WITH), structured.stream, "structured");
    expect(human.text()).not.toBe(structured.text());
    expect(human.text().startsWith("Warning:")).toBe(true);
    expect(structured.text().startsWith("CONFIG_DEPRECATED_POLICIES ")).toBe(true);
  });

  it("works with a COLLECTING sink, which is the shell --pty form", () => {
    // `shell --pty`'s session port returns copy and never writes it, so it
    // collects through this same renderer. Sharing the renderer rather than
    // formatting its own line is what keeps the PTY path's wording from
    // drifting away from the other five commands.
    let collected = "";
    const written = reportConfigDeprecations(
      config(CONFIG_WITH),
      {
        write: (chunk: string) => {
          collected += chunk;
        },
      },
      "human",
    );
    expect(written).toBe(1);
    expect(collected).toContain("CONFIG_DEPRECATED_POLICIES");

    const direct = capturingStream();
    reportConfigDeprecations(config(CONFIG_WITH), direct.stream, "human");
    expect(collected).toBe(direct.text());
  });
});
