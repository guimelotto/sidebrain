// English tutor (D61): the pipeline behind `brain english review` / `report`.
//
//   segments.json ──extract──▶ his English turns (+ what the others said before)
//   me.wav        ──whisper (literal pass, cached)──▶ verbatim text + word confidence
//                 ──wav2vec2 phonemes (local, cached)──▶ pronunciation patterns
//   turns (text)  ──Claude (subscription, JSON, cached)──▶ corrections + strengths
//   corrections   ──Kokoro (local)──▶ english/tts/*.m4a
//   everything    ──▶ <meeting>/english/result.json + report.html
//                 ──▶ data/english/profile.json + report.html (all meetings)
//
// On demand only: nothing here runs after a meeting unless english.autoAfterMeeting
// is turned on (off by default). Every stage is cached per meeting, so a second run
// costs nothing and a failed stage is redone alone.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../config.js";
import { recordUsage } from "../usage.js";
import { meetingsDir, summaryTitle } from "../meeting.js";
import { audioTimes, extractUtterances, locateQuote, reviewable, wordCount } from "./extract.js";
import { addVerbatim } from "./verbatim.js";
import { buildReviewSystem, reviewBlocks, reviewKey, PROMPT_VERSION, SEED_PATTERNS } from "./review.js";
import { analyzeTurn, compareToBaseline, runPhonemes, summarizeFindings, wordsForTurn } from "./pronunciation.js";
import { buildProfile, countFillers } from "./profile.js";
import { renderMeetingReport, renderOverallReport } from "./report.js";

export const RESULT_VERSION = 1;
export const DETECTOR_VERSION = 1;

export const econf = () => config.english || {};
export const englishDir = () => join(config.paths.data, "english");

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
const writeJson = (path, v) => writeFileSync(path, JSON.stringify(v, null, 1) + "\n");
const sha = (s) => createHash("sha1").update(s).digest("hex").slice(0, 12);

/** Language for the explanations: english.explainLanguage, or "auto" = his first non-English language. */
export function explainLanguage(c = econf(), langs = (config.dictate && config.dictate.languages) || []) {
  if (c.explainLanguage && c.explainLanguage !== "auto") return c.explainLanguage;
  return langs.find((l) => l !== "en") || "en";
}

/** The speaker's native language for the review prompt: english.nativeLanguage (D61). */
export function nativeLanguage(c = econf()) {
  return (typeof c.nativeLanguage === "string" && c.nativeLanguage.trim()) || "Brazilian Portuguese";
}

