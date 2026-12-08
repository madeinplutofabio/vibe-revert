// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 10b: the expansion-chain store.
//
// Two halves. The READER's refusals, each of which is something a user has to
// act on, and the PUBLICATION path, where the question is what a crash leaves
// behind rather than whether the happy path works.

import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthoritySnapshot,
  AuthoritySnapshotSchema,
  effectiveScopeDigest,
  expansionEventDigest,
  initialAuthorityDigest,
  scopeContractDigest,
} from "@viberevert/session-format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appendExpansionEvent,
  expansionChainHead,
  expansionsDir,
  readExpansionChain,
  withAuthorityLock,
} from "../src/index.js";

const SESSION = "sess_01JV8Y7W2M7AABCDEFGHJKMNPQ";
const OTHER_SESSION = "sess_01JV8Y7W2M7AABCDEFGHJKMNPZ";
const AT = "2026-12-08T10:00:00Z";

const CONTRACT = {
  paths: { allowed: ["src/**"], denied: [] as string[], protected: [] as string[] },
};
const WIDER = {
  paths: { allowed: ["docs/**", "src/**"], denied: [] as string[], protected: [] as string[] },
};

const AUTHORITY: AuthoritySnapshot = AuthoritySnapshotSchema.parse({
  scope: { contract: CONTRACT, acceptance: { kind: "config_declared", authorized_at: AT } },
  scope_digest: scopeContractDigest(CONTRACT),
});

let repoRoot: string;

const LOCK_OPTS = () => ({
  repoRoot,
  command: "viberevert test",
  startedAt: AT,
  pid: 1,
  host: "test-host",
});

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), "vr-expansion-store-"));
  await mkdir(join(repoRoot, ".viberevert", "sessions", SESSION), { recursive: true });
  await writeSessionJson();
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

/** Enough of a session record for `loadSession` to accept. */
async function writeSessionJson(): Promise<void> {
  const state = {
    schema_version: "1.1",
    id: SESSION,
    checkpoint_id: "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ",
    started_at: AT,
    before_status_path: `.viberevert/sessions/${SESSION}/before-status.txt`,
    commands_log_path: `.viberevert/sessions/${SESSION}/commands.log`,
    authority_snapshot: AUTHORITY,
  };
  await writeFile(
    join(repoRoot, ".viberevert", "sessions", SESSION, "session.json"),
    `${JSON.stringify(state, null, 2)}\n`,
  );
}

const REQUEST_PAYLOAD = {
  kind: "request" as const,
  source: { kind: "cli" as const },
  requested_at: AT,
  base_effective_scope_digest: effectiveScopeDigest(CONTRACT),
  proposed_scope: WIDER,
};

async function appendRequest(): Promise<string> {
  return withAuthorityLock(LOCK_OPTS(), async (token) => {
    const out = await appendExpansionEvent(token, {
      repoRoot,
      sessionId: SESSION,
      authority: AUTHORITY,
      event: REQUEST_PAYLOAD,
    });
    if (out.kind !== "published") throw new Error(`expected published, got ${out.reason}`);
    return out.digest;
  });
}

function recordPath(sequence: string): string {
  return join(expansionsDir(repoRoot, SESSION), `${sequence}.json`);
}

describe("an absent directory is an empty chain", () => {
  it("reads as empty rather than failing", async () => {
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("read");
    if (read.kind === "read") expect(read.events).toEqual([]);
  });

  it("folds to a null head", async () => {
    expect(expansionChainHead([])).toBeNull();
  });
});

describe("publication", () => {
  it("writes 0001.json and leaves no temporary name", async () => {
    await appendRequest();
    const entries = await readdir(expansionsDir(repoRoot, SESSION));
    expect(entries).toEqual(["0001.json"]);
  });

  it("zero-pads so lexical order is sequence order", async () => {
    await appendRequest();
    await appendRequest();
    const entries = (await readdir(expansionsDir(repoRoot, SESSION))).slice().sort();
    expect(entries).toEqual(["0001.json", "0002.json"]);
  });

  it("refuses a destination that already exists, rather than replacing it", async () => {
    // `link` fails EEXIST, which is the whole reason publication is not a
    // rename: a rename REPLACES on POSIX, and a chain sequence must be claimed
    // exactly once.
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    await writeFile(recordPath("0001"), "{}\n");
    await expect(appendRequest()).rejects.toThrow();
    // And the squatter's bytes are untouched.
    expect(await readFile(recordPath("0001"), "utf8")).toBe("{}\n");
  });

  it("chains the predecessor digest and refuses nothing on a valid extension", async () => {
    const first = await appendRequest();
    await appendRequest();
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    expect(read.events[1]?.previous_event_digest).toBe(first);
  });
});

