// English tutor (D61), step 4: pronunciation, all on this Mac (rule 1).
//
// native/english/phonemes.py writes down the phones a wav2vec2 phoneme model hears in
// each turn, plus the American pronunciation espeak expects for each word. This file
// lines the two up (pure, tested) and counts the slips typical of Brazilian speakers:
// th, initial h, initial r said like an h, an extra vowel after a final consonant, -ed
// as an extra syllable, and long/short i. One heard slip means little (the phone model
// errs too), so a pattern is only reported as a *rate* over many chances, next to the
// rate the same detector gives a native voice reading the same words (see D61 for why
// and how good the signal is).
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config, ROOT } from "../config.js";
import { expandHome } from "../llm/subscription.js";
import { killProc } from "../proc.js";

const VOWEL_START = /^[aeiouyæɐɑɒɔəɚɛɜɪʊʌᵻɨøœɵʉɯɤ]/u;
export const isVowel = (p) => VOWEL_START.test(String(p || ""));

// Spellings of the same sound in espeak's labels and the model's vocabulary.
const SAME = { ɹ: "r", ɾ: "r", ɻ: "r", r: "r", ɡ: "g", g: "g", tS: "tʃ", dZ: "dʒ", ɚ: "ɜr", ɜː: "ɜr", "ər": "ɜr", ɝ: "ɜr" };

/** Phone → comparison key: unify spellings, drop length marks, tones and diacritics. Pure. */
export function phoneKey(p) {
  let s = String(p || "");
  if (SAME[s]) return SAME[s];
  s = s.replace(/[ː:.0-9ɜ^̀-ͯʰʲ]/gu, (c) => (c === "ɜ" ? c : ""));
  return SAME[s] || s;
}

const CONSONANT_GROUPS = [
  ["p", "b", "t", "d", "k", "g", "ʔ", "t̪", "d̪"],
  ["f", "v", "θ", "ð", "s", "z", "ʃ", "ʒ", "h", "x", "χ", "ʁ", "ħ", "ç"],
  ["tʃ", "dʒ", "ts", "dz"],
  ["m", "n", "ŋ", "ɲ"],
  ["l", "r", "ɫ", "w", "j"],
];
const groupOf = (k) => CONSONANT_GROUPS.findIndex((g) => g.includes(k));

/** Substitution cost between an expected and a heard phone. Pure. */
export function subCost(a, b) {
  const ka = phoneKey(a);
  const kb = phoneKey(b);
  if (ka === kb) return 0;
  const va = isVowel(a);
  const vb = isVowel(b);
  if (va && vb) return 0.5;
  if (va !== vb) return 1.6; // a vowel for a consonant: cheaper to call it insert + delete
  const ga = groupOf(ka);
  return ga >= 0 && ga === groupOf(kb) ? 0.5 : 0.9;
}

/**
 * Needleman–Wunsch alignment of expected phones (with their word index) against heard
 * phones → [{ e, h, w, ei, hi }] where e/h are phones (null = gap), w the word index of
 * the expected phone (for insertions: the word of the phone just before). Pure.
 */
export function alignPhones(expected, heard) {
  const n = expected.length;
  const m = heard.length;
  const INDEL = 1;
  const D = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const B = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 1 diag, 2 up (del), 3 left (ins)
  for (let i = 1; i <= n; i++) (D[i][0] = i * INDEL), (B[i][0] = 2);
  for (let j = 1; j <= m; j++) (D[0][j] = j * INDEL), (B[0][j] = 3);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const d = D[i - 1][j - 1] + subCost(expected[i - 1].p, heard[j - 1].p);
      const u = D[i - 1][j] + INDEL;
      const l = D[i][j - 1] + INDEL;
      if (d <= u && d <= l) (D[i][j] = d), (B[i][j] = 1);
      else if (u <= l) (D[i][j] = u), (B[i][j] = 2);
      else (D[i][j] = l), (B[i][j] = 3);
    }
  }
  const out = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const b = B[i][j];
    if (b === 1) {
      out.push({ e: expected[i - 1].p, h: heard[j - 1].p, w: expected[i - 1].w, ei: i - 1, hi: j - 1 });
      i--, j--;
    } else if (b === 2) {
      out.push({ e: expected[i - 1].p, h: null, w: expected[i - 1].w, ei: i - 1, hi: null });
      i--;
    } else {
      out.push({ e: null, h: heard[j - 1].p, w: i > 0 ? expected[i - 1].w : -1, ei: i - 1, hi: j - 1 });
      j--;
    }
  }
  return out.reverse();
}

