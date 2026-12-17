import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config.js";
import { cloudGenerate } from "./llm/cloud.js";
import { recordUsage } from "./usage.js";
import { readDictationLog } from "./dictation-history.js";
import { readCorrections } from "./corrections.js";
import { addToDictionary, addWords, dictionaryTerms, loadDictionary } from "./dictionary.js";

// `brain learn` (D51): once a day Claude reads the recent dictations (text only — what
// whisper heard, what was pasted, the owner's corrections and the doubt list) and suggests
// dictionary terms, safe replacements and whisper-prompt words. Nothing is applied on its
// own: suggestions wait in data/learn.json until the owner approves them in the tray.
// A rejected suggestion is remembered and never offered again.

const STATE = () => join(config.paths.data, "learn.json");
const lcfg = () => config.learn || {};
const KINDS = ["term", "replace", "prompt"];

export const LEARN_SYSTEM = `You review a person's voice dictations to improve their speech-to-text setup. Their speech is transcribed by whisper; you see what whisper heard, what was finally pasted, the person's own corrections, and words whisper was unsure of.

Find recurring mistakes and suggest fixes of three kinds:
- "term": a name or technical term the person really uses, with its exact spelling and casing (e.g. "Jira", "Karyson"). It teaches later passes the right spelling.
- "replace": whisper writes "from" but the person ALWAYS means "to". Only when "from" is not a normal word or name the person could also mean (e.g. "clode code" → "Claude Code" is fine; "gira" → "Jira" is NOT, because "gira" is a normal Portuguese verb; "Harrison" → "Karyson" is NOT, because Harrison is a real name).
- "prompt": a term to add to whisper's vocabulary hint, for proper nouns and jargon used often.

Rules:
- Only suggest what the evidence supports: a correction, a word whisper doubted, or a term clearly misheard more than once. No guesses from a single unclear case.
- Do not suggest anything already listed as known.
- Keep "why" to one short sentence. "evidence" quotes up to two short snippets.
- At most 15 suggestions, most useful first. An empty list is a fine answer.

Answer ONLY with JSON: {"suggestions":[{"kind":"term|replace|prompt","from":"(replace only)","to":"...","why":"...","evidence":["..."]}]}`;

/** The user message for one learn run. Pure. Newest dictations kept when over budget. */
export function buildLearnInput({ log = [], corrections = [], terms = [], whisperPrompt = "", maxChars = 40000 } = {}) {
  const head = [
    `Known terms (already in the dictionary): ${terms.join(", ") || "(none)"}.`,
    `Whisper vocabulary hint today: ${whisperPrompt || "(empty)"}.`,
    "",
  ];
  const fixes = corrections.map((c) => `- before: ${c.before}\n  after:  ${c.after}`);
  const lines = [];
  for (const r of log) {
    const parts = [`- [${r.lang || "?"}] heard: ${r.heard ?? r.raw ?? r.text ?? ""}`];
    if (r.text && r.text !== (r.heard ?? r.raw)) parts.push(`  pasted: ${r.text}`);
    if (r.corrected) parts.push(`  corrected by the person: ${r.corrected}`);
    if (r.doubts && r.doubts.length) parts.push(`  unsure: ${r.doubts.map((d) => `${d.word} (${Math.round(d.p * 100)}%)`).join(", ")}`);
    lines.push(parts.join("\n"));
  }
  const fixBlock = fixes.length ? ["Corrections the person made:", ...fixes, ""] : [];
  let budget = maxChars - head.join("\n").length - fixBlock.join("\n").length;
  const kept = [];
  for (let i = lines.length - 1; i >= 0 && budget > 0; i--) {
    budget -= lines[i].length + 1;
    if (budget >= 0) kept.unshift(lines[i]);
  }
  return [...head, ...fixBlock, `Dictations (${kept.length}, oldest first):`, ...kept].join("\n");
}

