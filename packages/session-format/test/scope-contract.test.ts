// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 0B: the scope contract, its atoms, and the proposal/acceptance
// split.
//
// The pattern atom gets a full accept-and-refuse table rather than a few spot
// checks, because every refusal below is a decision with a reason and a silent
// change to any of them would alter what a user's own declaration means.

import { describe, expect, it } from "vitest";

import {
  AuthoritativeScopeSchema,
  DependencyConstraintsSchema,
  isScopePattern,
  nonEmptySortedUniqueScopePatternArray,
  persistedFreeText,
  SCOPE_CONSTRAINT_FIELDS,
  SCOPE_MATCH_OPTIONS,
  SCOPE_PROPOSAL_KEYS,
  ScopeAcceptanceSchema,
  ScopeClassificationSchema,
  ScopeLimitsSchema,
  ScopePathRulesSchema,
  ScopeProposalSchema,
  SESSION_SCOPE_CONTRACT_KEYS,
  SessionScopeContractSchema,
  scopePatternRejectionReason,
  sortedUniqueScopePatternArray,
} from "../src/index.js";

const NUL = "\u0000";
const AT = "2026-11-30T12:00:00Z";

describe("isScopePattern", () => {
  const ACCEPTED = [
    "src/**",
    "src/**/*.ts",
    ".env*",
    ".github/workflows/deploy.yml",
    "a",
    "packages/*/src/**",
    // M 0.9.0 step 6: the supported language is literal segments, `*`, `**`,
    // `?`, and terminated `[...]` classes.
    "src/?.ts",
    "src/[a-z]*.ts",
    "app/[(]marketing[)]/**",
    "app/[(]*[)]/page.tsx",
    "src/[{]x[}]/**",
    // Measured literal: `a|b` compiles to `a\|b`, so a bare pipe matches
    // itself and needs no escape.
    "src/a|b.ts",
    // Measured literal: a lone `]` with no open class compiles to `\]`.
    "src/x]y.ts",
  ];

  it.each(ACCEPTED)("accepts %s", (pattern) => {
    expect(isScopePattern(pattern)).toBe(true);
  });

  const REFUSED: readonly [string, string][] = [
    ["src/", "a trailing slash matches nothing under the locked matcher"],
    ["src//x", "an empty segment is not canonical"],
    ["!src/**", "nonegate: true makes a leading ! literal, which is never what was meant"],
    [`src/${NUL}x/**`, "a NUL cannot name a path and must not reach the matcher or a digest"],
    ["src\\x", "backslashes are not the canonical separator"],
    ["/src/**", "absolute"],
    ["C:/src/**", "absolute with a Windows drive letter: the segment scan alone misses this"],
    ["src/../etc/**", "a '..' segment would need semantic resolution"],
    ["./src/**", "a '.' segment is not canonical"],
    ["", "empty"],
    // M 0.9.0 step 6, grouping. Each of these changes a pattern's MEANING.
    ["app/(marketing)/**", "a bare '(' compiles to a regex group, so this matches nothing"],
    ["app/x)/**", "refused symmetrically with '(' so the grammar is one rule"],
    ["src/{a,b}/x", "brace expansion turns one declared pattern into many compiled ones"],
    ["src/a}b", "refused symmetrically with '{'"],
    ["src/@(a|b)/x", "an extglob introducer, killed by the same '(' rule"],
    ["src/?(a)/x", "an extglob introducer"],
    ["src/*(a)/x", "an extglob introducer"],
    ["src/+(a)/x", "an extglob introducer"],
    ["src/!(a)/x", "an extglob introducer, and the leading ! rule does not reach it"],
    ["src/[abc", "an unterminated class compiles to a literal '[', which is never what was meant"],
  ];

  it.each(REFUSED)("refuses %s because %s", (pattern) => {
    expect(isScopePattern(pattern)).toBe(false);
  });

  it("refuses a trailing slash even on a single segment", () => {
    // The case a user writes most often. Worth its own assertion because the
    // alternative design, normalizing it to `src/**`, would silently rewrite
    // the user's own declaration.
    expect(isScopePattern("src/")).toBe(false);
    expect(isScopePattern("src/**")).toBe(true);
  });

  it("names the escaped spelling when it refuses a grouping character", () => {
    // The refusal has to teach, because the alternative spelling is not
    // guessable. Each message carries the exact replacement.
    for (const [bad, escaped] of [
      ["app/(x)/**", "[(]"],
      ["app/x)/**", "[)]"],
      ["src/{a}/x", "[{]"],
      ["src/a}b", "[}]"],
    ] as const) {
      const reason = scopePatternRejectionReason(bad);
      expect(reason, bad).toContain(escaped);
    }
  });

  it("reports an unterminated class with the index that opened it", () => {
    expect(scopePatternRejectionReason("src/[abc")).toContain("index 4");
  });

  it("treats grouping characters INSIDE a class as content, not as grouping", () => {
    // The scan's whole point. It enters a class on `[` and leaves on the first
    // `]`, which makes its class a SUBSET of picomatch's (picomatch reads
    // `[]]` as a class containing `]`). So it can only ever over-refuse, never
    // under-refuse, and the direction that would matter is closed.
    expect(isScopePattern("src/[(]x")).toBe(true);
    expect(isScopePattern("src/[)]x")).toBe(true);
    expect(isScopePattern("src/[{]x")).toBe(true);
    expect(isScopePattern("src/[(]x(")).toBe(false);
  });
});