// The patterns, with the sound each one is about. `pt`/`en` are report labels.
export const PATTERNS = {
  th_voiceless: { pt: "th surdo (think → tink/fink)", en: "voiceless th (think → tink)", sound: "θ" },
  // Unreliable (D61): the phone model hears ð as d even in a clean native voice, and
  // natives say "d" for "the" in fast speech. Counted and shown, never flagged.
  th_voiced: { pt: "th sonoro (this → dis)", en: "voiced th (this → dis)", sound: "ð", reliable: false },
  h_drop: { pt: "h inicial mudo (house → ouse)", en: "dropped initial h", sound: "h" },
  r_initial: { pt: "r inicial como h (really → hilly)", en: "initial r said like h", sound: "ɹ" },
  final_vowel: { pt: "vogal extra no fim (big → bigui)", en: "extra vowel after a final consonant", sound: "+i" },
  ed_ending: { pt: "-ed como sílaba extra (worked → work-ed)", en: "-ed as an extra syllable", sound: "-ed" },
  vowel_length: { pt: "i longo × curto (ship × sheep)", en: "long vs short i (ship/sheep)", sound: "iː/ɪ" },
};

// Unstressed function words natives also reduce: they'd only add noise.
const FUNCTION_WORDS = new Set(
  "a an the is it its it's in if into with will we be been being he she me his him this did didn't i'm i'll it'll is isn't".split(" "),
);
const H_FUNCTION = new Set(["he", "him", "his", "her", "have", "has", "had", "here", "how"]);
const STOP_FRIC = new Set(["p", "b", "t", "d", "k", "g", "f", "v", "s", "z", "ʃ", "ʒ", "tʃ", "dʒ", "θ", "ð"]);
const EPENTHETIC = new Set(["i", "ɪ", "ɨ", "ᵻ", "e", "ɪ^"]);
const FILLERS = new Set(["uh", "um", "hmm", "mm", "ah", "oh", "er", "eh"]);

/**
 * One turn → per-word findings. `words` = [{ word, p }] (whisper's words and their
 * probability), `expected` = espeak phones per word, `heard` = [[phone, ms]].
 * Only words whisper was sure of (p ≥ minP) whose phones mostly line up (≥ minMatch)
 * count: a misheard or garbled word would compare the audio against the wrong word.
 * → [{ word, pattern, hit, heard, expected, ms }]. Pure.
 */
