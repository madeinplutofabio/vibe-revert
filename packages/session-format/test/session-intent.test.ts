// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 5b: stored session intent.
//
// Two asymmetries carry most of the weight here, and both are deliberate:
//
//   - the FRESH unions reject a NUL while the LEGACY one accepts it, because
//     the shipped 1.0 validator accepted it and a lifted record must stay
//     readable;
//   - `legacy_unattributed` exists in the persisted union and NOT in the fresh
//     one, because only a lift may produce it.
//
// A test that only exercised the happy path would let either asymmetry invert
// without noticing.

import { describe, expect, it } from "vitest";

import {
  FRESH_SESSION_INTENT_CHANNELS,
  FreshSessionIntentSchema,
  LIFT_ONLY_INTENT_CHANNEL,
  liftLegacyTaskToIntent,
  SESSION_INTENT_CHANNELS,
  SessionIntentSchema,
} from "../src/index.js";

const NUL = "\u0000";

describe("channel coverage", () => {
  it("persists exactly three channels", () => {
    expect([...SESSION_INTENT_CHANNELS]).toEqual(["cli", "integration", "legacy_unattributed"]);
  });

  it("accepts exactly two channels on a fresh session", () => {
    expect([...FRESH_SESSION_INTENT_CHANNELS]).toEqual(["cli", "integration"]);
  });

  it("differs by EXACTLY the lift-only channel", () => {
    // The assertion that stops a new channel being added to one union and
    // forgotten in the other.
    const extra = SESSION_INTENT_CHANNELS.filter(
      (channel) => !FRESH_SESSION_INTENT_CHANNELS.includes(channel),
    );
    expect(extra).toEqual([LIFT_ONLY_INTENT_CHANNEL]);
  });
});

describe("the cli channel", () => {
  it("accepts a text-only record", () => {
    expect(SessionIntentSchema.safeParse({ channel: "cli", text: "fix auth" }).success).toBe(true);
    expect(FreshSessionIntentSchema.safeParse({ channel: "cli", text: "fix auth" }).success).toBe(
      true,
    );
  });

  it("refuses an integration_id, which belongs to the other channel", () => {
    expect(
      SessionIntentSchema.safeParse({ channel: "cli", text: "fix auth", integration_id: "mcp" })
        .success,
    ).toBe(false);
  });

  it("refuses blank text and a NUL", () => {
    expect(SessionIntentSchema.safeParse({ channel: "cli", text: "   " }).success).toBe(false);
    expect(SessionIntentSchema.safeParse({ channel: "cli", text: `a${NUL}b` }).success).toBe(false);
  });
});

describe("the integration channel", () => {
  const VALID = { channel: "integration", integration_id: "mcp", text: "fix auth" };

  it("accepts a record naming its integration", () => {
    expect(SessionIntentSchema.safeParse(VALID).success).toBe(true);
    expect(FreshSessionIntentSchema.safeParse(VALID).success).toBe(true);
  });

  it("requires the integration id", () => {
    expect(
      SessionIntentSchema.safeParse({ channel: "integration", text: "fix auth" }).success,
    ).toBe(false);
  });

  it("refuses a NUL in either string", () => {
    expect(SessionIntentSchema.safeParse({ ...VALID, text: `a${NUL}b` }).success).toBe(false);
    expect(SessionIntentSchema.safeParse({ ...VALID, integration_id: `m${NUL}p` }).success).toBe(
      false,
    );
  });
});

describe("the legacy_unattributed channel", () => {
  it("is persistable", () => {
    expect(
      SessionIntentSchema.safeParse({ channel: "legacy_unattributed", text: "old task" }).success,
    ).toBe(true);
  });

  it("is UNREACHABLE on a fresh session", () => {
    // The enforcement that matters: only a 1.0 lift may produce this channel.
    // A fresh session claiming it would be asserting that its own capture route
    // is unknown, which it is not.
    expect(
      FreshSessionIntentSchema.safeParse({ channel: "legacy_unattributed", text: "old task" })
        .success,
    ).toBe(false);
  });

  it("ACCEPTS a NUL, because the shipped 1.0 validator did", () => {
    // Not leniency. `SessionState.task` was `nonBlankString`, which accepts a
    // NUL, so tightening the legacy arm would make a schema-valid 1.0 artifact
    // unreadable AND would make `viberevert end` fail on a lifted session whose
    // task contains one.
    expect(
      SessionIntentSchema.safeParse({ channel: "legacy_unattributed", text: `a${NUL}b` }).success,
    ).toBe(true);
  });

  it("still refuses blank text", () => {
    expect(
      SessionIntentSchema.safeParse({ channel: "legacy_unattributed", text: "  " }).success,
    ).toBe(false);
  });
});

describe("the lift", () => {
  it("relabels a legacy task without touching the text", () => {
    expect(liftLegacyTaskToIntent("  spaced  task  ")).toEqual({
      channel: "legacy_unattributed",
      text: "  spaced  task  ",
    });
  });

  it("carries a NUL-bearing legacy task through verbatim", () => {
    const task = `audit${NUL}payments`;
    const lifted = liftLegacyTaskToIntent(task);
    expect(lifted.text).toBe(task);
    expect(SessionIntentSchema.safeParse(lifted).success).toBe(true);
  });

  it("produces a value the fresh schema refuses", () => {
    expect(FreshSessionIntentSchema.safeParse(liftLegacyTaskToIntent("old")).success).toBe(false);
  });
});

describe("unknown shapes", () => {
  it("refuses an unknown channel and an unknown key", () => {
    expect(SessionIntentSchema.safeParse({ channel: "user", text: "x" }).success).toBe(false);
    expect(
      SessionIntentSchema.safeParse({ channel: "cli", text: "x", recorded_at: "now" }).success,
    ).toBe(false);
  });

  it("refuses a bare string, which is what this replaced", () => {
    expect(SessionIntentSchema.safeParse("fix auth").success).toBe(false);
  });
});
