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
  AuthorityExpansionEventSchema,
  type AuthoritySnapshot,
  AuthoritySnapshotSchema,
  effectiveScopeDigest,
  expansionEventDigest,
  initialAuthorityDigest,
  projectPolicyDigest,
  scopeContractDigest,
} from "@viberevert/session-format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appendExpansionEvent,
  type ExpansionAppendResult,
  type ExpansionChainRead,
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
  // `session_id`, not `id`. The old fixture said `id` and nothing noticed,
  // because the store never loaded the session at all. That it now matters is
  // the correction working.
  const state = {
    schema_version: "1.1",
    session_id: SESSION,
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
      event: REQUEST_PAYLOAD,
    });
    if (out.kind !== "published") throw new Error(`expected published, got ${out.reason}`);
    return out.digest;
  });
}

/**
 * The raw append outcome, refusals included.
 *
 * `appendRequest` throws on anything that is not `published`, which makes
 * `rejects.toThrow()` unable to tell a STRUCTURED refusal from a THROWN error.
 * A test asserting the wrong channel is how the occupied-destination guarantee
 * came to be documented here while a different branch was being exercised.
 */
async function appendRequestOutcome(): Promise<Awaited<ReturnType<typeof appendExpansionEvent>>> {
  return withAuthorityLock(LOCK_OPTS(), async (token) =>
    appendExpansionEvent(token, {
      repoRoot,
      sessionId: SESSION,
      event: REQUEST_PAYLOAD,
    }),
  );
}

function recordPath(sequence: string): string {
  return join(expansionsDir(repoRoot, SESSION), `${sequence}.json`);
}

