// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Make untrusted text safe to print to a terminal, WITHOUT losing it.
//
// M 0.9.0 step 12.
//
// =============================================================================
// Why the renderer needed this at all
// =============================================================================
//
// `terminal.ts` documents its output as ANSI-FREE, and until now that was a
// statement about what the RENDERER emits, not about what it passes through.
// Every interpolated value came from a report: paths, risk tags, finding
// messages, recommendations, the task string. A path containing an ESC byte
// reached the terminal unchanged, and a terminal interprets that.
//
// So this is a pre-existing gap in the ANSI-free claim, found while adding the
// authority section, and it is closed for the WHOLE renderer rather than for
// the new section alone. Fixing only the new rows would have left the claim
// false in exactly the places it was already false.
//
// =============================================================================
// ESCAPE, never delete
// =============================================================================
//
// Deleting control characters would make two DIFFERENT paths render
// identically: `src/a<LF>b.ts` and `src/ab.ts` would both print as
// `src/ab.ts`, and a reader acting on the second could act on the first. A
// renderer that collapses distinct inputs to one output is a worse failure
// than one that prints something ugly, because the reader cannot tell.
//
// So every replacement is a VISIBLE ESCAPE and the mapping is INJECTIVE.
// Injectivity needs the backslash escaped FIRST and is otherwise lost: without
// it, the literal four-character text `a\nb` and the three-character text
// `a<LF>b` both render as `a\nb`, which is the same collision in a new place.
//
// =============================================================================
// Identity on clean input
// =============================================================================
//
// Nothing here touches a printable character, so ordinary ASCII and ordinary
// Unicode text pass through byte for byte. Canonical repository paths are
// forward-slash only (`posixSlashes: true` in `PICOMATCH_OPTIONS`), so a clean
// path contains no backslash and is unchanged too. That is what lets the
// sanitizer be applied to every existing interpolation while every existing
// golden stays byte-identical.

/**
 * C0 controls, DEL, and the C1 range, each as a four-hex-digit escape.
 *
 * `\n`, `\r` and `\t` get their familiar two-character spellings instead,
 * because those three are what a reader actually meets and `\u000a` would be
 * noise. They remain injective alongside the long form: a literal `\u000a` in
 * the input renders as `\\u000a`, so no input maps onto another's output.
 */
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/**
 * Characters that are invisible or that reorder what follows them.
 *
 * Bidi overrides and isolates are the reason this list is not simply "the
 * control characters": `U+202E` (RIGHT-TO-LEFT OVERRIDE) is not a control
 * character, prints as nothing, and makes `src/evil<RLO>gnp.js` display as
 * `src/evilsj.png`. A reader deciding whether to roll back a file must see the
 * path the machine will act on, so these are escaped on exactly the same
 * grounds as ESC.
 *
 * `U+FEFF` is included because a zero-width no-break space inside a path is
 * invisible and is not the same path as one without it.
 */
const INVISIBLE_CODE_POINTS: ReadonlySet<number> = new Set([
  0x061c, // ARABIC LETTER MARK
  0x200b, // ZERO WIDTH SPACE
  0x200c, // ZERO WIDTH NON-JOINER
  0x200d, // ZERO WIDTH JOINER
  0x200e, // LEFT-TO-RIGHT MARK
  0x200f, // RIGHT-TO-LEFT MARK
  0x202a, // LEFT-TO-RIGHT EMBEDDING
  0x202b, // RIGHT-TO-LEFT EMBEDDING
  0x202c, // POP DIRECTIONAL FORMATTING
  0x202d, // LEFT-TO-RIGHT OVERRIDE
  0x202e, // RIGHT-TO-LEFT OVERRIDE
  0x2060, // WORD JOINER
  0x2066, // LEFT-TO-RIGHT ISOLATE
  0x2067, // RIGHT-TO-LEFT ISOLATE
  0x2068, // FIRST STRONG ISOLATE
  0x2069, // POP DIRECTIONAL ISOLATE
  0xfeff, // ZERO WIDTH NO-BREAK SPACE
]);

function needsEscape(codePoint: number): boolean {
  if (codePoint <= 0x1f) return true; // C0 controls, ESC included
  if (codePoint === 0x7f) return true; // DEL
  if (codePoint >= 0x80 && codePoint <= 0x9f) return true; // C1 controls
  return INVISIBLE_CODE_POINTS.has(codePoint);
}

function unicodeEscape(codePoint: number): string {
  return `\\u${codePoint.toString(16).padStart(4, "0")}`;
}

/**
 * Render untrusted text safely, preserving distinctness.
 *
 * Apply this to EVERY value that came from a report before interpolating it
 * into terminal output. It is identity on clean input, so applying it where it
 * is not strictly needed costs nothing and omitting it where it is needed is
 * the defect.
 *
 * Iterates CODE POINTS rather than UTF-16 units, so a surrogate pair is never
 * split. No lone surrogate reaches an escape branch, because `needsEscape`
 * covers nothing above `U+FEFF`.
 */
export function sanitizeTerminalText(text: string): string {
  // Fast path. The scan is cheap and the common case allocates nothing, which
  // matters because this now runs on every interpolation in the renderer.
  let clean = true;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint === 0x5c || needsEscape(codePoint)) {
      clean = false;
      break;
    }
  }
  if (clean) return text;

  let out = "";
  for (const character of text) {
    // Backslash FIRST, so the mapping stays injective. See the module header.
    if (character === "\\") {
      out += "\\\\";
      continue;
    }
    const short = SHORT_ESCAPES[character];
    if (short !== undefined) {
      out += short;
      continue;
    }
    const codePoint = character.codePointAt(0) ?? 0;
    out += needsEscape(codePoint) ? unicodeEscape(codePoint) : character;
  }
  return out;
}