describe("Next.js route groups are expressible (M 0.9.0 step 6)", () => {
  // The case that reversed an earlier design. A literal parenthesis cannot be
  // written bare: measured against picomatch 4.0.4 under SCOPE_MATCH_OPTIONS,
  // `app/(marketing)/**` matches NOTHING, and `app/(marketing)/page.tsx`
  // matches BOTH itself and `app/marketing/page.tsx`, the second of which is
  // authorization widening in a scope contract. The MATCHING half of this is
  // proven in `@viberevert/core`'s scope-pattern-matcher test, which is the
  // package that owns picomatch; here the grammar half is pinned.

  it("refuses the bare form and accepts the escaped form", () => {
    expect(isScopePattern("app/(marketing)/page.tsx")).toBe(false);
    expect(isScopePattern("app/(marketing)/**")).toBe(false);
    expect(isScopePattern("app/[(]marketing[)]/page.tsx")).toBe(true);
    expect(isScopePattern("app/[(]marketing[)]/**")).toBe(true);
  });

  it("accepts a wildcard route group", () => {
    expect(isScopePattern("app/[(]*[)]/**")).toBe(true);
  });

  it("accepts the unparenthesized parent, which needs no escape", () => {
    expect(isScopePattern("app/**")).toBe(true);
  });
});

describe("SCOPE_MATCH_OPTIONS", () => {
  it("is the locked four, exactly", () => {
    // The value the AST invariant in packages/cli treats as canonical, and the
    // value every refusal in `isScopePattern` is justified against: this is
    // why a leading `!` is refused (nonegate) and why a backslash is
    // (posixSlashes).
    expect(SCOPE_MATCH_OPTIONS).toEqual({
      dot: true,
      nocase: false,
      posixSlashes: true,
      nonegate: true,
    });
    expect(Object.keys(SCOPE_MATCH_OPTIONS).sort()).toEqual([
      "dot",
      "nocase",
      "nonegate",
      "posixSlashes",
    ]);
  });
});

describe("the empty-array policy differs by position, on purpose", () => {
  it("allows an empty list where emptiness is meaningful", () => {
    expect(sortedUniqueScopePatternArray.safeParse([]).success).toBe(true);
  });

  it("refuses an empty list where it would be an inert key", () => {
    // `{ paths: [] }` on a predicate would satisfy an at-least-one-key
    // refinement while matching nothing, so it would read as a deliberate rule
    // and behave as no rule at all.
    expect(nonEmptySortedUniqueScopePatternArray.safeParse([]).success).toBe(false);
    expect(nonEmptySortedUniqueScopePatternArray.safeParse(["src/**"]).success).toBe(true);
  });

  it("refuses an unsorted or duplicated list in both variants", () => {
    expect(sortedUniqueScopePatternArray.safeParse(["b", "a"]).success).toBe(false);
    expect(sortedUniqueScopePatternArray.safeParse(["a", "a"]).success).toBe(false);
  });
});