const norm = (s) => String(s || "").trim().toLowerCase();
const keyOf = (s) => `${s.kind}\u0000${norm(s.from)}\u0000${norm(s.to)}`;
const wordRe = (w) => new RegExp(`(?<![\\p{L}\\p{N}_])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu");

/**
 * Model output → clean suggestions. Pure. Drops malformed items, known terms, prompt words
 * already in the hint, and any "replace" whose `from` the person kept on purpose (it shows
 * up in one of their corrected texts) or that is shorter than 3 letters.
 */
export function parseSuggestions(output, { terms = [], whisperPrompt = "", corrections = [] } = {}) {
  let j;
  const raw = String(output || "").replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  try {
    j = JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    try {
      j = m ? JSON.parse(m[0]) : null;
    } catch {
      j = null;
    }
  }
  const list = Array.isArray(j && j.suggestions) ? j.suggestions : [];
  const known = new Set(terms.map(norm));
  const hint = new Set(String(whisperPrompt).split(/[,.]/).map(norm).filter(Boolean));
  const kept = corrections.map((c) => c.after || "");
  const seen = new Set();
  const out = [];
  for (const s of list) {
    if (!s || !KINDS.includes(s.kind) || typeof s.to !== "string" || !s.to.trim()) continue;
    const item = {
      kind: s.kind,
      ...(s.kind === "replace" ? { from: String(s.from || "").trim() } : {}),
      to: s.to.trim(),
      why: String(s.why || "").trim().slice(0, 200),
      evidence: (Array.isArray(s.evidence) ? s.evidence : []).map((e) => String(e).slice(0, 160)).slice(0, 2),
    };
    if (item.kind === "term" && known.has(norm(item.to)) && terms.includes(item.to)) continue;
    if (item.kind === "prompt" && hint.has(norm(item.to))) continue;
    if (item.kind === "replace") {
      if (item.from.replace(/\s/g, "").length < 3 || norm(item.from) === norm(item.to)) continue;
      if (kept.some((t) => wordRe(item.from).test(t))) continue; // the person kept this word on purpose
    }
    if (seen.has(keyOf(item))) continue;
    seen.add(keyOf(item));
    out.push(item);
  }
  return out;
}

/** data/learn.json → { lastRun, lastTs, suggestions[] } (missing/broken → empty). */
export function readLearnState() {
  try {
    const s = JSON.parse(readFileSync(STATE(), "utf8"));
    return { lastRun: s.lastRun || null, lastTs: s.lastTs || null, suggestions: Array.isArray(s.suggestions) ? s.suggestions : [] };
  } catch {
    return { lastRun: null, lastTs: null, suggestions: [] };
  }
}

function writeLearnState(s) {
  mkdirSync(config.paths.data, { recursive: true });
  writeFileSync(STATE(), JSON.stringify(s, null, 2) + "\n");
}

/** Pending suggestions, oldest first. */
export function pendingSuggestions() {
  return readLearnState().suggestions.filter((s) => s.status === "pending");
}

/**
 * Add new suggestions as pending. One already seen (pending, applied or rejected) is
 * skipped, so a rejected idea never comes back. Returns the ones added.
 */
export function mergeSuggestions(found, { now = new Date().toISOString(), lastTs = null } = {}) {
  const st = readLearnState();
  const have = new Set(st.suggestions.map(keyOf));
  let n = st.suggestions.reduce((m, s) => Math.max(m, Number(s.id) || 0), 0);
  const added = [];
  for (const f of found) {
    if (have.has(keyOf(f))) continue;
    const s = { id: ++n, ...f, status: "pending", at: now };
    st.suggestions.push(s);
    have.add(keyOf(f));
    added.push(s);
  }
  writeLearnState({ ...st, lastRun: now, ...(lastTs ? { lastTs } : {}) });
  return added;
}

/** config.local.json path (personal; the whisper prompt lives there, D41). */
const LOCAL_CONFIG = () => join(ROOT, "config.local.json");

/** Append words to whisper.prompt in config.local.json, keeping everything else. */
export function addToWhisperPrompt(words) {
  if (!words.length) return [];
  let local = {};
  try {
    if (existsSync(LOCAL_CONFIG())) local = JSON.parse(readFileSync(LOCAL_CONFIG(), "utf8"));
  } catch {
    throw new Error("config.local.json is not valid JSON — not touching it");
  }
  const cur = String((local.whisper && local.whisper.prompt) ?? (config.whisper && config.whisper.prompt) ?? "").trim();
  const have = new Set(cur.replace(/\.$/, "").split(",").map(norm).filter(Boolean));
  const add = words.filter((w) => !have.has(norm(w)));
  if (!add.length) return [];
  const base = cur.replace(/\.\s*$/, "");
  const prompt = `${add.join(", ")}${base ? ", " + base : ""}.`; // new words first: the start of the hint weighs most
  local.whisper = { ...(local.whisper || {}), prompt };
  writeFileSync(LOCAL_CONFIG(), JSON.stringify(local, null, 2) + "\n");
  if (config.whisper) config.whisper.prompt = prompt;
  return add;
}

/**
 * Apply or reject suggestions by id. Applied: term → dictionary `words`, replace →
 * dictionary `replace`, prompt → whisper.prompt. Returns { applied, rejected }.
 */
export function decideSuggestions({ apply = [], reject = [] } = {}) {
  const st = readLearnState();
  const byId = new Map(st.suggestions.map((s) => [Number(s.id), s]));
  const go = apply.map(Number).map((id) => byId.get(id)).filter((s) => s && s.status === "pending");
  addWords(go.filter((s) => s.kind === "term").map((s) => s.to));
  addToDictionary(go.filter((s) => s.kind === "replace").map((s) => ({ from: s.from, to: s.to })));
  addToWhisperPrompt(go.filter((s) => s.kind === "prompt").map((s) => s.to));
  const now = new Date().toISOString();
  for (const s of go) Object.assign(s, { status: "applied", decidedAt: now });
  const no = reject.map(Number).map((id) => byId.get(id)).filter((s) => s && s.status === "pending");
  for (const s of no) Object.assign(s, { status: "rejected", decidedAt: now });
  writeLearnState(st);
  return { applied: go, rejected: no };
}

/** How many dictations arrived since the last run (for the daily auto-run). */
export function newSinceLastRun() {
  const { lastTs } = readLearnState();
  return readDictationLog().filter((r) => !lastTs || r.ts > lastTs).length;
}

/**
 * One learn run: read the last `days` of dictations + all corrections, ask Claude, keep the
 * clean suggestions as pending. Returns { added, considered, cost, model }.
 */
export async function runLearn({ days = lcfg().days ?? 14 } = {}) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY not set — brain learn needs it (.env)");
  const log = readDictationLog({ sinceDays: days });
  const since = Date.now() - days * 86400000;
  const corrections = readCorrections().filter((c) => Date.parse(c.at) >= since);
  const dict = loadDictionary();
  const terms = dictionaryTerms(dict);
  const whisperPrompt = (config.whisper && config.whisper.prompt) || "";
  if (!log.length && !corrections.length) return { added: [], considered: 0, cost: 0, model: null };
  const r = await cloudGenerate({
    system: LEARN_SYSTEM,
    prompt: buildLearnInput({ log, corrections, terms, whisperPrompt }),
    model: lcfg().model || "claude-sonnet-5-5",
    effort: lcfg().effort || "medium",
    maxTokens: 16000, // room for thinking plus the JSON
  });
  const cost = recordUsage({ command: "learn", provider: "cloud", model: r.model, usage: r.usage });
  const found = parseSuggestions(r.output, { terms, whisperPrompt, corrections });
  const lastTs = log.length ? log[log.length - 1].ts : null;
  const added = mergeSuggestions(found, { lastTs });
  return { added, considered: log.length, cost, model: r.model };
}
