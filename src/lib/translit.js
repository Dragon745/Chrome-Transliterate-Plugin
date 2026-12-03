// Transliteration core — tiers 1 & 2. Pure module (no chrome.*), Node-testable.
//
// Mirrors transliterate_mechanism.md:
//   tier 1 — dictionary lookup ({native: roman}); exact, free, deterministic.
//   tier 2 — pure-ASCII tokens (English / code-switching) pass through unchanged.
//   unknown Urdu words are left native and flagged `missing` (Phase 3/4 fills them).
// Tokenization is lossless: joining every piece's text reproduces the input exactly.

// Arabic-script blocks covering Urdu (base, supplement, extended-A, presentation forms A/B).
const URDU_RE = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;
const ALL_ASCII_RE = /^[\x00-\x7F]+$/;

// Word run vs. separator run (letters/marks/numbers vs. everything else).
const TOKEN_RE = /[\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+/gu;
const WORDISH_RE = /^[\p{L}\p{M}\p{N}]+$/u;

export function isUrduWord(w) {
  return URDU_RE.test(w || "");
}

/**
 * Transliterate a single token against the dictionary.
 * @returns {{roman: string, missing: boolean, kind: "empty"|"ascii"|"hit"|"miss"}}
 */
export function transliterateWord(word, dict) {
  const w = (word || "").trim();
  if (!w) return { roman: word, missing: false, kind: "empty" };
  if (ALL_ASCII_RE.test(w)) return { roman: word, missing: false, kind: "ascii" };
  if (dict && Object.prototype.hasOwnProperty.call(dict, w)) {
    return { roman: dict[w], missing: false, kind: "hit" };
  }
  return { roman: word, missing: true, kind: "miss" };
}

/** Split text into lossless word/separator runs. */
export function tokenize(text) {
  const out = [];
  for (const m of (text || "").match(TOKEN_RE) || []) {
    out.push({ text: m, isWord: WORDISH_RE.test(m) });
  }
  return out;
}

/**
 * Transliterate a block of text.
 * @returns {{pieces: Array<{text:string, roman?:string, kind:string}>, missing: string[]}}
 *   kind ∈ sep | empty | ascii | hit | miss. `missing` = unique unknown Urdu words.
 */
export function transliterateText(text, dict) {
  const pieces = [];
  const missing = new Set();
  for (const tok of tokenize(text)) {
    if (!tok.isWord) {
      pieces.push({ text: tok.text, kind: "sep" });
      continue;
    }
    const r = transliterateWord(tok.text, dict);
    if (r.missing) missing.add(tok.text);
    pieces.push({ text: tok.text, roman: r.roman, kind: r.kind });
  }
  return { pieces, missing: [...missing] };
}