describe("persistedFreeText", () => {
  it("accepts ordinary text and refuses blank or NUL", () => {
    expect(persistedFreeText.safeParse("needs a workflow change").success).toBe(true);
    expect(persistedFreeText.safeParse("   ").success).toBe(false);
    expect(persistedFreeText.safeParse(`a${NUL}b`).success).toBe(false);
  });
});

describe("ScopeLimits", () => {
  it("accepts any single declared limit", () => {
    expect(ScopeLimitsSchema.safeParse({ max_files: 1 }).success).toBe(true);
    expect(ScopeLimitsSchema.safeParse({ max_deletions: 0 }).success).toBe(true);
    expect(ScopeLimitsSchema.safeParse({ deletion_denied: ["db/**"] }).success).toBe(true);
  });

  it("refuses an object that declares no limit", () => {
    expect(ScopeLimitsSchema.safeParse({}).success).toBe(false);
  });

  it("treats 0 differently for deletions than for files, and that is the point", () => {
    // `max_deletions: 0` means "delete nothing", which is a real constraint.
    // `max_files: 0` would mean "change nothing", which is not a budget.
    expect(ScopeLimitsSchema.safeParse({ max_deletions: 0 }).success).toBe(true);
    expect(ScopeLimitsSchema.safeParse({ max_files: 0 }).success).toBe(false);
  });

  it("refuses an empty deletion_denied list", () => {
    expect(ScopeLimitsSchema.safeParse({ deletion_denied: [] }).success).toBe(false);
  });
});

describe("DependencyConstraints", () => {
  it("accepts a bare constraint either way", () => {
    expect(DependencyConstraintsSchema.safeParse({ additions: "allowed" }).success).toBe(true);
    expect(DependencyConstraintsSchema.safeParse({ additions: "denied" }).success).toBe(true);
  });

  it("allows an allowlist only with 'denied'", () => {
    expect(
      DependencyConstraintsSchema.safeParse({
        additions: "denied",
        addition_allowlist: ["left-pad"],
      }).success,
    ).toBe(true);
    // An allowlist beside "allowed" expresses nothing, so it is a producer bug
    // rather than a harmless extra.
    expect(
      DependencyConstraintsSchema.safeParse({
        additions: "allowed",
        addition_allowlist: ["left-pad"],
      }).success,
    ).toBe(false);
  });

  it("carries no decision vocabulary", () => {
    // Locked decision 5: a contract states constraints, policy decides. A
    // `requires_approval` here would have already decided.
    expect(DependencyConstraintsSchema.safeParse({ additions: "requires_approval" }).success).toBe(
      false,
    );
  });
});

