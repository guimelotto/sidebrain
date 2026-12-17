import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "./config.js";
import { languageName } from "./dictate.js";
import { applyDictionary, loadDictionary } from "./dictionary.js";
import { TRACK_FILES } from "./meeting-recorder.js";
import { recordUsage } from "./usage.js";

// Meeting notes (D35). A meeting folder under data/meetings/<id>/ holds:
//   me.wav, others.wav  — the two recorded tracks (src/meeting-recorder.js)
//   meta.json           — start/end time, mic, per-track info
//   segments.json       — whisper's timestamped segments per track (cache: re-summarizing
//                         doesn't re-transcribe)
//   transcript.md       — both tracks merged by time, "Eu:" / "Outros:"
//   summary.md          — Claude's notes: title, summary, decisions, action items, …
// Pure helpers first (tested), then the I/O pipeline the CLI runs.

const mconf = () => config.meeting || {};
export const meetingsDir = () => join(config.paths.data, "meetings");
export const labels = () => ({ me: "Eu", others: "Outros", ...(mconf().labels || {}) });

const pad2 = (n) => String(n).padStart(2, "0");

/** Folder name for a meeting that started at `d` (local time): 2026-10-06-1430. */
export function meetingId(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

/** Create a fresh meeting folder; a second meeting in the same minute gets "-2". */
export function newMeetingDir(d = new Date()) {
  const base = join(meetingsDir(), meetingId(d));
  let dir = base;
  for (let i = 2; existsSync(dir); i++) dir = `${base}-${i}`;
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** ms → "04:07", or "1:02:07" past an hour. */
export function formatClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = pad2(Math.floor((s % 3600) / 60));
  const ss = pad2(s % 60);
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Interleave both tracks by start time into speaker blocks. Consecutive segments from
 * the same speaker merge into one block while the pause between them is ≤ `gapMs`,
 * so a long turn reads as a paragraph instead of one line per whisper segment. A block
 * past `maxBlockMs` starts a new one (same speaker, fresh timestamp), so a 5-minute
 * monologue stays skimmable.
 */
export function mergeSegments({ me = [], others = [] }, { gapMs = 3000, maxBlockMs = 60000 } = {}) {
  const all = [
    ...me.map((s) => ({ ...s, speaker: "me" })),
    ...others.map((s) => ({ ...s, speaker: "others" })),
  ].sort((a, b) => a.start - b.start || a.end - b.end);
  const blocks = [];
  for (const s of all) {
    const last = blocks[blocks.length - 1];
    if (last && last.speaker === s.speaker && s.start - last.end <= gapMs && s.start - last.start < maxBlockMs) {
      last.text += " " + s.text;
      last.end = Math.max(last.end, s.end);
    } else {
      blocks.push({ speaker: s.speaker, start: s.start, end: s.end, text: s.text });
    }
  }
  return blocks;
}

/**
 * Factor to stretch a track's segment times onto wall-clock time. A track that holds less
 * audio than the meeting lasted lost samples along the way (avfoundation's holes, D36) or
 * ran on a slower clock; spreading the shortfall evenly re-aligns it with the other track.
 * 1 when the track is within `tolerance` of the wall time (or either is unknown).
 */
export function driftScale({ wallMs, trackMs, tolerance = 0.01 } = {}) {
  if (!(wallMs > 0) || !(trackMs > 0)) return 1;
  const k = wallMs / trackMs;
  return Math.abs(k - 1) > tolerance ? k : 1;
}

/** The transcript as Markdown: a header, then "**[mm:ss] Eu:** …" per block. */
export function formatTranscript({ blocks, startedAt, durationMs, languages = {}, names = labels() }) {
  // ISO-style date: "06/10" reads as June 10 to the model, and it then turns
  // "Friday" into the wrong deadline.
  const when = startedAt ? new Date(startedAt) : null;
  const date = when ? `${meetingId(when).slice(0, 10)} ${pad2(when.getHours())}:${pad2(when.getMinutes())}` : "";
  const langs = Object.entries(languages)
    .filter(([, l]) => l)
    .map(([k, l]) => `${names[k] || k}: ${l}`)
    .join(" · ");
  const head = [`# Transcrição${date ? ` — ${date}` : ""}`, ""];
  const info = [durationMs ? `Duração: ${formatClock(durationMs)}` : "", langs].filter(Boolean).join(" · ");
  if (info) head.push(`_${info}_`, "");
  const body = blocks.length
    ? blocks.map((b) => `**[${formatClock(b.start)}] ${names[b.speaker] || b.speaker}:** ${b.text}`).join("\n\n")
    : "_Nenhuma fala detectada._";
  return `${head.join("\n")}\n${body}\n`;
}

const DEFAULT_SUMMARY_PROMPT = `You turn a meeting transcript into notes for {owner}. The transcript is raw local speech-to-text from two recordings:
- lines marked "{me}" are {owner}, the person these notes are for;
- lines marked "{others}" are everyone else on the call, mixed into one track. Work out who said what from context (names, greetings, replies) when you can; otherwise write "someone".
Expect misheard words. Fix obvious ones from context, but never invent facts, names, numbers, or decisions that aren't in the transcript.

Write the notes in {language}, in Markdown, in exactly this shape (translate the headings into {language}):

# <short title for the meeting, at most 8 words>

## Summary
3 to 6 bullets: what the meeting was about and what came out of it.

## Decisions
Bullets. Say there were none if nothing was decided.

## My action items
Checkbox bullets ("- [ ] ...") for what {owner} agreed or was asked to do, with any deadline that was said.

## Others' action items
Checkbox bullets, each starting with who (or "someone").

## Open questions
What was left unresolved or needs a follow-up.

## Details worth keeping
Numbers, dates, names, links, tools, and other specific facts that came up.

Be objective and short. Skip small talk. Output only the notes.`;

/** System prompt for the summary. Pure. Blank custom prompt → the built-in one. */
export function buildSummarySystem({ customPrompt = "", language = "pt", owner = "the user", names = labels() } = {}) {
  const base = customPrompt && customPrompt.trim() ? customPrompt : DEFAULT_SUMMARY_PROMPT;
  return base
    .replaceAll("{owner}", owner)
    .replaceAll("{me}", names.me)
    .replaceAll("{others}", names.others)
    .replaceAll("{language}", languageName(language));
}

/**
 * Language to write the summary in: config.meeting.summaryLanguage when it's pinned,
 * else ("auto") the language of whichever track spoke more.
 */
export function summaryLanguage({ tracks = {}, setting = "auto" } = {}) {
  if (setting && setting !== "auto") return setting;
  const spoken = (t) => (t && t.segments ? t.segments.reduce((n, s) => n + s.text.length, 0) : 0);
  const winner = spoken(tracks.others) >= spoken(tracks.me) ? tracks.others : tracks.me;
  return (winner && winner.language) || (config.dictate && config.dictate.languages && config.dictate.languages[0]) || "en";
}

/** First "# Title" line of a summary, or null. */
export function summaryTitle(md) {
  const m = /^#\s+(.+)$/m.exec(String(md || ""));
  return m ? m[1].trim() : null;
}

/**
 * The exported copy of a summary (D37): YAML frontmatter other tools can read without
 * parsing prose, then the summary with its relative transcript link made absolute (the
 * copy lives in another folder). Pure.
 */
export function exportMarkdown({ id, dir, summary, meta = {} }) {
  const title = summaryTitle(summary) || id;
  const wallMs = meta.startedAt && meta.endedAt ? Date.parse(meta.endedAt) - Date.parse(meta.startedAt) : 0;
  const d = meta.startedAt ? new Date(meta.startedAt) : null;
  const date = d ? `${meetingId(d).slice(0, 10)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}` : id;
  const transcript = join(dir, "transcript.md");
  const front = [
    "---",
    "type: meeting-notes",
    `id: ${id}`,
    `date: ${date}`,
    `title: ${JSON.stringify(title)}`,
    ...(wallMs ? [`duration: "${formatClock(wallMs)}"`] : []),
    `transcript: ${transcript}`,
    "source: brain",
    "---",
    "",
  ].join("\n");
  return front + summary.replace("](transcript.md)", `](${transcript})`);
}

/** Where summaries are copied (config.meeting.exportDir, "~/" ok), or null. */
export function exportDir() {
  const d = mconf().exportDir;
  if (!d) return null;
  return d.startsWith("~/") ? join(homedir(), d.slice(2)) : d;
}

/** Copy one meeting's summary to exportDir as <id>.md → the path, or null if off / no summary. */
export function exportSummary(dir) {
  const target = exportDir();
  const summaryPath = join(dir, "summary.md");
  if (!target || !existsSync(summaryPath)) return null;
  const id = dir.split("/").filter(Boolean).pop();
  mkdirSync(target, { recursive: true });
  const out = join(target, `${id}.md`);
  writeFileSync(
    out,
    exportMarkdown({ id, dir, summary: readFileSync(summaryPath, "utf8"), meta: readJson(join(dir, "meta.json")) || {} }),
  );
  return out;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Newest first: [{ id, dir, startedAt, title, hasTranscript, hasSummary }]. */
export function recentMeetings(limit = mconf().menuRecentCount ?? 10) {
  let names;
  try {
    names = readdirSync(meetingsDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => /^\d{4}-\d{2}-\d{2}-\d{4}/.test(n) && statSync(join(meetingsDir(), n)).isDirectory())
    .sort()
    .reverse()
    .slice(0, limit)
    .map((id) => {
      const dir = join(meetingsDir(), id);
      const summary = join(dir, "summary.md");
      const hasSummary = existsSync(summary);
      return {
        id,
        dir,
        startedAt: (readJson(join(dir, "meta.json")) || {}).startedAt || null,
        title: hasSummary ? summaryTitle(readFileSync(summary, "utf8")) : null,
        hasTranscript: existsSync(join(dir, "transcript.md")),
        hasSummary,
      };
    });
}

/** Run the summary model on the transcript → { output, model, provider, cost }. */
async function summarize(transcript, { language, log }) {
  const m = mconf();
  const system = buildSummarySystem({
    customPrompt: m.summaryPrompt,
    language,
    owner: m.owner || "the user",
  });
  const backend = m.summaryBackend || "subscription";
  if (backend === "api") {
    const { cloudGenerate } = await import("./llm/cloud.js");
    const r = await cloudGenerate({ system, prompt: transcript, maxTokens: 4096 });
    const cost = recordUsage({ command: "meeting", provider: "cloud", model: r.model, usage: r.usage });
    return { ...r, provider: "cloud", cost };
  }
  const { subscriptionGenerate } = await import("./llm/subscription.js");
  log(`summarizing via the Claude subscription (${m.summaryModel || "default model"})…\n`);
  const r = await subscriptionGenerate({ system, prompt: transcript, model: m.summaryModel });
  recordUsage({ command: "meeting", provider: "subscription", model: r.model, usage: r.usage, cost: 0 });
  return { ...r, provider: "subscription", cost: 0 };
}

/**
 * Turn a recorded meeting folder into transcript.md (+ summary.md). Transcription is
 * cached in segments.json, so a failed or redone summary never re-runs whisper unless
 * `retranscribe`. A summary failure still leaves the transcript on disk and throws.
 */
export async function processMeeting(dir, { summary = true, retranscribe = false, log = () => {} } = {}) {
  const { transcribeSegments } = await import("./capture.js");
  const meta = readJson(join(dir, "meta.json")) || {};
  const cache = join(dir, "segments.json");
  let tracks = !retranscribe && readJson(cache);
  if (!tracks) {
    const dict = loadDictionary();
    const wallMs = meta.startedAt && meta.endedAt ? Date.parse(meta.endedAt) - Date.parse(meta.startedAt) : 0;
    tracks = {};
    for (const [name, file] of Object.entries(TRACK_FILES)) {
      const wav = join(dir, file);
      if (!existsSync(wav) || statSync(wav).size <= 44) continue;
      log(`transcribing ${name} (local whisper, per-chunk language)…\n`);
      const r = await transcribeSegments(wav, { log });
      // A track that died mid-call (mic unplugged) is short for real — don't stretch it.
      const endedEarly = meta.tracks && meta.tracks[name] && meta.tracks[name].endedEarly;
      const k = endedEarly ? 1 : driftScale({ wallMs, trackMs: (statSync(wav).size - 44) / 32 });
      if (k !== 1) log(`  ${name}: ${((k - 1) * 100).toFixed(1)}% shorter than the meeting — stretching its times to match\n`);
      tracks[name] = {
        language: r.language,
        driftScale: k,
        segments: r.segments.map((s) => ({
          ...s,
          start: Math.round(s.start * k),
          end: Math.round(s.end * k),
          text: applyDictionary(s.text, dict),
        })),
      };
    }
    writeFileSync(cache, JSON.stringify(tracks, null, 1) + "\n");
  }

  const blocks = mergeSegments({ me: tracks.me?.segments, others: tracks.others?.segments });
  const durationMs = Math.max(0, ...Object.values(meta.tracks || {}).map((t) => t.durationMs || 0));
  const transcript = formatTranscript({
    blocks,
    startedAt: meta.startedAt,
    durationMs,
    // Only tracks that said something: a silent track's "detected" language is noise.
    languages: Object.fromEntries(
      ["me", "others"].map((k) => [k, tracks[k]?.segments?.length ? tracks[k].language : null]),
    ),
  });
  const transcriptPath = join(dir, "transcript.md");
  writeFileSync(transcriptPath, transcript);

  const result = { dir, transcriptPath, blocks: blocks.length, summaryPath: null, title: null, cost: 0, exportPath: null };
  if (!summary || !blocks.length) return result;

  const language = summaryLanguage({ tracks, setting: mconf().summaryLanguage });
  const r = await summarize(transcript, { language, log });
  const md = `${r.output.trim()}\n\n---\n_${r.provider} · ${r.model || "?"} · [transcrição](transcript.md)_\n`;
  result.summaryPath = join(dir, "summary.md");
  writeFileSync(result.summaryPath, md);
  result.title = summaryTitle(md);
  result.cost = r.cost;
  // The copy for other tools is a convenience: failing it never fails the notes.
  try {
    result.exportPath = exportSummary(dir);
  } catch (e) {
    log(`summary export failed (${e.message}) — the notes are still in ${dir}\n`);
  }
  return result;
}