export function analyzeTurn({ words, expected, heard }, { minP = 0.85, minMatch = 0.5 } = {}) {
  const exp = [];
  expected.forEach((ph, w) => ph.forEach((p) => exp.push({ p, w })));
  const hrd = heard.map(([p, ms]) => ({ p, ms }));
  const al = alignPhones(exp, hrd);
  const byWord = expected.map(() => []);
  al.forEach((a, k) => {
    if (a.w >= 0) byWord[a.w].push({ ...a, k });
  });
  const out = [];
  for (let w = 0; w < expected.length; w++) {
    const word = String((words[w] && words[w].word) || "").toLowerCase();
    const ph = expected[w];
    const cells = byWord[w];
    if (!ph.length || !word || FILLERS.has(word) || !((words[w] && words[w].p) >= minP)) continue;
    const subs = cells.filter((c) => c.e);
    const matched = subs.filter((c) => c.h && subCost(c.e, c.h) <= 0.5).length;
    if (matched / ph.length < minMatch) continue;
    const firstHeard = cells.find((c) => c.hi != null);
    const ms = firstHeard ? hrd[firstHeard.hi].ms : null;
    const heardStr = cells.filter((c) => c.h).map((c) => c.h).join(" ");
    const record = (pattern, hit) => out.push({ word, pattern, hit, heard: heardStr, expected: ph.join(" "), ms });

    // th: each θ / ð in the word.
    for (const c of subs) {
      if (c.e === "θ") record("th_voiceless", Boolean(c.h) && ["t", "t̪", "f", "s"].includes(phoneKey(c.h)));
      if (c.e === "ð") record("th_voiced", Boolean(c.h) && ["d", "d̪", "z", "v"].includes(phoneKey(c.h)));
    }
    // Initial h, outside the function words natives reduce too.
    if (ph[0] === "h" && !H_FUNCTION.has(word)) {
      const c = subs[0];
      record("h_drop", !c.h || isVowel(c.h));
    }
    // Initial r said as h / x (Brazilian "rato").
    if (phoneKey(ph[0]) === "r") {
      const c = subs[0];
      record("r_initial", Boolean(c.h) && ["h", "x", "χ", "ʁ", "ħ"].includes(phoneKey(c.h)));
    }
    // Extra vowel after a final stop/fricative, when the next word starts with a
    // consonant (or nothing): before a vowel the link is normal.
    const last = ph[ph.length - 1];
    const next = expected[w + 1];
    if (STOP_FRIC.has(phoneKey(last)) && (!next || !next.length || !isVowel(next[0]))) {
      const lastIdx = cells.findIndex((c) => c.e && c.ei === exp.findLastIndex((x) => x.w === w));
      const after = lastIdx >= 0 ? cells.slice(lastIdx + 1).filter((c) => !c.e && c.h) : [];
      const extra = after.some((c) => EPENTHETIC.has(c.h));
      // -ed words have their own pattern; don't count them twice.
      if (!(word.endsWith("ed") && ["t", "d"].includes(phoneKey(last)))) record("final_vowel", extra);
    }
    // -ed said as a syllable: "worked" w-ɜː-k-t heard as w-ɜː-k-ɪ-d.
    // "used" is mostly "used to" (/juːst/), which the dictionary form doesn't match.
    if (word.endsWith("ed") && word.length > 3 && word !== "used" && ["t", "d"].includes(phoneKey(last)) && !isVowel(ph[ph.length - 2] || "")) {
      const finalCell = cells.findLast((c) => c.e);
      const beforeFinal = finalCell ? cells.slice(0, cells.indexOf(finalCell)).reverse() : [];
      const ins = [];
      for (const c of beforeFinal) {
        if (c.e) break;
        if (c.h) ins.push(c.h);
      }
      record("ed_ending", ins.some((h) => isVowel(h)));
    }
    // Long vs short i in one-vowel words (ship/sheep, live/leave, it/eat).
    const vowels = ph.filter(isVowel);
    if (vowels.length === 1 && (vowels[0] === "iː" || vowels[0] === "ɪ") && !FUNCTION_WORDS.has(word)) {
      const c = subs.find((x) => x.e === vowels[0]);
      if (c && c.h) {
        const longHeard = /^(i|iː|i:|iːː)$/.test(c.h);
        const shortHeard = /^(ɪ|ɪ\^|e)$/.test(c.h);
        record("vowel_length", vowels[0] === "iː" ? shortHeard : longHeard);
      }
    }
  }
  return out;
}

/**
 * Many turns' findings → { [pattern]: { chances, hits, rate, words: [{ word, hits, chances }],
 * examples: [{ turn, word, heard, expected, ms }] } }. Pure.
 */