describe("SessionScopeContract", () => {
  it("accepts a contract that declares only protected paths", () => {
    const parsed = SessionScopeContractSchema.safeParse({
      paths: { allowed: [], denied: [], protected: [".env*"] },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts an empty allowed list, which declares no positive envelope", () => {
    // This is what gives `unclassified` a producer. Without it the fourth
    // classification would be a vocabulary entry nothing can reach.
    expect(
      SessionScopeContractSchema.safeParse({
        paths: { allowed: [], denied: ["db/**"], protected: [] },
      }).success,
    ).toBe(true);
  });

  it("refuses a contract that declares nothing at all", () => {
    // The zero-scope question, resolved by typing rather than prose: "no scope"
    // is the ABSENCE of a contract, never a contract saying nothing. One state,
    // one spelling.
    expect(
      SessionScopeContractSchema.safeParse({
        paths: { allowed: [], denied: [], protected: [] },
      }).success,
    ).toBe(false);
  });

  it("refuses an unknown key", () => {
    expect(
      SessionScopeContractSchema.safeParse({
        paths: { allowed: ["src/**"], denied: [], protected: [] },
        budget: 5,
      }).success,
    ).toBe(false);
  });

  it("requires all three path lists", () => {
    expect(ScopePathRulesSchema.safeParse({ allowed: ["src/**"] }).success).toBe(false);
  });
});

describe("ScopeClassification", () => {
  it("has exactly the four classes the contract can produce", () => {
    expect(ScopeClassificationSchema.options).toEqual([
      "within_scope",
      "outside_scope",
      "protected",
      "unclassified",
    ]);
  });
});

describe("a proposal cannot become authority by itself", () => {
  const CONTRACT = {
    paths: { allowed: ["src/**"], denied: [], protected: [] },
  };
  const PROPOSAL = {
    source: { kind: "agent", id: "claude" },
    proposed_at: AT,
    contract: CONTRACT,
  };

  it("parses as a proposal", () => {
    expect(ScopeProposalSchema.safeParse(PROPOSAL).success).toBe(true);
  });

  it("is NOT accepted where an authoritative scope is required", () => {
    // The structural enforcement of locked decision 1. A proposal has no
    // acceptance, and `AuthoritativeScope` requires one, so there is no value
    // that is both.
    expect(AuthoritativeScopeSchema.safeParse(PROPOSAL).success).toBe(false);
  });

  it("cannot smuggle an acceptance into the proposal itself", () => {
    // If a proposal could carry its own acceptance, an agent would be writing
    // the field that confers authority.
    expect(
      ScopeProposalSchema.safeParse({
        ...PROPOSAL,
        acceptance: { kind: "user_declared", authorized_at: AT },
      }).success,
    ).toBe(false);
  });

  it("becomes authoritative only with an acceptance beside it", () => {
    expect(
      AuthoritativeScopeSchema.safeParse({
        contract: CONTRACT,
        acceptance: { kind: "user_declared", authorized_at: AT },
      }).success,
    ).toBe(true);
  });

  it("refuses a free-text source id that is blank or carries NUL", () => {
    expect(
      ScopeProposalSchema.safeParse({ ...PROPOSAL, source: { kind: "agent", id: " " } }).success,
    ).toBe(false);
    expect(
      ScopeProposalSchema.safeParse({ ...PROPOSAL, source: { kind: "agent", id: `a${NUL}b` } })
        .success,
    ).toBe(false);
  });
});

describe("ScopeAcceptance", () => {
  it("accepts the three establishment routes and nothing else", () => {
    const kinds = ["user_declared", "user_accepted_proposal", "policy_accepted_proposal"];
    expect(ScopeAcceptanceSchema.options.map((o) => o.shape.kind.value).sort()).toEqual(
      [...kinds].sort(),
    );
  });

  it("requires a proposal digest on both proposal routes", () => {
    expect(
      ScopeAcceptanceSchema.safeParse({ kind: "user_accepted_proposal", authorized_at: AT })
        .success,
    ).toBe(false);
  });

  it("requires an accepting rule on the policy route", () => {
    expect(
      ScopeAcceptanceSchema.safeParse({
        kind: "policy_accepted_proposal",
        authorized_at: AT,
        proposal_digest: "a".repeat(64),
      }).success,
    ).toBe(false);
  });

  it("records authorized_at on every route", () => {
    // The acceptance is the conversion EVENT, so it carries when it happened.
    // Revision 1 of this design omitted it, which left the event undated.
    expect(ScopeAcceptanceSchema.safeParse({ kind: "user_declared" }).success).toBe(false);
  });
});

describe("derived key lists", () => {
  it("SCOPE_CONSTRAINT_FIELDS enumerates every constraint the contract expresses", () => {
    expect(SCOPE_CONSTRAINT_FIELDS).toEqual([
      "dependencies.addition_allowlist",
      "dependencies.additions",
      "limits.deletion_denied",
      "limits.max_change_groups",
      "limits.max_deletions",
      "limits.max_files",
      "paths.allowed",
      "paths.denied",
      "paths.protected",
    ]);
  });

  it("exposes the top-level keys the digest coverage test compares against", () => {
    expect(SESSION_SCOPE_CONTRACT_KEYS).toEqual(["dependencies", "limits", "paths"]);
    expect(SCOPE_PROPOSAL_KEYS).toEqual(["contract", "proposed_at", "source"]);
  });
});