/** All meeting folders with a transcript cache, oldest first: [{ id, dir, startedAt }]. */
export function allMeetings() {
  let names;
  try {
    names = readdirSync(meetingsDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => /^\d{4}-\d{2}-\d{2}-\d{4}/.test(n))
    .map((id) => ({ id, dir: join(meetingsDir(), id) }))
    .filter((m) => existsSync(join(m.dir, "segments.json")) && statSync(m.dir).isDirectory())
    .map((m) => ({ ...m, startedAt: (readJson(join(m.dir, "meta.json")) || {}).startedAt || null }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** How many English words he said in a meeting (cheap: segments.json only). */
export function englishWords(dir) {
  const seg = readJson(join(dir, "segments.json"));
  return seg ? extractUtterances(seg).reduce((n, u) => n + u.words, 0) : 0;
}

/**
 * Which meetings to review. `ids` (folder names or paths) win; else `all`, `since`
 * ("week" | "today" | "month" | a YYYY-MM-DD date) or the newest one (`last`, the
 * default). Meetings where he said fewer than english.minWords English words are skipped.
 */
export function selectMeetings({ ids = [], all = false, since = null, last = false, now = new Date() } = {}) {
  const minWords = econf().minWords ?? 40;
  const list = allMeetings();
  if (ids.length) {
    return ids.map((x) => {
      const id = String(x).replace(/\/+$/, "").split("/").pop();
      const m = list.find((y) => y.id === id);
      if (!m) throw new Error(`no processed meeting "${id}" in ${meetingsDir()}`);
      return m;
    });
  }
  const enough = (m) => englishWords(m.dir) >= minWords;
  if (all) return list.filter(enough);
  if (since) {
    const from = sinceDate(since, now);
    return list.filter((m) => new Date(m.startedAt || idDate(m.id)) >= from).filter(enough);
  }
  void last;
  const newest = [...list].reverse().find(enough);
  return newest ? [newest] : [];
}

const idDate = (id) => new Date(`${id.slice(0, 10)}T${id.slice(11, 13)}:${id.slice(13, 15)}:00`);

/** "week" | "today" | "month" | "YYYY-MM-DD" → Date. */
export function sinceDate(since, now = new Date()) {
  const d = new Date(now);
  if (since === "today") return (d.setHours(0, 0, 0, 0), d);
  if (since === "week") return (d.setDate(d.getDate() - 7), d);
  if (since === "month") return (d.setMonth(d.getMonth() - 1), d);
  const t = new Date(since);
  if (Number.isNaN(t.getTime())) throw new Error(`--since: use today, week, month or a date (YYYY-MM-DD), not "${since}"`);
  return t;
}

/** The review backend: { generate, provider } — subscription (`claude -p`, D35) or API. */
async function backend() {
  const c = econf();
  const model = c.model || (config.meeting && config.meeting.summaryModel) || undefined;
  if ((c.backend || "subscription") === "api") {
    const { cloudGenerate } = await import("../llm/cloud.js");
    return {
      provider: "cloud",
      model,
      generate: ({ system, prompt }) => cloudGenerate({ system, prompt, model, maxTokens: 8000 }),
    };
  }
  const { subscriptionGenerate } = await import("../llm/subscription.js");
  return { provider: "subscription", model, generate: ({ system, prompt }) => subscriptionGenerate({ system, prompt, model }) };
}

/** Prepare one meeting: turns + literal transcript (cached). */
async function prepare(m, { log }) {
  const seg = readJson(join(m.dir, "segments.json"));
  const all = extractUtterances(seg);
  const edir = join(m.dir, "english");
  mkdirSync(edir, { recursive: true });
  const driftScale = (seg.me && seg.me.driftScale) || 1;
  const turns = reviewable(all);
  const t0 = Date.now();
  const { fresh } = await addVerbatim(turns, { dir: m.dir, cacheFile: join(edir, "verbatim.json"), driftScale, log });
  const verbatimMs = Date.now() - t0;
  const summaryPath = join(m.dir, "summary.md");
  return {
    ...m,
    edir,
    driftScale,
    all,
    turns: reviewable(turns), // again: the literal pass can be shorter ("Yeah, uh, sure.")
    title: existsSync(summaryPath) ? summaryTitle(readFileSync(summaryPath, "utf8")) : null,
    timing: { verbatimMs: fresh ? verbatimMs : 0 },
  };
}

/** The colleagues' baseline for pronunciation (data/english/baseline.json), built once. */
function baselineJobs({ log }) {
  const file = join(englishDir(), "baseline.json");
  const b = readJson(file);
  if (b && b.version === DETECTOR_VERSION) return { baseline: b, jobs: [] };
  return { baseline: null, jobs: null, file, log };
}

async function buildBaselineTurns({ log, maxMeetings = 3, maxTurns = 40 }) {
  const picks = [];
  for (const m of [...allMeetings()].reverse()) {
    if (picks.length >= maxMeetings) break;
    const seg = readJson(join(m.dir, "segments.json"));
    if (!seg || !seg.others || !existsSync(join(m.dir, "others.wav"))) continue;
    // The others' track as if it were his: their English turns, with his as context.
    const turns = reviewable(extractUtterances({ me: seg.others, others: seg.me })).slice(0, maxTurns);
    if (turns.reduce((n, u) => n + u.words, 0) < 300) continue;
    mkdirSync(join(englishDir(), "baseline-cache"), { recursive: true });
    await addVerbatim(turns, {
      dir: m.dir,
      wavFile: "others.wav",
      driftScale: seg.others.driftScale || 1,
      cacheFile: join(englishDir(), "baseline-cache", `${m.id}.json`),
      log,
    });
    picks.push({ id: m.id, dir: m.dir, turns });
  }
  return picks;
}

/** Pronunciation for the prepared meetings that need it: one model run for all of them. */
async function pronounce(prepared, { force, log }) {
  const pc = econf().pronunciation || {};
  if (pc.enabled === false) return null;
  mkdirSync(englishDir(), { recursive: true });
  const need = [];
  for (const p of prepared) {
    const key = sha(JSON.stringify([DETECTOR_VERSION, pc.model || "", p.turns.map((u) => [u.audio, u.verbatim])]));
    const cached = readJson(join(p.edir, "pronunciation.json"));
    p.pronKey = key;
    if (!force && cached && cached.key === key) p.pronRaw = cached;
    else if (p.turns.length) need.push(p);
  }
  const base = baselineJobs({ log });
  let baselinePicks = [];
  if (!base.baseline) {
    log("building the pronunciation baseline from colleagues' speech (once)…\n");
    baselinePicks = await buildBaselineTurns({ log });
  }
  const jobs = [
    ...need.map((p) => ({
      key: p.id,
      wav: join(p.dir, "me.wav"),
      items: p.turns.map((u) => ({ id: u.id, start: u.audio.start, end: u.audio.end, words: wordsForTurn(u).map((w) => w.word) })),
    })),
    ...baselinePicks.map((b) => ({
      key: `baseline:${b.id}`,
      wav: join(b.dir, "others.wav"),
      items: b.turns.map((u) => ({ id: u.id, start: u.audio.start, end: u.audio.end, words: wordsForTurn(u).map((w) => w.word) })),
    })),
  ];
  let ms = 0;
  if (jobs.length) {
    log(`pronunciation: phoneme model on ${jobs.length} recording(s) (local)…\n`);
    const t0 = Date.now();
    const r = await runPhonemes({ jobs, log });
    ms = Date.now() - t0;
    const byKey = new Map(r.jobs.map((j) => [j.key, j]));
    for (const p of need) {
      const j = byKey.get(p.id);
      p.pronRaw = { key: p.pronKey, model: r.model, device: r.device, items: j ? j.items : [] };
      p.timing.phonemesMs = Math.round(ms * (p.turns.length / Math.max(1, jobs.reduce((n, x) => n + x.items.length, 0))));
      writeJson(join(p.edir, "pronunciation.json"), p.pronRaw);
    }
    if (baselinePicks.length) {
      const findings = [];
      for (const b of baselinePicks) {
        const j = byKey.get(`baseline:${b.id}`);
        const items = new Map((j ? j.items : []).map((i) => [i.id, i]));
        for (const u of b.turns) {
          const it = items.get(u.id);
          if (it) findings.push({ turn: u.id, findings: analyzeTurn({ words: wordsForTurn(u), expected: it.expected, heard: it.heard }) });
        }
      }
      base.baseline = {
        version: DETECTOR_VERSION,
        builtAt: new Date().toISOString(),
        source: "colleagues on the call (others.wav), same detector",
        meetings: baselinePicks.map((b) => b.id),
        patterns: summarizeFindings(findings),
      };
      writeJson(join(englishDir(), "baseline.json"), base.baseline);
    }
  }
  return base.baseline;
}

/** Turn raw phoneme output into the meeting's pronunciation summary. */
function pronunciationSummary(p, baseline) {
  if (!p.pronRaw) return null;
  const items = new Map(p.pronRaw.items.map((i) => [i.id, i]));
  const findings = [];
  for (const u of p.turns) {
    const it = items.get(u.id);
    if (it) findings.push({ turn: u.id, offsetMs: u.audio.start, findings: analyzeTurn({ words: wordsForTurn(u), expected: it.expected, heard: it.heard }) });
  }
  const mine = summarizeFindings(findings);
  return {
    model: p.pronRaw.model,
    checkedWords: new Set(findings.flatMap((f) => f.findings.map((x) => `${f.turn}|${x.word}`))).size,
    patterns: compareToBaseline(mine, baseline ? baseline.patterns : {}),
    experimental: true,
  };
}

/** Claude review for one prepared meeting (cached by content + prompt version). */
async function review(p, { force, be, system, knownPatterns, concurrency, log }) {
  const file = join(p.edir, "review.json");
  const key = reviewKey({ utterances: p.turns, model: be.model, explain: explainLanguage() + "|" + knownPatterns.length });
  const cached = readJson(file);
  if (!force && cached && (cached.key === key || (cached.version === PROMPT_VERSION && sameTurns(cached, p.turns)))) return { ...cached, fresh: false };
  if (!p.turns.length) return { key, version: PROMPT_VERSION, issues: [], strengths: [], summaries: [], calls: 0, usage: {}, ms: 0, fresh: true };
  const r = await reviewBlocks(p.turns, {
    generate: be.generate,
    system: system + knownPatternsNote(knownPatterns),
    maxWords: econf().blockWords ?? 1800,
    concurrency,
    log,
  });
  const out = {
    key,
    version: PROMPT_VERSION,
    turnsHash: turnsHash(p.turns),
    provider: be.provider,
    reviewedAt: new Date().toISOString(),
    ...r,
  };
  recordUsage({
    command: "english",
    provider: be.provider,
    model: r.model,
    usage: r.usage,
    ...(be.provider === "subscription" ? { cost: 0 } : {}),
  });
  writeJson(file, out);
  return { ...out, fresh: true };
}

const turnsHash = (turns) => sha(JSON.stringify(turns.map((u) => [u.id, u.verbatim])));
// A review stays valid when the turns are the same, even if the list of known habits
// grew since (re-reviewing every meeting each time the profile changes would be waste).
const sameTurns = (cached, turns) => cached.turnsHash && cached.turnsHash === turnsHash(turns);

function knownPatternsNote(list) {
  list = list.filter((l) => !SEED_PATTERNS.includes(l));
  if (!list.length) return "";
  return `\n\nLabels already used for this student's habits in earlier meetings. When an issue is one of these habits, reuse the exact label; invent a new one only for a different habit:\n${list.map((l) => `- ${l}`).join("\n")}`;
}

/** Kokoro reads each corrected phrase once → english/tts/<hash>.m4a (cached). */
async function speakCorrections(prepared, { log }) {
  const tc = econf().tts || {};
  if (tc.enabled === false) return;
  const todo = [];
  for (const p of prepared) {
    for (const i of p.issues || []) {
      const text = i.natural || i.corrected;
      if (!text || i.category === "fillers") continue;
      const rel = `tts/${sha(text)}.m4a`;
      i.tts = rel;
      if (!existsSync(join(p.edir, rel))) todo.push({ file: join(p.edir, rel), text });
    }
  }
  if (!todo.length) return;
  const tts = await import("../tts.js");
  const server = await tts.createTtsServer({ log: () => {}, idleMs: 120000 });
  if (!server.installed) {
    log("Kokoro is not installed — corrected phrases won't have audio (see docs/INSTALL.md, steps 5 and 7)\n");
    for (const p of prepared) for (const i of p.issues || []) if (i.tts && !existsSync(join(p.edir, i.tts))) delete i.tts;
    return;
  }
  const { engine, voice, lang } = tts.voiceFor("en", { ...config.tts, voices: { ...(config.tts && config.tts.voices), ...(tc.voice ? { en: tc.voice } : {}) } }, []);
  const tmp = mkdtempSync(join(tmpdir(), "brain-english-tts-"));
  try {
    log(`reading ${todo.length} corrected phrase(s) with Kokoro (local)…\n`);
    await server.ensure();
    for (const t of todo) {
      mkdirSync(join(t.file, ".."), { recursive: true });
      const wav = await tts.synthesize(t.text, { port: server.port, engine, voice, lang });
      const w = join(tmp, "p.wav");
      writeFileSync(w, wav);
      execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", w, "-c:a", "aac", "-b:a", "48k", t.file]);
    }
  } catch (e) {
    log(`Kokoro failed (${e.message}) — some phrases have no audio\n`);
  } finally {
    server.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
  for (const p of prepared) for (const i of p.issues || []) if (i.tts && !existsSync(join(p.edir, i.tts))) delete i.tts;
}

/** Results of every reviewed meeting (english/result.json), oldest first. */
export function loadResults() {
  return allMeetings()
    .map((m) => readJson(join(m.dir, "english", "result.json")))
    .filter((r) => r && r.version === RESULT_VERSION);
}

/** Rebuild data/english/profile.json + report.html from every reviewed meeting. */
export function rebuildProfile({ log = () => {} } = {}) {
  mkdirSync(englishDir(), { recursive: true });
  const results = loadResults();
  const profile = buildProfile(results);
  writeJson(join(englishDir(), "profile.json"), profile);
  const reportPath = join(englishDir(), "report.html");
  writeFileSync(reportPath, renderOverallReport({ profile, results, lang: explainLanguage(), meetingsPath: "../meetings" }));
  log(`profile: ${profile.meetingsReviewed} meeting(s), ${profile.words} words → ${reportPath}\n`);
  return { profile, reportPath };
}

/**
 * Review meetings end to end → [{ id, reportPath, issues, words, timing, fresh }].
 * `force` redoes the Claude review and the phoneme pass (the literal transcript stays
 * cached; delete english/verbatim.json to redo it).
 */
export async function reviewMeetings(meetings, { force = false, pronunciation = true, tts = true, log = () => {} } = {}) {
  const c = econf();
  const prof = readJson(join(englishDir(), "profile.json"));
  const knownPatterns = (prof && prof.knownPatterns) || [];
  const prepared = [];
  for (const m of meetings) {
    log(`${m.id}: re-transcribing his English turns (local whisper, literal)…\n`);
    prepared.push(await prepare(m, { log }));
  }

  let baseline = null;
  if (pronunciation && c.pronunciation?.enabled !== false) {
    try {
      baseline = await pronounce(prepared, { force, log });
    } catch (e) {
      log(`pronunciation skipped (${e.message.split("\n")[0]})\n`);
    }
  }

  const be = await backend();
  const owner = (config.meeting && config.meeting.owner) || "the speaker";
  const system = buildReviewSystem({ owner, explain: explainLanguage(), native: nativeLanguage(c) });
  // Several meetings: one call per meeting at a time, `concurrency` meetings at once.
  const conc = c.concurrency ?? 3;
  let next = 0;
  const errors = [];
  const worker = async () => {
    while (next < prepared.length) {
      const p = prepared[next++];
      const t0 = Date.now();
      try {
        const r = await review(p, { force, be, system, knownPatterns, concurrency: prepared.length > 1 ? 1 : 2, log: (s) => log(`${p.id}: ${s.trimStart()}`) });
        p.review = r;
        p.timing.reviewMs = r.fresh ? Date.now() - t0 : 0;
      } catch (e) {
        errors.push(`${p.id}: ${e.message}`);
        log(`${p.id}: review failed — ${e.message.split("\n")[0]}\n`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, prepared.length) }, worker));

  const byId = (p) => new Map(p.turns.map((u) => [u.id, u]));
  for (const p of prepared) {
    if (!p.review) continue;
    const turns = byId(p);
    p.issues = p.review.issues.map((i) => {
      const u = turns.get(i.turn);
      const at = audioTimes(locateQuote(u, i.original), { driftScale: p.driftScale, padMs: 400 });
      return { ...i, at, context: u.context, said: u.verbatim };
    });
  }
  if (tts) {
    const t0 = Date.now();
    await speakCorrections(prepared.filter((p) => p.review), { log });
    const ms = Date.now() - t0;
    const n = prepared.filter((p) => p.review).length || 1;
    for (const p of prepared) p.timing.ttsMs = Math.round(ms / n);
  }

  const out = [];
  for (const p of prepared) {
    if (!p.review) continue;
    const allText = p.turns.map((u) => u.verbatim).join(" ");
    const result = {
      version: RESULT_VERSION,
      id: p.id,
      startedAt: p.startedAt,
      title: p.title,
      words: p.all.reduce((n, u) => n + u.words, 0),
      verbatimWords: wordCount(allText),
      turns: p.all.length,
      reviewedTurns: p.turns.length,
      driftScale: p.driftScale,
      utterances: p.turns.map((u) => ({ id: u.id, start: u.start, end: u.end, audio: u.audio, text: u.text, verbatim: u.verbatim, context: u.context })),
      issues: p.issues,
      strengths: p.review.strengths.map((s) => {
        const u = byId(p).get(s.turn);
        return { ...s, at: u ? audioTimes(locateQuote(u, s.quote), { driftScale: p.driftScale, padMs: 400 }) : null };
      }),
      summary: p.review.summaries.join(" "),
      fillers: countFillers(allText),
      pronunciation: pronunciationSummary(p, baseline),
      model: p.review.model,
      provider: p.review.provider,
      usage: p.review.usage,
      calls: p.review.calls,
      timing: p.timing,
      reviewedAt: p.review.reviewedAt,
    };
    writeJson(join(p.edir, "result.json"), result);
    const reportPath = join(p.edir, "report.html");
    writeFileSync(reportPath, renderMeetingReport({ result, lang: explainLanguage(), audioSrc: "../me.wav", ttsBase: "" }));
    out.push({ id: p.id, reportPath, issues: result.issues.length, words: result.words, timing: p.timing, fresh: Boolean(p.review.fresh) });
  }
  const { reportPath } = rebuildProfile({ log });
  if (errors.length && !out.length) throw new Error(errors.join("; "));
  return { meetings: out, overallReport: reportPath, errors };
}