export function summarizeFindings(findingsByTurn, { maxExamples = 6 } = {}) {
  const out = {};
  for (const key of Object.keys(PATTERNS)) out[key] = { chances: 0, hits: 0, rate: 0, words: [], examples: [] };
  const words = {};
  for (const { turn, findings, offsetMs = 0 } of findingsByTurn) {
    for (const f of findings) {
      const p = out[f.pattern];
      if (!p) continue;
      p.chances++;
      const wk = `${f.pattern}|${f.word}`;
      words[wk] = words[wk] || { pattern: f.pattern, word: f.word, hits: 0, chances: 0 };
      words[wk].chances++;
      if (f.hit) {
        p.hits++;
        words[wk].hits++;
        if (p.examples.length < maxExamples && !p.examples.some((e) => e.word === f.word)) {
          p.examples.push({ turn, word: f.word, heard: f.heard, expected: f.expected, ms: f.ms == null ? null : offsetMs + f.ms });
        }
      }
    }
  }
  for (const [key, p] of Object.entries(out)) {
    p.rate = p.chances ? Math.round((p.hits / p.chances) * 1000) / 1000 : 0;
    p.words = Object.values(words)
      .filter((w) => w.pattern === key && w.hits)
      .sort((a, b) => b.hits - a.hits || b.chances - a.chances)
      .slice(0, 8)
      .map(({ word, hits, chances }) => ({ word, hits, chances }));
  }
  return out;
}

/**
 * Does a pattern stand out? Enough chances, and his rate clearly above the colleagues'
 * baseline (call audio, which over-states native noise — so this errs on the side of
 * saying nothing). Unreliable patterns are never flagged. Pure.
 */
export function isFlagged(
  pattern,
  { hits = 0, chances = 0, rate = 0 },
  baseline,
  { minChances = 10, minGap = 0.2, minRatio = 1.5, baselineChances = Infinity, minBaselineChances = 20 } = {},
) {
  if (!PATTERNS[pattern] || PATTERNS[pattern].reliable === false) return false;
  if (chances < minChances || baseline == null || baselineChances < minBaselineChances) return false;
  if (rate - baseline < minGap) return false;
  return baseline === 0 ? hits >= 3 : rate / baseline >= minRatio;
}

/**
 * His per-pattern summary with the baseline rate and the flag added → the same object,
 * each pattern gaining { baseline, flagged }. `baseline` = { pattern: { rate, chances } }. Pure.
 */
export function compareToBaseline(mine, baseline = {}, opts = {}) {
  const out = {};
  for (const pattern of Object.keys(PATTERNS)) {
    const m = mine[pattern] || { chances: 0, hits: 0, rate: 0, words: [], examples: [] };
    const b = baseline && baseline[pattern];
    const base = b && b.chances ? b.rate : null;
    const baselineChances = (b && b.chances) || 0;
    out[pattern] = { ...m, baseline: base, baselineChances, flagged: isFlagged(pattern, m, base, { ...opts, baselineChances }) };
  }
  return out;
}

/** Words to send to the phone model: whisper's words, punctuation stripped. Pure. */
export function wordsForTurn(u) {
  return (u.wordProbs || []).map((w) => ({ word: String(w.word).replace(/[^\p{L}'-]/gu, ""), p: w.p })).filter((w) => w.word);
}

/**
 * Run native/english/phonemes.py (uv) → its parsed answer. `jobs` = [{ key, wav, items }]
 * (several meetings per run, so the model loads once).
 */
export function runPhonemes({ jobs, model, script, timeoutMs = 1800000, log = () => {} }) {
  const ec = config.english || {};
  const pc = ec.pronunciation || {};
  const uv = expandHome((config.tts && config.tts.uv) || "uv");
  // The script is code, not data: default to the copy next to this file.
  script = script || (pc.script ? resolve(ROOT, pc.script) : resolve(dirname(fileURLToPath(import.meta.url)), "../../native/english/phonemes.py"));
  return new Promise((ok, fail) => {
    const child = spawn(uv, ["run", "--quiet", "--script", script], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => killProc(child, "SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => {
      err = (err + d).slice(-4000);
      for (const line of String(d).split("\n")) if (/^(model loaded|\s+\d+\/\d+ recordings)/.test(line)) log(`  ${line.trim()}\n`);
    });
    child.on("error", (e) => (clearTimeout(timer), fail(new Error(`uv not runnable (${uv}): ${e.message}`))));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return fail(new Error(`phonemes.py exited ${code}: ${err.trim().split("\n").slice(-3).join(" | ")}`));
      try {
        ok(JSON.parse(out));
      } catch {
        fail(new Error(`phonemes.py: unreadable output: ${out.slice(0, 200)}`));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ jobs, model: model || pc.model }));
  });
}