describe("the reader's refusals", () => {
  it("IGNORES a leftover temporary name", async () => {
    // `publishFileNoReplace` can leave one after a crash or a failed cleanup.
    // Inert by name is what makes that harmless.
    await appendRequest();
    await writeFile(join(expansionsDir(repoRoot, SESSION), "0002.json.tmp.deadbeef"), "garbage");
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("read");
    if (read.kind === "read") expect(read.events).toHaveLength(1);
  });

  it("refuses a symlinked record rather than following it", async () => {
    await appendRequest();
    const target = recordPath("0001");
    try {
      await symlink(target, recordPath("0002"));
    } catch {
      // Windows without developer mode refuses symlink creation. Skipping is
      // honest: the refusal is still asserted on every platform that can make
      // one, and the directory case below covers the rest.
      return;
    }
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("NOT_A_REGULAR_FILE");
  });

  it("refuses a DIRECTORY with a record's name", async () => {
    await mkdir(recordPath("0001"), { recursive: true });
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("NOT_A_REGULAR_FILE");
  });

  it("refuses a name whose sequence is not the one inside", async () => {
    await appendRequest();
    const bytes = await readFile(recordPath("0001"));
    await writeFile(recordPath("0007"), bytes);
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") {
      expect(read.reason).toBe("SEQUENCE_NAME_MISMATCH");
      expect(read.at_path).toContain("0007.json");
    }
  });

  it("refuses a record from ANOTHER session", async () => {
    await appendRequest();
    const raw = JSON.parse(await readFile(recordPath("0001"), "utf8")) as Record<string, unknown>;
    await writeFile(
      recordPath("0001"),
      `${JSON.stringify({ ...raw, session_id: OTHER_SESSION }, null, 2)}\n`,
    );
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("FOREIGN_SESSION");
  });

  it("refuses a record bound to a DIFFERENT session-start authority", async () => {
    // Checked at READ time, so the property holds on every read rather than
    // only when the record was written.
    await appendRequest();
    const raw = JSON.parse(await readFile(recordPath("0001"), "utf8")) as Record<string, unknown>;
    await writeFile(
      recordPath("0001"),
      `${JSON.stringify({ ...raw, initial_authority_digest: "f".repeat(64) }, null, 2)}\n`,
    );
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("FOREIGN_AUTHORITY");
  });

  it("refuses unparseable bytes", async () => {
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    await writeFile(recordPath("0001"), "not json");
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("MALFORMED_RECORD");
  });

  it("refuses a schema-invalid record", async () => {
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    await writeFile(recordPath("0001"), `${JSON.stringify({ schema_version: "1.0" })}\n`);
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("MALFORMED_RECORD");
  });

  it("names the LOWEST offending record, not whichever the filesystem listed first", async () => {
    await appendRequest();
    await appendRequest();
    await mkdir(recordPath("0003"), { recursive: true });
    await mkdir(recordPath("0004"), { recursive: true });
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.at_path).toContain("0003.json");
  });

  it("refuses an append onto an unreadable chain", async () => {
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    await writeFile(recordPath("0001"), "not json");
    const out = await withAuthorityLock(LOCK_OPTS(), (token) =>
      appendExpansionEvent(token, {
        repoRoot,
        sessionId: SESSION,
        authority: AUTHORITY,
        event: REQUEST_PAYLOAD,
      }),
    );
    expect(out.kind).toBe("refused");
    if (out.kind === "refused") expect(out.reason).toBe("MALFORMED_RECORD");
  });
});

describe("read-back verification happens before publication", () => {
  it("publishes a record that hashes to the digest it reports", async () => {
    const digest = await appendRequest();
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    const event = read.events[0];
    expect(event).toBeDefined();
    if (event === undefined) return;
    expect(expansionEventDigest(event)).toBe(digest);
    expect(event.initial_authority_digest).toBe(initialAuthorityDigest(SESSION, AUTHORITY));
  });

  it("requires the capability", async () => {
    // Not a style rule. An append outside the lock could read the same head as
    // a concurrent one and claim the same sequence.
    const forged = { repoRoot } as never;
    expect(() =>
      appendExpansionEvent(forged, {
        repoRoot,
        sessionId: SESSION,
        authority: AUTHORITY,
        event: REQUEST_PAYLOAD,
      }),
    ).toThrow(/authority-lock token/);
  });
});

describe("hard links are what make publication no-replace", () => {
  it("is available on this filesystem, or the store says so", async () => {
    // Recorded rather than assumed: `link` is unavailable on exFAT and some
    // network shares, and the store refuses there instead of falling back to a
    // rename that would silently replace.
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    const a = join(expansionsDir(repoRoot, SESSION), "probe-a");
    const b = join(expansionsDir(repoRoot, SESSION), "probe-b");
    await writeFile(a, "x");
    await link(a, b);
    await expect(link(a, b)).rejects.toMatchObject({ code: "EEXIST" });
    await chmod(a, 0o644);
  });
});

describe("the fold runs over the candidate, not only chain coherence", () => {
  it("refuses an application whose request base no longer matches", async () => {
    // Chain coherence cannot see this: both requests are individually valid and
    // the references all resolve. Only the FOLD knows the base moved, and a
    // published stale application would make every later read refuse.
    const firstRequest = await appendRequest();
    const secondRequest = await appendRequest();

    const allow = async (requestDigest: string, proposed: typeof WIDER) =>
      withAuthorityLock(LOCK_OPTS(), async (token) => {
        const decision = await appendExpansionEvent(token, {
          repoRoot,
          sessionId: SESSION,
          authority: AUTHORITY,
          event: {
            kind: "decision",
            request_digest: requestDigest,
            decided_at: AT,
            decision: "ALLOW",
            reason_codes: ["expansion.cli_allowed"],
            source: { kind: "cli" },
            intended_application: { application: "EXPAND_SESSION_SCOPE" },
          },
        });
        if (decision.kind !== "published") throw new Error(`decision: ${decision.reason}`);
        return appendExpansionEvent(token, {
          repoRoot,
          sessionId: SESSION,
          authority: AUTHORITY,
          event: {
            kind: "application",
            decision_digest: decision.digest,
            applied_at: AT,
            application: "EXPAND_SESSION_SCOPE",
            resulting_effective_scope_digest: effectiveScopeDigest(proposed),
          },
        });
      });

    const applied = await allow(firstRequest, WIDER);
    expect(applied.kind).toBe("published");

    // The second request was computed against the pre-expansion scope.
    await expect(allow(secondRequest, WIDER)).rejects.toThrow(/no effective scope/);

    // And the chain still reads cleanly, which is the property at risk.
    const read = await readExpansionChain(repoRoot, SESSION, AUTHORITY);
    expect(read.kind).toBe("read");
  });
});
