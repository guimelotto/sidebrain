import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

// Retained inline-dictation recordings + a transcript manifest. Inline dictation
// records to a temp WAV that's deleted the instant the transcription returns, so a
// whisper hallucination loop ("E aí E aí E aí…") used to mean the audio was gone
// for good. We now copy the last N recordings here and keep their transcripts, so a
// bad transcription can be re-copied to the clipboard (or re-processed later).
//
// Lives under data/ (gitignored) so raw audio never leaves the machine. It's a
// bounded, self-rotating cache — nothing here is meant to be kept forever.
const DATA_DIR = config.paths.data;
const DIR = join(DATA_DIR, "dictation-raw");
const MANIFEST = join(DIR, "history.json");
// Text-only log of every dictation, kept much longer than the audio (D47): what
// `brain learn` reads to spot words whisper keeps getting wrong. One JSON per line.
const LOG = join(DATA_DIR, "dictation-log.jsonl");

const dconf = () => config.dictate || {};

// How many recordings/transcripts to retain. `historyLimit` (default 10) bounds the
// manifest length AND the on-disk WAVs; `menuRecentCount` (default 5) is how many the
// tray lists. Both clamp to sane values if misconfigured.
function historyLimit() {
  const n = Number(dconf().historyLimit);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 10;
}
function menuCount() {
  const n = Number(dconf().menuRecentCount);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5;
}

/** Absolute path to the recordings folder (for the tray "open folder" action). */
export function recordingsDir() {
  return DIR;
}

function logDays() {
  const n = Number(dconf().logDays);
  return Number.isFinite(n) && n >= 0 ? n : 90;
}

/** Absolute path to the long text log (data/dictation-log.jsonl). */
export function dictationLogPath() {
  return LOG;
}

/**
 * Append one record to the text log, then drop records older than `days`
 * (config dictate.logDays, default 90; 0 = keep nothing). A later record with the
 * same `ts` supersedes an earlier one (a re-paste or a correction). Never throws.
 */
export function appendDictationLog(rec, { days = logDays(), now = Date.now() } = {}) {
  try {
    if (days <= 0) return;
    mkdirSync(DATA_DIR, { recursive: true });
    appendFileSync(LOG, JSON.stringify(rec) + "\n");
    const cutoff = now - days * 86400000;
    const lines = readFileSync(LOG, "utf8").split("\n").filter(Boolean);
    const keep = lines.filter((l) => {
      try {
        return Date.parse(JSON.parse(l).ts) >= cutoff;
      } catch {
        return false;
      }
    });
    if (keep.length === lines.length) return; // nothing old enough to prune
    writeFileSync(LOG, keep.length ? keep.join("\n") + "\n" : "");
  } catch {
    /* the log is a nice-to-have; dictation never fails over it */
  }
}

/**
 * The text log as one record per dictation (latest version per `ts`), oldest first.
 * `sinceDays` limits it to the recent past.
 */
export function readDictationLog({ sinceDays = null, now = Date.now() } = {}) {
  let raw;
  try {
    raw = readFileSync(LOG, "utf8");
  } catch {
    return [];
  }
  const byTs = new Map();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.ts) byTs.set(r.ts, { ...(byTs.get(r.ts) || {}), ...r });
    } catch {
      /* skip a broken line */
    }
  }
  const cutoff = sinceDays != null ? now - sinceDays * 86400000 : -Infinity;
  return [...byTs.values()].filter((r) => Date.parse(r.ts) >= cutoff).sort((a, b) => (a.ts < b.ts ? -1 : 1));
}

