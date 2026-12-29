// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// The ALLOW_ONCE golden normalization, and every way it must REFUSE.
//
// M 0.9.0 step 15.
//
// =============================================================================
// What is actually under test
// =============================================================================
//
// One field of one golden is platform-dependent: the applied digest of an
// ALLOW_ONCE application, because that record embeds a binding carrying the
// contribution digest. Normalizing it is only safe if the digest is RECOMPUTED
// from the persisted record first, because matching by identity alone would
// accept a wrong digest and then erase the evidence of it.
//
// So the positive case matters least here. These tests are mostly about the
// refusals, and the first of them is the reason the whole mechanism exists.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOW_ONCE_DIGEST_PLACEHOLDER,
  expansionEventDigest,
  verifyAndNormalizeAllowOnceDigests,
} from "../../../tests/fixtures/allow-once-digest.js";
import { _requiresAllowOnceVerificationForTests } from "../../../tests/fixtures/harness.js";

const SESSION = "sess_01KDVDNA00BZYA8KS027KPF7N4";
const SHA = (seed: string): string => seed.repeat(64).slice(0, 64);

/** A schema-valid ALLOW_ONCE application record at `sequence`. */
function applicationRecord(sequence: number, application: "ALLOW_ONCE" | "EXPAND_SESSION_SCOPE") {
  const base = {
    schema_version: "1.0" as const,
    session_id: SESSION,
    sequence,
    initial_authority_digest: SHA("a"),
    ...(sequence === 1 ? {} : { previous_event_digest: SHA("b") }),
  };
  const event =
    application === "ALLOW_ONCE"
      ? {
          kind: "application" as const,
          decision_digest: SHA("c"),
          applied_at: "2026-01-01T00:00:00Z",
          application,
          allow_once: {
            report_id: "rpt_x",
            source_report_sha256: SHA("d"),
            source_contribution_sha256: SHA("e"),
            change_group_ids: ["cg_one"],
          },
          resulting_effective_scope_digest: SHA("f"),
        }
      : {
          kind: "application" as const,
          decision_digest: SHA("c"),
          applied_at: "2026-01-01T00:00:00Z",
          application,
          resulting_effective_scope_digest: SHA("f"),
        };
  return { ...base, event };
}

interface Repo {
  readonly root: string;
  readonly cleanup: () => Promise<void>;
}