describe("an absent directory is an empty chain", () => {
  it("reads as empty rather than failing", async () => {
    const read = await readExpansionChain(repoRoot, SESSION);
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

  it("REFUSES an append onto a malformed existing record, leaving its bytes", async () => {
    // What this actually exercises. A squatter at the first record name makes
    // the chain READ refuse, so publication is never attempted and `link` never
    // runs. The occupied-destination guarantee the previous version of this test
    // claimed is asserted where it belongs, against `publishFileNoReplace` in
    // `atomic.test.ts`, because here it is unreachable.
    //
    // Asserted as a STRUCTURED refusal with its reason, not as a throw: the two
    // channels mean different things to every caller, and `rejects.toThrow()`
    // accepts either.
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    await writeFile(recordPath("0001"), "{}\n");

    const outcome = await appendRequestOutcome();
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("expected a structured refusal");
    expect(outcome.reason).toBe("MALFORMED_RECORD");

    // And the squatter's bytes are untouched.
    expect(await readFile(recordPath("0001"), "utf8")).toBe("{}\n");
  });

  it("chains the predecessor digest and refuses nothing on a valid extension", async () => {
    const first = await appendRequest();
    await appendRequest();
    const read = await readExpansionChain(repoRoot, SESSION);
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
    const read = await readExpansionChain(repoRoot, SESSION);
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
    const read = await readExpansionChain(repoRoot, SESSION);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("NOT_A_REGULAR_FILE");
  });

  it("refuses a DIRECTORY with a record's name", async () => {
    await mkdir(recordPath("0001"), { recursive: true });
    const read = await readExpansionChain(repoRoot, SESSION);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("NOT_A_REGULAR_FILE");
  });

  it("refuses a name whose sequence is not the one inside", async () => {
    await appendRequest();
    const bytes = await readFile(recordPath("0001"));
    await writeFile(recordPath("0007"), bytes);
    const read = await readExpansionChain(repoRoot, SESSION);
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
    const read = await readExpansionChain(repoRoot, SESSION);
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
    const read = await readExpansionChain(repoRoot, SESSION);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("FOREIGN_AUTHORITY");
  });

  it("refuses unparseable bytes", async () => {
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    await writeFile(recordPath("0001"), "not json");
    const read = await readExpansionChain(repoRoot, SESSION);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("MALFORMED_RECORD");
  });

  it("refuses a schema-invalid record", async () => {
    await mkdir(expansionsDir(repoRoot, SESSION), { recursive: true });
    await writeFile(recordPath("0001"), `${JSON.stringify({ schema_version: "1.0" })}\n`);
    const read = await readExpansionChain(repoRoot, SESSION);
    expect(read.kind).toBe("refused");
    if (read.kind === "refused") expect(read.reason).toBe("MALFORMED_RECORD");
  });

  it("names the LOWEST offending record, not whichever the filesystem listed first", async () => {
    await appendRequest();
    await appendRequest();
    await mkdir(recordPath("0003"), { recursive: true });
    await mkdir(recordPath("0004"), { recursive: true });
    const read = await readExpansionChain(repoRoot, SESSION);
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
    const read = await readExpansionChain(repoRoot, SESSION);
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
    const read = await readExpansionChain(repoRoot, SESSION);
    expect(read.kind).toBe("read");
  });
});

// =============================================================================
// M 0.9.0 step 10b correction: the authority is DERIVED, never supplied
// =============================================================================

describe("the binding comes from disk, not from the caller", () => {
  /** A second session, with a DIFFERENT authority, for the substitution case. */
  const SESSION_B = "sess_01JV8Y7W2M7AABCDEFGHJKMNPR";
  const CONTRACT_B = {
    paths: { allowed: ["lib/**"], denied: [] as string[], protected: [] as string[] },
  };
  const AUTHORITY_B: AuthoritySnapshot = AuthoritySnapshotSchema.parse({
    scope: { contract: CONTRACT_B, acceptance: { kind: "config_declared", authorized_at: AT } },
    scope_digest: scopeContractDigest(CONTRACT_B),
  });

  async function writeSessionRecord(
    sessionId: string,
    authority: AuthoritySnapshot | undefined,
  ): Promise<void> {
    const dir = join(repoRoot, ".viberevert", "sessions", sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.json"),
      `${JSON.stringify(
        {
          schema_version: "1.1",
          session_id: sessionId,
          checkpoint_id: "cp_01JV8Y7W2M7AABCDEFGHJKMNPQ",
          started_at: AT,
          before_status_path: `.viberevert/sessions/${sessionId}/before-status.txt`,
          commands_log_path: `.viberevert/sessions/${sessionId}/commands.log`,
          ...(authority !== undefined ? { authority_snapshot: authority } : {}),
        },
        null,
        2,
      )}\n`,
    );
  }

  it("refuses NO_BOUND_AUTHORITY on READ, without validating records that exist", async () => {
    // The read refusal matters as much as the write one: with no stored
    // snapshot there is no digest to compare, so `FOREIGN_AUTHORITY` cannot be
    // evaluated and an empty answer would imply the records had been checked.
    await writeSessionRecord(SESSION_B, undefined);
    const dir = join(repoRoot, ".viberevert", "sessions", SESSION_B, "expansions");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "0001.json"), `${JSON.stringify({ anything: true })}\n`);

    const read = await readExpansionChain(repoRoot, SESSION_B);
    expect(read.kind).toBe("refused");
    if (read.kind !== "refused") return;
    expect(read.reason).toBe("NO_BOUND_AUTHORITY");
    expect(read.at_path).toContain("session.json");
  });

  it("refuses NO_DECLARED_SCOPE on READ for a policy-only session", async () => {
    const policy = {
      protected_path_groups: [],
      rules: [
        {
          predicate: { match_all: true as const },
          decision: "ALLOW" as const,
          provenance: {
            rule_id: "project.baseline",
            origin: "local_project" as const,
            layer: "project" as const,
            priority: 100,
          },
        },
      ],
    };
    const policyOnly = AuthoritySnapshotSchema.parse({
      policy,
      policy_digest: projectPolicyDigest(policy),
    });
    await writeSessionRecord(SESSION_B, policyOnly);

    const read = await readExpansionChain(repoRoot, SESSION_B);
    expect(read.kind).toBe("refused");
    if (read.kind !== "refused") return;
    expect(read.reason).toBe("NO_DECLARED_SCOPE");
  });

  it("refuses both on APPEND, publishing nothing", async () => {
    await writeSessionRecord(SESSION_B, undefined);
    const out = await withAuthorityLock(LOCK_OPTS(), (token) =>
      appendExpansionEvent(token, {
        repoRoot,
        sessionId: SESSION_B,
        event: REQUEST_PAYLOAD,
      }),
    );
    expect(out.kind).toBe("refused");
    if (out.kind === "refused") expect(out.reason).toBe("NO_BOUND_AUTHORITY");
    await expect(
      readdir(join(repoRoot, ".viberevert", "sessions", SESSION_B, "expansions")),
    ).rejects.toThrow();
  });

  it("IGNORES an obsolete authority argument and loads the session's own", async () => {
    // THE SUBSTITUTION REGRESSION, and the construction matters.
    //
    // Session B's directory holds a record naming B, so `FOREIGN_SESSION`
    // passes, with an `initial_authority_digest` derived from A. The OLD API
    // accepted exactly this when the caller supplied A's snapshot. Called here
    // through an untyped reference WITH A's snapshot still passed as the
    // obsolete third argument, so the hole is proven closed for JavaScript
    // consumers and not only for type-checked ones.
    await writeSessionRecord(SESSION_B, AUTHORITY_B);
    const dir = join(repoRoot, ".viberevert", "sessions", SESSION_B, "expansions");
    await mkdir(dir, { recursive: true });

    const forged = AuthorityExpansionEventSchema.parse({
      schema_version: "1.0",
      session_id: SESSION_B,
      sequence: 1,
      // Derived from session A's authority, which B's record does not have.
      initial_authority_digest: initialAuthorityDigest(SESSION, AUTHORITY),
      event: REQUEST_PAYLOAD,
    });
    await writeFile(join(dir, "0001.json"), `${JSON.stringify(forged, null, 2)}\n`);

    const untyped = readExpansionChain as unknown as (
      repoRoot: string,
      sessionId: string,
      authority: AuthoritySnapshot,
    ) => Promise<ExpansionChainRead>;
    const read = await untyped(repoRoot, SESSION_B, AUTHORITY);

    expect(read.kind).toBe("refused");
    if (read.kind !== "refused") return;
    // FOREIGN_AUTHORITY, not FOREIGN_SESSION: the record names the right
    // session, so this isolates the binding check rather than tripping an
    // earlier one.
    expect(read.reason).toBe("FOREIGN_AUTHORITY");
  });

  it("ignores forged binding fields on APPEND and derives every one", async () => {
    // An untyped caller cannot make any binding field authoritative, and the
    // forged values are deliberately WRONG so a passing assertion cannot be
    // explained by them happening to match.
    const untypedAppend = appendExpansionEvent as unknown as (
      token: Parameters<typeof appendExpansionEvent>[0],
      candidate: Record<string, unknown>,
    ) => Promise<ExpansionAppendResult>;

    const out = await withAuthorityLock(LOCK_OPTS(), (token) =>
      untypedAppend(token, {
        repoRoot,
        sessionId: SESSION,
        event: REQUEST_PAYLOAD,
        authority: AUTHORITY_B,
        session_id: SESSION_B,
        initial_authority_digest: "f".repeat(64),
        sequence: 99,
        previous_event_digest: "e".repeat(64),
      }),
    );
    expect(out.kind).toBe("published");
    if (out.kind !== "published") return;

    // Every binding field is the store's, read back off disk.
    const read = await readExpansionChain(repoRoot, SESSION);
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    const event = read.events[0];
    expect(event).toBeDefined();
    if (event === undefined) return;
    expect(event.session_id).toBe(SESSION);
    expect(event.sequence).toBe(1);
    expect(event.previous_event_digest).toBeUndefined();
    expect(event.initial_authority_digest).toBe(initialAuthorityDigest(SESSION, AUTHORITY));
  });

  it("does not accept an authority argument at either boundary", async () => {
    // Compile-time half, for typed consumers. The runtime halves above cover
    // the untyped ones.
    await writeSessionRecord(SESSION_B, AUTHORITY_B);
    // @ts-expect-error authority is no longer accepted
    await readExpansionChain(repoRoot, SESSION_B, AUTHORITY_B);
    await withAuthorityLock(LOCK_OPTS(), (token) =>
      appendExpansionEvent(token, {
        repoRoot,
        sessionId: SESSION_B,
        // @ts-expect-error authority is no longer accepted
        authority: AUTHORITY_B,
        event: REQUEST_PAYLOAD,
      }),
    );
  });
});
