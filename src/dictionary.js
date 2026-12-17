import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./config.js";

// Personal dictionary: fixes words whisper gets wrong, after transcription.
// dictionary.json (repo root, or BRAIN_HOME; gitignored, seeded from
// dictionary.example.json — D41) holds two lists the owner edits by hand:
//   words   — canonical spellings. A case-insensitive whole-word match is rewritten to
//             this exact casing ("digitalocean" → "DigitalOcean"). All-lowercase
//             entries ("deploy") are never forced — that would un-capitalize a sentence
//             start — they only go to the refine pass as a hint.
//   replace — "what whisper writes" → "what it should be" ("digital ocean" →
//             "DigitalOcean"). Wins over `words` when both list the same phrase.
// Matching is whole-word with Unicode letters as word characters, so "crm" never
// touches "Crmcrm" and accents (á, ç, ã) count as part of a word. Longest phrase
// first. Deliberately NOT fed to whisper's --prompt: that caused hallucination loops
// (commit 72c9180).

export const DICTIONARY_FILE = "dictionary.json";
export const DICTIONARY_EXAMPLE = "dictionary.example.json";

/**
 * Make sure the personal dictionary exists (copy the example on first use) → its path.
 * Never overwrites an existing file.
 */
export function ensureDictionary(root = ROOT) {
  const path = join(root, DICTIONARY_FILE);
  const example = join(root, DICTIONARY_EXAMPLE);
  if (!existsSync(path) && existsSync(example)) copyFileSync(example, path);
  return path;
}

const EMPTY = Object.freeze({ words: [], replace: {} });

/**
 * Read and normalize dictionary.json. Missing or malformed file → empty
 * dictionary (dictation must never fail over a typo in this file).
 */
export function loadDictionary(path = join(ROOT, DICTIONARY_FILE)) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { words: [], replace: {} };
  }
  return normalizeDictionary(raw);
}

/** Keep only well-formed entries: non-empty strings; keys starting "_" are comments. */
export function normalizeDictionary(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { words: [], replace: {} };
  const words = Array.isArray(raw.words)
    ? [...new Set(raw.words.filter((w) => typeof w === "string").map((w) => w.trim()).filter(Boolean))]
    : [];
  const replace = {};
  if (raw.replace && typeof raw.replace === "object" && !Array.isArray(raw.replace)) {
    for (const [from, to] of Object.entries(raw.replace)) {
      if (from.startsWith("_") || typeof to !== "string") continue;
      if (from.trim() && to.trim()) replace[from.trim()] = to.trim();
    }
  }
  return { words, replace };
}

// Lookup key for a phrase: lowercase, runs of whitespace collapsed.
const keyOf = (s) => s.toLowerCase().replace(/\s+/g, " ");

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A phrase as a regex fragment: escaped, any run of whitespace between its words.
const phraseRe = (s) => s.split(/\s+/).map(escapeRe).join("\\s+");

/**
 * Apply the dictionary to a transcript. Pure. Case-insensitive, whole-word,
 * longest phrase first, one pass (a replacement is never re-matched).
 */
export function applyDictionary(text, dict = EMPTY) {
  if (!text || !dict) return text;
  const table = new Map(); // keyOf(phrase) → output
  for (const w of dict.words || []) {
    if (w !== w.toLowerCase()) table.set(keyOf(w), w); // lowercase words: hint only
  }
  for (const [from, to] of Object.entries(dict.replace || {})) table.set(keyOf(from), to);
  if (table.size === 0) return text;

  const alternation = [...table.keys()]
    .sort((a, b) => b.length - a.length)
    .map(phraseRe)
    .join("|");
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternation})(?![\\p{L}\\p{N}_])`, "giu");
  return text.replace(re, (m) => table.get(keyOf(m)) ?? m);
}

/**
 * The spellings the refine pass should keep exactly: `words` plus every
 * `replace` target, de-duplicated, in file order. Pure.
 */
export function dictionaryTerms(dict = EMPTY) {
  return [...new Set([...(dict.words || []), ...Object.values(dict.replace || {})])];
}

/** One-line refine-prompt section listing the terms, or "" when there are none. */
export function dictionaryHint(dict = EMPTY) {
  const terms = dictionaryTerms(dict);
  if (terms.length === 0) return "";
  return `Keep these names and terms exactly as written here (spelling and casing), untranslated, in any language: ${terms.join(", ")}.`;
}

/**
 * Add learned fixes to dictionary.json, keeping the file's comments and order.
 * Each { from, to }: a case-only fix ("jira" → "Jira") goes to `words`; anything
 * else goes to `replace` keyed by the lowercased `from`. Existing entries win
 * (never overwritten). A missing file is created from the example first.
 * Returns the entries actually added: [{ kind: "word"|"replace", from, to }].
 */
export function addToDictionary(fixes = [], root = ROOT) {
  const path = ensureDictionary(root);
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) raw = { words: [], replace: {} };
  if (!Array.isArray(raw.words)) raw.words = [];
  if (!raw.replace || typeof raw.replace !== "object" || Array.isArray(raw.replace)) raw.replace = {};

  const haveWord = new Set(raw.words.filter((w) => typeof w === "string").map((w) => w.toLowerCase()));
  const haveFrom = new Set(Object.keys(raw.replace).map((k) => keyOf(k)));
  const added = [];
  for (const { from, to } of fixes) {
    const f = String(from || "").trim();
    const t = String(to || "").trim();
    if (!f || !t || f === t) continue;
    if (keyOf(f) === keyOf(t)) {
      if (haveWord.has(t.toLowerCase())) continue;
      raw.words.push(t);
      haveWord.add(t.toLowerCase());
      added.push({ kind: "word", from: f, to: t });
    } else {
      const k = keyOf(f);
      if (haveFrom.has(k)) continue;
      raw.replace[k] = t;
      haveFrom.add(k);
      added.push({ kind: "replace", from: k, to: t });
    }
  }
  if (added.length) writeFileSync(path, JSON.stringify(raw, null, 2) + "\n");
  return added;
}

/**
 * Add exact spellings to `words` (D51: approved `brain learn` terms), keeping the file's
 * comments. Case-insensitive duplicates are skipped. Returns the words added.
 */
export function addWords(words = [], root = ROOT) {
  const list = words.map((w) => String(w || "").trim()).filter(Boolean);
  if (!list.length) return [];
  const path = ensureDictionary(root);
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) raw = { words: [], replace: {} };
  if (!Array.isArray(raw.words)) raw.words = [];
  const have = new Set(raw.words.filter((w) => typeof w === "string").map((w) => w.toLowerCase()));
  const added = [];
  for (const w of list) {
    if (have.has(w.toLowerCase())) continue;
    raw.words.push(w);
    have.add(w.toLowerCase());
    added.push(w);
  }
  if (added.length) writeFileSync(path, JSON.stringify(raw, null, 2) + "\n");
  return added;
}
