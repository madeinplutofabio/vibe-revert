// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// M 0.9.0 step 12: the terminal sanitizer.
//
// Two properties matter, and they pull against each other. The output must be
// safe to print, and it must stay INJECTIVE: a renderer that maps two
// different paths to one output is worse than one that prints something ugly,
// because the reader cannot tell which path they are about to act on.

import { describe, expect, it } from "vitest";

import { sanitizeTerminalText } from "../src/terminal-sanitize.js";

describe("identity on clean input", () => {
  it("passes ordinary text, paths and punctuation through unchanged", () => {
    // This is what lets the sanitizer be applied to EVERY interpolation in the
    // renderer while every existing golden stays byte-identical. Canonical
    // repository paths are forward-slash only, so they contain no backslash.
    for (const clean of [
      "",
      "src/auth/login.ts",
      "packages/cli-commands/src/commands/check.ts",
      "Found a hardcoded credential (line 42)",
      "[CRITICAL] secrets: a token is committed",
      "a-b_c.d/e~f!g@h#i$j%k^l&m*n(o)p",
      "ADD café done", // a printable non-ASCII character in the Latin-1 range
      "日本語のパス/ファイル.ts",
      "emoji \u{1f600} survives as one code point",
    ]) {
      expect(sanitizeTerminalText(clean)).toBe(clean);
    }
  });
});

describe("control characters become VISIBLE escapes", () => {
  it("escapes ESC, so the ANSI-free claim is true of passed-through text", () => {
    // The pre-existing gap this closes. `terminal.ts` documented ANSI-free
    // output, and that described only what the renderer emitted: an ESC byte
    // in a path reached the terminal unchanged, and a terminal interprets it.
    expect(sanitizeTerminalText("src/\u001b[31mred\u001b[0m.ts")).toBe(
      "src/\\u001b[31mred\\u001b[0m.ts",
    );
  });

  it("uses the familiar short forms for newline, carriage return and tab", () => {
    expect(sanitizeTerminalText("a\nb")).toBe("a\\nb");
    expect(sanitizeTerminalText("a\rb")).toBe("a\\rb");
    expect(sanitizeTerminalText("a\tb")).toBe("a\\tb");
  });

  it("escapes NUL, DEL and the C1 range", () => {
    expect(sanitizeTerminalText("a\u0000b")).toBe("a\\u0000b");
    expect(sanitizeTerminalText("a\u007fb")).toBe("a\\u007fb");
    expect(sanitizeTerminalText("a\u009bb")).toBe("a\\u009bb");
  });

  it("DELETES nothing", () => {
    // Deleting would make `src/a<LF>b.ts` and `src/ab.ts` render identically,
    // and a reader acting on the second could act on the first.
    const a = sanitizeTerminalText("src/a\nb.ts");
    const b = sanitizeTerminalText("src/ab.ts");
    expect(a).not.toBe(b);
  });
});

describe("bidi and invisible characters are escaped too", () => {
  it("escapes RIGHT-TO-LEFT OVERRIDE, which reorders the displayed path", () => {
    // Not a control character, prints as nothing, and makes
    // `src/evil<RLO>gnp.js` display as `src/evilsj.png`. A reader deciding
    // whether to roll a file back must see the path the machine will act on.
    expect(sanitizeTerminalText("src/evil‮gnp.js")).toBe("src/evil\\u202egnp.js");
  });

  it("escapes the marks, embeddings, isolates and zero-width characters", () => {
    for (const [input, expected] of [
      ["a‎b", "a\\u200eb"], // LEFT-TO-RIGHT MARK
      ["a‏b", "a\\u200fb"], // RIGHT-TO-LEFT MARK
      ["a‪b", "a\\u202ab"], // LEFT-TO-RIGHT EMBEDDING
      ["a‭b", "a\\u202db"], // LEFT-TO-RIGHT OVERRIDE
      ["a⁦b", "a\\u2066b"], // LEFT-TO-RIGHT ISOLATE
      ["a⁩b", "a\\u2069b"], // POP DIRECTIONAL ISOLATE
      ["a؜b", "a\\u061cb"], // ARABIC LETTER MARK
      ["a​b", "a\\u200bb"], // ZERO WIDTH SPACE
      ["a⁠b", "a\\u2060b"], // WORD JOINER
      ["a﻿b", "a\\ufeffb"], // ZERO WIDTH NO-BREAK SPACE
    ] as const) {
      expect(sanitizeTerminalText(input)).toBe(expected);
    }
  });

  it("keeps an invisible-bearing path distinct from the same path without it", () => {
    expect(sanitizeTerminalText("src/a​b.ts")).not.toBe(sanitizeTerminalText("src/ab.ts"));
  });
});

describe("the mapping is INJECTIVE", () => {
  it("escapes a literal backslash, so no input maps onto another's output", () => {
    // The consequence the design review had to chase down: without this, the
    // four-character literal text `a\nb` and the three-character text
    // `a<LF>b` both render as `a\nb`, which is the same collision the
    // escape-rather-delete rule exists to prevent.
    expect(sanitizeTerminalText("a\\nb")).toBe("a\\\\nb");
    expect(sanitizeTerminalText("a\nb")).toBe("a\\nb");
    expect(sanitizeTerminalText("a\\nb")).not.toBe(sanitizeTerminalText("a\nb"));
  });

  it("keeps a literal long escape distinct from the character it names", () => {
    expect(sanitizeTerminalText("a\\u0000b")).not.toBe(sanitizeTerminalText("a\u0000b"));
  });

  it("is injective across a hostile corpus", () => {
    const corpus = [
      "a",
      "a\\",
      "a\\n",
      "a\n",
      "a\\\\n",
      "a\r\n",
      "a\u001b",
      "a\\u001b",
      "a‮",
      "a\\u202e",
      "a\u0000",
      "a​",
      "",
      "\\",
    ];
    const rendered = corpus.map(sanitizeTerminalText);
    expect(new Set(rendered).size).toBe(corpus.length);
  });
});

describe("surrogate pairs are never split", () => {
  it("leaves an astral character intact", () => {
    // Iterating UTF-16 units instead of code points would emit two lone
    // surrogates here, which no terminal renders as the original character.
    const astral = "path/\u{1f4a9}/file.ts";
    expect(sanitizeTerminalText(astral)).toBe(astral);
  });

  it("escapes a control character beside an astral one without disturbing it", () => {
    expect(sanitizeTerminalText("\u{1f4a9}\u001b")).toBe("\u{1f4a9}\\u001b");
  });
});
