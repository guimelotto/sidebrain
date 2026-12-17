import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

// Corrections (D47): when a dictation came out wrong, the owner fixes it in the tray's
// "Fix last dictation" window. We keep the before/after pair in data/corrections.jsonl
// (gitignored, text only) and pull out the word-level changes ("gira" → "Jira") so they
// can go into the dictionary now, and feed `brain learn` later.

const FILE = () => join(config.paths.data, "corrections.jsonl");

// Edge punctuation never counts as part of a word: "Jira," and "Jira" are the same word.
const EDGE = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
const bare = (w) => w.replace(EDGE, "");

const MAX_SPAN = 4; // longer rewrites are rephrasing, not a misheard word

/**
 * Word-level changes between what was dictated and what it should have been. Pure.
 * Returns [{ from, to }] for each changed run of words, with edge punctuation dropped.
 * Pure inserts/deletes (a word added or removed) and runs longer than 4 words are
 * left out: they are edits, not mishearings, and make bad dictionary entries.
 */
export function wordChanges(before = "", after = "") {
  const a = String(before).split(/\s+/).filter(Boolean);
  const b = String(after).split(/\s+/).filter(Boolean);
  const A = a.map(bare);
  const B = b.map(bare);
  // LCS table on bare words (case-sensitive: a casing fix is a real change).
  const n = A.length;
  const m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);

  const out = [];
  let i = 0;
  let j = 0;
  let fromRun = [];
  let toRun = [];
  const flush = () => {
    const from = fromRun.filter(Boolean).join(" ");
    const to = toRun.filter(Boolean).join(" ");
    if (from && to && from !== to && fromRun.length <= MAX_SPAN && toRun.length <= MAX_SPAN) out.push({ from, to });
    fromRun = [];
    toRun = [];
  };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) {
      flush();
      i++;
      j++;
    } else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) toRun.push(B[j++]);
    else fromRun.push(A[i++]);
  }
  flush();
  // Same pair twice in one text → once.
  const seen = new Set();
  return out.filter((c) => {
    const k = `${c.from}\u0000${c.to}`;
    return seen.has(k) ? false : seen.add(k);
  });
}

/** Append one correction to data/corrections.jsonl → the stored record. */
export function recordCorrection({ ts, lang = null, before, after, now = new Date().toISOString() }) {
  const rec = { at: now, ts: ts || null, lang, before, after, changes: wordChanges(before, after) };
  mkdirSync(config.paths.data, { recursive: true });
  appendFileSync(FILE(), JSON.stringify(rec) + "\n");
  return rec;
}

/** Every stored correction, oldest first. Broken lines are skipped. */
export function readCorrections() {
  let raw;
  try {
    raw = readFileSync(FILE(), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip a broken line */
    }
  }
  return out;
}