function readManifest() {
  try {
    const arr = JSON.parse(readFileSync(MANIFEST, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return []; // missing or corrupt → start fresh
  }
}

function writeManifest(entries) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(MANIFEST, JSON.stringify(entries, null, 2));
}

// ISO timestamp → filesystem-safe stem
// (2026-07-13T18:16:34.982Z → 2026-07-13T18-16-34-982Z).
function stamp(ts) {
  return String(ts).replace(/[:.]/g, "-");
}

/**
 * Persist one dictation. Copies its raw WAV into the recordings dir (unless
 * keepAudio is off or no wav is given), prepends a manifest entry (newest-first),
 * then trims BOTH the manifest and the on-disk WAVs to `limit` (config
 * dictate.historyLimit, default 10). Pure fs, no deps — safe to import straight from
 * the Electron app. Returns the stored entry.
 *
 * @param {object} o
 * @param {string|null} o.wavPath  ephemeral recording to retain (copied, not moved)
 * @param {string} o.text          transcript that was pasted (post-refine if enhanced)
 * @param {string} o.raw           whisper transcript before refine (dictionary applied)
 * @param {string} o.heard         exactly what whisper wrote, before the dictionary (D47)
 * @param {Array}  o.doubts        [{ word, p }] whisper wasn't sure of (D49)
 * @param {string} o.lang          whisper language code ("pt" | "en" | "auto")
 * @param {boolean} o.enhanced     whether the refine pass ran
 * @param {string} o.ts            ISO timestamp (caller supplies; deterministic in tests)
 * @param {number} o.limit         retention count (defaults to config)
 */
export function saveDictation({
  wavPath = null,
  text = "",
  raw = "",
  heard = null,
  doubts = null,
  lang = "auto",
  enhanced = false,
  ts = new Date().toISOString(),
  limit = historyLimit(),
} = {}) {
  mkdirSync(DIR, { recursive: true });

  let wavName = null;
  const keepAudio = dconf().keepAudio !== false && limit > 0;
  if (keepAudio && wavPath && existsSync(wavPath)) {
    wavName = `${stamp(ts)}.wav`;
    copyFileSync(wavPath, join(DIR, wavName));
  }

  const entry = { ts, wav: wavName, lang, enhanced: Boolean(enhanced), text, raw, ...(doubts && doubts.length ? { doubts } : {}) };
  // First write: seed the long log with what the short history still holds.
  if (!existsSync(LOG)) {
    for (const e of readManifest().slice().reverse()) {
      appendDictationLog({ ts: e.ts, lang: e.lang, enhanced: e.enhanced, text: e.text, raw: e.raw });
    }
  }
  appendDictationLog({
    ts,
    lang,
    enhanced: Boolean(enhanced),
    text,
    raw,
    ...(heard != null ? { heard } : {}),
    ...(doubts && doubts.length ? { doubts } : {}),
  });
  const entries = [entry, ...readManifest()].slice(0, Math.max(0, limit));
  writeManifest(entries);

  // Rotation + orphan cleanup: drop any WAV no longer referenced by the manifest.
  const keep = new Set(entries.map((e) => e.wav).filter(Boolean));
  try {
    for (const f of readdirSync(DIR)) {
      if (f.endsWith(".wav") && !keep.has(f)) rmSync(join(DIR, f), { force: true });
    }
  } catch {
    /* ignore */
  }

  return entry;
}

/**
 * Rewrite one retained dictation in place (matched by `ts`), keeping its WAV. Used
 * when the last recording is re-transcribed in another language: the history should
 * show the version that was actually pasted, not a second copy of the same audio.
 * Returns the updated entry, or null if `ts` isn't retained any more.
 */
export function updateDictation(ts, { text, raw, lang, enhanced, heard = null, doubts = null }) {
  const entries = readManifest();
  const i = entries.findIndex((e) => e.ts === ts);
  if (i < 0) return null;
  const e = entries[i];
  entries[i] = {
    ...e,
    text: text ?? e.text,
    raw: raw ?? e.raw,
    lang: lang ?? e.lang,
    enhanced: enhanced != null ? Boolean(enhanced) : e.enhanced,
    ...(doubts != null ? { doubts } : {}),
  };
  writeManifest(entries);
  const u = entries[i];
  appendDictationLog({
    ts,
    lang: u.lang,
    enhanced: u.enhanced,
    text: u.text,
    raw: u.raw,
    ...(heard != null ? { heard } : {}),
    ...(doubts != null ? { doubts } : {}),
  });
  return entries[i];
}

/**
 * Record what a dictation should have said (the tray's "Fix" window). Updates the
 * retained entry (`corrected`), and the text log, so `brain learn` sees the fix.
 * Returns the updated entry, or null if `ts` isn't retained any more (the log still
 * gets the record).
 */
export function markCorrected(ts, corrected) {
  appendDictationLog({ ts, corrected });
  const entries = readManifest();
  const i = entries.findIndex((e) => e.ts === ts);
  if (i < 0) return null;
  entries[i] = { ...entries[i], corrected };
  writeManifest(entries);
  return entries[i];
}

/** Absolute path to a retained entry's WAV, or null if its audio wasn't kept. */
export function dictationWavPath(entry) {
  if (!entry || !entry.wav) return null;
  const p = join(DIR, entry.wav);
  return existsSync(p) ? p : null;
}

/** Newest-first slice of retained dictations for the tray menu (default 5). */
export function recentDictations(limit = menuCount()) {
  return readManifest().slice(0, Math.max(0, limit));
}
