import { cloudGenerate } from "./llm/cloud.js";
import { recordUsage } from "./usage.js";
import { dictionaryTerms, loadDictionary } from "./dictionary.js";
import { languageName } from "./dictate.js";

// "Names only" refine (D50). Between refine off (raw whisper) and full refine (tone
// rewrite) sits a narrow pass: Claude may swap a word for one of the owner's known terms
// when the context clearly means it ("abre o card no gira" → "Jira", but "a roda gira"
// stays), and nothing else. The answer is checked in code: only swaps INTO a known term
// survive; any other edit is thrown away, so this mode can never rewrite the owner's words.

const EDGE = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
const bare = (w) => w.replace(EDGE, "");
const fold = (s) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");

/** Edit distance (Levenshtein). Pure. */
export function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** Does `a` sound like `b`? Edit distance ≤ 40% of `b`, accents/case/spaces ignored. Pure. */
export function soundsAlike(a, b) {
  const x = fold(a).replace(/\s+/g, "");
  const y = fold(b).replace(/\s+/g, "");
  if (y.length < 3 || Math.abs(x.length - y.length) > Math.ceil(y.length * 0.4)) return false;
  return editDistance(x, y) <= Math.floor(y.length * 0.4);
}

/**
 * Is a Claude call worth it? True when a word (or two-word run) of `text` sounds-alike
 * one of the terms (edit distance ≤ 40% of the term, accents/case ignored) without
 * already being it, or whisper flagged a doubt. Terms shorter than 3 letters never
 * trigger (too many false hits). Pure. This is the latency gate: most dictations skip it.
 */
export function nameCandidates(text, terms = [], doubts = []) {
  if (doubts && doubts.length) return true;
  const words = String(text || "").split(/\s+/).map(bare).filter(Boolean);
  const grams = new Set();
  for (let i = 0; i < words.length; i++) {
    grams.add(words[i]);
    if (i + 1 < words.length) grams.add(`${words[i]} ${words[i + 1]}`);
  }
  for (const term of terms) {
    const t = fold(term);
    if (t.replace(/\s/g, "").length < 3) continue;
    for (const g of grams) {
      if (g === term || g.split(" ").includes(term)) continue; // already right, casing included
      if (soundsAlike(g, term)) return true;
    }
  }
  return false;
}

/** System prompt for the names-only pass. Pure. */
export function buildNamesSystem({ language = "en", terms = [], doubts = [] } = {}) {
  const lines = [
    `You fix speech-to-text mistakes in names and technical terms in ${languageName(language)} text. Nothing else.`,
    "",
    `Known names and terms (exact spelling and casing): ${terms.join(", ")}.`,
  ];
  if (doubts.length) lines.push(`Words the recognizer was unsure of: ${doubts.map((d) => d.word).join(", ")}.`);
  lines.push(
    "",
    "Replace a word or short phrase with one of the known terms only when the sentence clearly means that term " +
      "(it sounds alike and fits the context). Example: \"abre o card no gira\" means Jira, but \"a roda gira\" is the " +
      "normal verb and stays.",
    "Never replace a correctly spelled real word or a real name that fits its context (\"Harrison Ford\" the actor stays).",
    "Do not change anything else: no grammar, spelling, punctuation, tone, word order, or other words. Do not translate.",
    "If nothing needs fixing, return the text exactly as given.",
    "Output ONLY the text, with no quotes or commentary.",
  );
  return lines.join("\n");
}

// Word-level diff runs between two texts, compared on bare words (punctuation ignored).
function diffRuns(a, b) {
  const A = a.map(bare);
  const B = b.map(bare);
  const n = A.length;
  const m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const runs = [];
  let i = 0;
  let j = 0;
  let run = null;
  const close = () => {
    if (run) runs.push(run);
    run = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) {
      close();
      i++;
      j++;
    } else {
      if (!run) run = { a0: i, a1: i, b0: j, b1: j };
      if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) run.b1 = ++j;
      else run.a1 = ++i;
    }
  }
  close();
  return runs;
}

/**
 * Keep only the swaps into a known term. Returns `before` with those swaps applied
 * (its own punctuation and spacing kept), plus the list of swaps. Anything else the
 * model changed — added, removed or reworded text — is ignored. Pure.
 */
export function acceptNameFixes(before, after, terms = [], doubts = []) {
  const doubtful = new Set((doubts || []).map((d) => fold(bare(d.word))));
  const known = new Set(terms.map((t) => fold(t)));
  const a = String(before || "").split(/(\s+)/); // keep the whitespace tokens
  const words = a.filter((_, k) => k % 2 === 0);
  const b = String(after || "").split(/\s+/).filter(Boolean);
  const swaps = [];
  const replace = new Map(); // word index in `before` → replacement text ("" = removed)
  for (const r of diffRuns(words.filter(Boolean), b)) {
    const from = words.filter(Boolean).slice(r.a0, r.a1);
    const to = b.slice(r.b0, r.b1);
    const toBare = to.map(bare).join(" ");
    if (!from.length || !to.length || !known.has(fold(toBare))) continue;
    // Is it a real term swap (not, say, "Jira" → "Jira" with new punctuation)?
    if (from.map(bare).join(" ") === toBare) continue;
    // Only a sound-alike (gira → Jira) or a word whisper doubted may change: a model that
    // "fixes" a real name (Harrison Ford → Karyson Ford) is overruled here.
    const fromBare = from.map(bare).join(" ");
    if (fold(fromBare) !== fold(toBare) && !soundsAlike(fromBare, toBare) && !doubtful.has(fold(fromBare))) continue;
    swaps.push({ from: from.map(bare).join(" "), to: toBare });
    // Keep the original's leading/trailing punctuation around the new term.
    const lead = (from[0].match(/^[\p{P}\p{S}]+/u) || [""])[0];
    const trail = (from[from.length - 1].match(/[\p{P}\p{S}]+$/u) || [""])[0];
    replace.set(r.a0, lead + toBare + trail);
    for (let k = r.a0 + 1; k < r.a1; k++) replace.set(k, "");
  }
  if (!swaps.length) return { text: before, swaps };
  // Rebuild from the original tokens.
  let wi = 0;
  const out = [];
  for (let k = 0; k < a.length; k++) {
    if (k % 2 === 1) {
      out.push(a[k]);
      continue;
    }
    if (!a[k]) {
      out.push(a[k]);
      continue;
    }
    out.push(replace.has(wi) ? replace.get(wi) : a[k]);
    wi++;
  }
  const text = out.join("").replace(/\s{2,}/g, " ").trim();
  return { text, swaps };
}

/**
 * Run the names-only pass. Returns { text, swaps, called, cost }. No API key, no terms,
 * or nothing that looks like a term → no call, text unchanged.
 */
export async function fixNames(text, { language = "en", dictionary = loadDictionary(), doubts = [] } = {}) {
  const terms = dictionaryTerms(dictionary).filter((t) => t !== t.toLowerCase() || t.length > 3);
  if (!process.env.ANTHROPIC_API_KEY || !terms.length || !nameCandidates(text, terms, doubts)) {
    return { text, swaps: [], called: false, cost: 0 };
  }
  const r = await cloudGenerate({ system: buildNamesSystem({ language, terms, doubts }), prompt: text, maxTokens: 1024 });
  const cost = recordUsage({ command: "names", provider: "cloud", model: r.model, usage: r.usage });
  const { text: fixed, swaps } = acceptNameFixes(text, (r.output || "").trim(), terms, doubts);
  return { text: fixed, swaps, called: true, cost, model: r.model };
}