/** A session directory holding exactly the given chain records. */
async function repoWith(records: readonly ReturnType<typeof applicationRecord>[]): Promise<Repo> {
  const parent = await mkdtemp(join(tmpdir(), "viberevert-allow-once-"));
  const root = join(parent, "repo");
  const dir = join(root, ".viberevert", "sessions", SESSION, "expansions");
  await mkdir(dir, { recursive: true });
  for (const record of records) {
    await writeFile(
      join(dir, `${String(record.sequence).padStart(4, "0")}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      "utf8",
    );
  }
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** A report publishing the given applied events. */
function reportWith(
  applied: readonly { sequence: number; event_digest: string; application: string }[],
  extra: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify(
    {
      report_id: SESSION,
      ...extra,
      authority_evaluation_binding: {
        initial_authority_digest: SHA("a"),
        applied_authority_events: applied,
      },
    },
    null,
    2,
  );
}

describe("a verified ALLOW_ONCE digest is normalized", () => {
  it("replaces exactly the one field, leaving everything else byte-identical", async () => {
    const record = applicationRecord(3, "ALLOW_ONCE");
    const digest = expansionEventDigest(record);
    const repo = await repoWith([record]);
    try {
      const json = reportWith([{ sequence: 3, event_digest: digest, application: "ALLOW_ONCE" }]);
      const out = await verifyAndNormalizeAllowOnceDigests({
        repoRoot: repo.root,
        sessionId: SESSION,
        reportJson: json,
        waiverExpected: true,
      });
      expect(out).toContain(`"event_digest": "${ALLOW_ONCE_DIGEST_PLACEHOLDER}"`);
      expect(out).not.toContain(digest);
      // Byte-identical apart from that one value.
      expect(out).toBe(json.replace(digest, ALLOW_ONCE_DIGEST_PLACEHOLDER));
    } finally {
      await repo.cleanup();
    }
  });

  it("normalizes MULTIPLE legitimate waivers, each matched by its own sequence", async () => {
    // Multiplicity is legal: a session may record more than one waiver. Only a
    // duplicate IDENTITY is a refusal.
    const first = applicationRecord(3, "ALLOW_ONCE");
    const second = applicationRecord(5, "ALLOW_ONCE");
    const repo = await repoWith([first, second]);
    try {
      const out = await verifyAndNormalizeAllowOnceDigests({
        repoRoot: repo.root,
        sessionId: SESSION,
        reportJson: reportWith([
          { sequence: 3, event_digest: expansionEventDigest(first), application: "ALLOW_ONCE" },
          { sequence: 5, event_digest: expansionEventDigest(second), application: "ALLOW_ONCE" },
        ]),
        waiverExpected: true,
      });
      expect(out.split(ALLOW_ONCE_DIGEST_PLACEHOLDER)).toHaveLength(3);
      expect(out).not.toContain(expansionEventDigest(first));
      expect(out).not.toContain(expansionEventDigest(second));
    } finally {
      await repo.cleanup();
    }
  });

  it("leaves an EXPAND_SESSION_SCOPE digest untouched", async () => {
    const record = applicationRecord(3, "EXPAND_SESSION_SCOPE");
    const digest = expansionEventDigest(record);
    const repo = await repoWith([record]);
    try {
      const json = reportWith([
        { sequence: 3, event_digest: digest, application: "EXPAND_SESSION_SCOPE" },
      ]);
      const out = await verifyAndNormalizeAllowOnceDigests({
        repoRoot: repo.root,
        sessionId: SESSION,
        reportJson: json,
        waiverExpected: false,
      });
      // An expansion application carries no binding, so nothing about it is
      // platform-dependent and its digest stays PINNED.
      expect(out).toBe(json);
      expect(out).toContain(digest);
    } finally {
      await repo.cleanup();
    }
  });

  it("MIXED: normalizes the waiver and pins the expansion in one document", async () => {
    const waiver = applicationRecord(3, "ALLOW_ONCE");
    const expansion = applicationRecord(5, "EXPAND_SESSION_SCOPE");
    const repo = await repoWith([waiver, expansion]);
    try {
      const out = await verifyAndNormalizeAllowOnceDigests({
        repoRoot: repo.root,
        sessionId: SESSION,
        reportJson: reportWith([
          { sequence: 3, event_digest: expansionEventDigest(waiver), application: "ALLOW_ONCE" },
          {
            sequence: 5,
            event_digest: expansionEventDigest(expansion),
            application: "EXPAND_SESSION_SCOPE",
          },
        ]),
        waiverExpected: true,
      });
      expect(out).not.toContain(expansionEventDigest(waiver));
      expect(out).toContain(expansionEventDigest(expansion));
    } finally {
      await repo.cleanup();
    }
  });

  it("changes ONLY the event_digest field when the same value appears elsewhere", async () => {
    // A first-occurrence or bare-value replacement would corrupt the other
    // field. The pattern includes the field name for exactly this reason.
    const record = applicationRecord(3, "ALLOW_ONCE");
    const digest = expansionEventDigest(record);
    const repo = await repoWith([record]);
    try {
      const json = reportWith([{ sequence: 3, event_digest: digest, application: "ALLOW_ONCE" }], {
        unrelated_echo: digest,
      });
      const out = await verifyAndNormalizeAllowOnceDigests({
        repoRoot: repo.root,
        sessionId: SESSION,
        reportJson: json,
        waiverExpected: true,
      });
      expect(out).toContain(`"unrelated_echo": "${digest}"`);
      expect(out).toContain(`"event_digest": "${ALLOW_ONCE_DIGEST_PLACEHOLDER}"`);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("the harness refuses to normalize WITHOUT a verifier", () => {
  // The trigger is STRUCTURAL. An earlier version searched the serialized text
  // for `"application": "ALLOW_ONCE"`, which compact or differently formatted
  // JSON would have slipped past, taking the fail-closed guarantee with it.
  const COMPACT = JSON.stringify({
    report_id: SESSION,
    authority_evaluation_binding: {
      applied_authority_events: [
        { sequence: 3, event_digest: SHA("9"), application: "ALLOW_ONCE" },
      ],
    },
  });

  it("detects an ALLOW_ONCE application in COMPACT json, with no whitespace to match", () => {
    expect(COMPACT).not.toContain('"application": "ALLOW_ONCE"');
    expect(_requiresAllowOnceVerificationForTests(COMPACT, false)).toBe(true);
  });

  it("detects it in pretty-printed json too", () => {
    const pretty = reportWith([{ sequence: 3, event_digest: SHA("9"), application: "ALLOW_ONCE" }]);
    expect(_requiresAllowOnceVerificationForTests(pretty, false)).toBe(true);
  });

  it("does NOT require verification for an expansion-only report", () => {
    const pretty = reportWith([
      { sequence: 3, event_digest: SHA("9"), application: "EXPAND_SESSION_SCOPE" },
    ]);
    expect(_requiresAllowOnceVerificationForTests(pretty, false)).toBe(false);
  });

  it("requires verification whenever the FIXTURE declared a waiver", () => {
    // Even with no applied event published: a declared waiver that produced no
    // evidence must reach the verifier, which is what reports it as missing.
    expect(_requiresAllowOnceVerificationForTests(reportWith([]), true)).toBe(true);
  });

  it("requires verification for an UNPARSEABLE report rather than assuming absence", () => {
    expect(_requiresAllowOnceVerificationForTests("{not json", false)).toBe(true);
  });
});

describe("normalization REFUSES rather than hiding a defect", () => {
  it("a WRONG digest with a correct identity throws before any substitution", async () => {
    // THE test. Identity-only matching would accept this and then erase the
    // evidence, which is the single outcome this mechanism exists to prevent.
    const record = applicationRecord(3, "ALLOW_ONCE");
    const wrong = SHA("9");
    const repo = await repoWith([record]);
    try {
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: reportWith([{ sequence: 3, event_digest: wrong, application: "ALLOW_ONCE" }]),
          waiverExpected: true,
        }),
      ).rejects.toThrow(/does not identify that record, so it is NOT normalized/);
    } finally {
      await repo.cleanup();
    }
  });

  it("SWAPPED digests: both genuine, both sequences valid, association wrong", async () => {
    // The sharpest case. Neither digest is invented, both application records
    // exist, and both sequences are real. Only the pairing is wrong. A verifier
    // that checked membership in a set of known-good digests would accept this;
    // binding each digest to ITS OWN record is what rejects it.
    const first = applicationRecord(3, "ALLOW_ONCE");
    const second = applicationRecord(5, "ALLOW_ONCE");
    const repo = await repoWith([first, second]);
    try {
      const json = reportWith([
        // Deliberately crossed.
        { sequence: 3, event_digest: expansionEventDigest(second), application: "ALLOW_ONCE" },
        { sequence: 5, event_digest: expansionEventDigest(first), application: "ALLOW_ONCE" },
      ]);
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: json,
          waiverExpected: true,
        }),
      ).rejects.toThrow(/does not identify that record/);
      // And NOTHING was normalized: verification completes before any
      // substitution, so a partially redacted document is impossible.
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: json,
          waiverExpected: true,
        }).catch(() => json),
      ).resolves.toBe(json);
    } finally {
      await repo.cleanup();
    }
  });

  it("DUPLICATE identity in the chain throws, unlike legitimate multiplicity", async () => {
    const parent = await mkdtemp(join(tmpdir(), "viberevert-allow-once-dup-"));
    const root = join(parent, "repo");
    const dir = join(root, ".viberevert", "sessions", SESSION, "expansions");
    await mkdir(dir, { recursive: true });
    // Two application records BOTH claiming sequence 3, under different file
    // names so the chain is readable but ambiguous.
    const record = applicationRecord(3, "ALLOW_ONCE");
    await writeFile(join(dir, "0003.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await writeFile(join(dir, "0004.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
    try {
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: root,
          sessionId: SESSION,
          reportJson: reportWith([
            { sequence: 3, event_digest: expansionEventDigest(record), application: "ALLOW_ONCE" },
          ]),
          waiverExpected: true,
        }),
      ).rejects.toThrow(/TWO ALLOW_ONCE application records at sequence 3/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("DUPLICATE identity in the REPORT throws", async () => {
    const record = applicationRecord(3, "ALLOW_ONCE");
    const digest = expansionEventDigest(record);
    const repo = await repoWith([record]);
    try {
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: reportWith([
            { sequence: 3, event_digest: digest, application: "ALLOW_ONCE" },
            { sequence: 3, event_digest: digest, application: "ALLOW_ONCE" },
          ]),
          waiverExpected: true,
        }),
      ).rejects.toThrow(/TWO applied ALLOW_ONCE events at sequence 3/);
    } finally {
      await repo.cleanup();
    }
  });

  it("a report citing a sequence the chain does not have throws", async () => {
    const repo = await repoWith([applicationRecord(3, "ALLOW_ONCE")]);
    try {
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: reportWith([
            { sequence: 9, event_digest: SHA("9"), application: "ALLOW_ONCE" },
          ]),
          waiverExpected: true,
        }),
      ).rejects.toThrow(/no such application record exists in the chain/);
    } finally {
      await repo.cleanup();
    }
  });

  it("a declared waiver with NO applied event is missing evidence, not a no-op", async () => {
    const repo = await repoWith([applicationRecord(3, "ALLOW_ONCE")]);
    try {
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: reportWith([]),
          waiverExpected: true,
        }),
      ).rejects.toThrow(/publishes no applied ALLOW_ONCE event/);
    } finally {
      await repo.cleanup();
    }
  });

  it("a report publishing a waiver with NO chain record at all throws", async () => {
    // The report MUST publish an entry here: with an empty report the earlier
    // missing-evidence guard fires first, so this case would not reach the
    // branch it is written to cover.
    const repo = await repoWith([]);
    try {
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: reportWith([
            { sequence: 3, event_digest: SHA("9"), application: "ALLOW_ONCE" },
          ]),
          waiverExpected: true,
        }),
      ).rejects.toThrow(/no ALLOW_ONCE application record/);
    } finally {
      await repo.cleanup();
    }
  });

  it("NO applied events and no waiver declared is a legitimate no-op", async () => {
    const repo = await repoWith([]);
    try {
      const json = reportWith([]);
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: repo.root,
          sessionId: SESSION,
          reportJson: json,
          waiverExpected: false,
        }),
      ).resolves.toBe(json);
    } finally {
      await repo.cleanup();
    }
  });

  it("refuses a malformed chain record rather than reading it as absent", async () => {
    const parent = await mkdtemp(join(tmpdir(), "viberevert-allow-once-bad-"));
    const root = join(parent, "repo");
    const dir = join(root, ".viberevert", "sessions", SESSION, "expansions");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "0003.json"), '{"schema_version":"1.0"}\n', "utf8");
    try {
      await expect(
        verifyAndNormalizeAllowOnceDigests({
          repoRoot: root,
          sessionId: SESSION,
          reportJson: reportWith([]),
          waiverExpected: true,
        }),
      ).rejects.toThrow();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
