// whisper.cpp helpers shared by transcribe() (src/capture.js) and the warm server
// (src/whisper-server.js). Everything here except postInference() is pure, so the
// tests cover it without a whisper binary, a model, or a network (D28, D29).
import { request } from "node:http";

export const DEFAULT_SERVER_PORT = 8178;
export const SERVER_HOST = "127.0.0.1"; // localhost only — audio never leaves the machine (rule 1)

// Decoding settings sent to the server so it matches whisper-cli's own defaults
// (beam 5 / best-of 5). The server defaults to greedy, which dropped words on the
// retained recordings ("…para fazer ainda algo…" → "…para fazerem algo…").
export const DECODE = { beamSize: 5, bestOf: 5 };

/**
 * whisper writes one line per SEGMENT (sentence/pause/token boundaries), so a single
 * continuous utterance comes back multi-line. Those newlines aren't real paragraphs —
 * collapse them to spaces so dictation pastes as one flow.
 */
export function cleanTranscript(text) {
  return String(text || "").replace(/\s*\n\s*/g, " ").replace(/[ \t]+/g, " ").trim();
}

/** VAD flags for whisper-cli / whisper-server — empty when VAD is off or the model is missing. */
export function vadArgs({ vad = true, vadModel = "", vadModelExists = false } = {}) {
  return vad && vadModel && vadModelExists ? ["--vad", "-vm", vadModel] : [];
}

/**
 * whisper-cli args. `detect` = only detect the language and exit (-dl); its answer is
 * printed to stderr, so -np (which silences stderr logging) is left off in that mode.
 * `json` = write <prefix>.json with per-segment timestamps (meetings) instead of plain text.
 */
export function cliArgs({ model, wav, language, prefix, prompt = "", vad = [], detect = false, json = false }) {
  if (detect) return ["-m", model, "-f", wav, "-l", "auto", "-dl", ...vad];
  const out = json ? ["-np", "-oj"] : ["-nt", "-np", "-otxt"];
  const args = ["-m", model, "-f", wav, "-l", language, ...out, "-of", prefix, ...vad];
  if (prompt && prompt.trim()) args.push("--prompt", prompt.trim());
  return args;
}

/** whisper-server args. Always binds 127.0.0.1 — the host is not configurable on purpose. */
export function serverArgs({ model, port = DEFAULT_SERVER_PORT, vad = [], threads, decode = DECODE } = {}) {
  const args = [
    "-m", model,
    "--host", SERVER_HOST,
    "--port", String(port),
    "-nt",
    "-bs", String(decode.beamSize),
    "-bo", String(decode.bestOf),
    ...vad,
  ];
  if (threads) args.push("-t", String(threads));
  return args;
}

/**
 * Form fields for one POST /inference. VAD is NOT a per-request field: the server
 * uses the flags it was started with (sending vad=true to a server started without
 * a VAD model fails the request).
 */
export function inferenceFields({ language, prompt = "", detect = false, probabilities = false, timestamps = false, greedy = false, words = false }) {
  if (detect) {
    return probabilities
      ? { language: "auto", detect_language: "true", response_format: "verbose_json" }
      : { language: "auto", detect_language: "true", response_format: "json" };
  }
  const f = {
    language,
    // timestamps: the server runs with -nt (dictation needs none), but a request can turn
    // them back on and get per-segment start/end in verbose_json (meetings, D36).
    // words: verbose_json also carries each token's probability, for the doubt list (D49).
    ...(timestamps
      ? { response_format: "verbose_json", no_timestamps: "false" }
      : { response_format: words ? "verbose_json" : "json" }),
    // greedy: the live preview (D48) trades a little accuracy for speed; final text never does.
    beam_size: String(greedy ? 1 : DECODE.beamSize),
    best_of: String(greedy ? 1 : DECODE.bestOf),
  };
  if (prompt && prompt.trim()) f.prompt = prompt.trim();
  return f;
}

/** Build a multipart/form-data body: text fields + the WAV as `file`. */
export function multipartBody(fields, fileBuf, filename = "audio.wav") {
  const boundary = "----brain" + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        "Content-Type: audio/wav\r\n\r\n",
    ),
    fileBuf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** whisper's language names (what the server's "language" field returns) → codes. */
const LANG_CODES = {
  english: "en", chinese: "zh", german: "de", spanish: "es", russian: "ru", korean: "ko",
  french: "fr", japanese: "ja", portuguese: "pt", turkish: "tr", polish: "pl", catalan: "ca",
  dutch: "nl", arabic: "ar", swedish: "sv", italian: "it", indonesian: "id", hindi: "hi",
  finnish: "fi", vietnamese: "vi", hebrew: "he", ukrainian: "uk", greek: "el", malay: "ms",
  czech: "cs", romanian: "ro", danish: "da", hungarian: "hu", tamil: "ta", norwegian: "no",
  thai: "th", urdu: "ur", croatian: "hr", bulgarian: "bg", lithuanian: "lt", latin: "la",
  maori: "mi", malayalam: "ml", welsh: "cy", slovak: "sk", telugu: "te", persian: "fa",
  latvian: "lv", bengali: "bn", serbian: "sr", azerbaijani: "az", slovenian: "sl", kannada: "kn",
  estonian: "et", macedonian: "mk", breton: "br", basque: "eu", icelandic: "is", armenian: "hy",
  nepali: "ne", mongolian: "mn", bosnian: "bs", kazakh: "kk", albanian: "sq", swahili: "sw",
  galician: "gl", marathi: "mr", punjabi: "pa", sinhala: "si", khmer: "km", shona: "sn",
  yoruba: "yo", somali: "so", afrikaans: "af", occitan: "oc", georgian: "ka", belarusian: "be",
  tajik: "tg", sindhi: "sd", gujarati: "gu", amharic: "am", yiddish: "yi", lao: "lo", uzbek: "uz",
  faroese: "fo", "haitian creole": "ht", pashto: "ps", turkmen: "tk", nynorsk: "nn", maltese: "mt",
  sanskrit: "sa", luxembourgish: "lb", myanmar: "my", tibetan: "bo", tagalog: "tl", malagasy: "mg",
  assamese: "as", tatar: "tt", hawaiian: "haw", lingala: "ln", hausa: "ha", bashkir: "ba",
  javanese: "jw", sundanese: "su", cantonese: "yue",
};

/** "portuguese" | "pt" → "pt"; unknown → null. */
export function languageCode(nameOrCode) {
  const s = String(nameOrCode || "").trim().toLowerCase();
  if (!s) return null;
  if (LANG_CODES[s]) return LANG_CODES[s];
  return Object.values(LANG_CODES).includes(s) ? s : null;
}

/**
 * Pick the language to PIN (D23, D29). The detected one when it's allowed; otherwise
 * the most probable allowed one from `probabilities` ({ code: p }); otherwise the
 * first allowed. Detection only chooses the pin — the transcription itself is never
 * a free `-l auto` run.
 */
export function chooseLanguage({ detected, probabilities = null, allowed }) {
  const langs = (allowed || []).filter(Boolean);
  if (!langs.length) return languageCode(detected) || "en";
  const code = languageCode(detected);
  if (code && langs.includes(code)) return code;
  let best = null;
  for (const l of langs) {
    const p = probabilities && Number(probabilities[l]);
    if (p > 0 && (!best || p > best.p)) best = { l, p };
  }
  return best ? best.l : langs[0];
}

/** "whisper_full_with_state: auto-detected language: pt (p = 0.99)" → { language, p }. */
export function parseCliDetection(stderr) {
  const m = /auto-detected language:\s*([a-z]+)\s*\(p\s*=\s*([\d.]+)\)/i.exec(String(stderr || ""));
  return m ? { language: m[1].toLowerCase(), p: Number(m[2]) } : null;
}

/**
 * whisper-cli `-oj` output → [{ start, end, text }] (ms from the start of the file).
 * With VAD on, whisper maps the offsets back onto the original timeline, so silence
 * between segments is kept. Empty / whitespace-only segments are dropped.
 */
export function parseWhisperJson(raw) {
  const j = typeof raw === "string" ? JSON.parse(raw) : raw;
  return (j.transcription || [])
    .map((s) => ({
      start: Number(s.offsets && s.offsets.from) || 0,
      end: Number(s.offsets && s.offsets.to) || 0,
      text: cleanTranscript(s.text),
    }))
    .filter((s) => s.text);
}

/**
 * Parse a POST /inference response. Returns { text, language, probabilities }
 * (language as a code, or null), or throws on an error payload so the caller can
 * fall back to whisper-cli.
 */
export function parseInferenceResponse(status, raw) {
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new Error(`whisper-server: bad response (HTTP ${status}): ${String(raw).slice(0, 120)}`);
  }
  if (status !== 200 || j.error) {
    throw new Error(`whisper-server: HTTP ${status}${j.error ? ` — ${j.error}` : ""}`);
  }
  return {
    text: cleanTranscript(j.text),
    language: languageCode(j.detected_language || j.language),
    probabilities: j.language_probabilities || null,
    tokens: (j.segments || []).flatMap((s) => (Array.isArray(s.words) ? s.words : [])),
    segments: (j.segments || [])
      .filter((s) => typeof s.start === "number")
      .map((s) => ({ start: Math.round(s.start * 1000), end: Math.round(s.end * 1000), text: cleanTranscript(s.text) }))
      .filter((s) => s.text),
  };
}

// --- long recordings (meetings, D36) ------------------------------------------------
// A whole meeting track in one whisper run goes wrong two ways: it's pinned to ONE
// language, so a call that switches pt↔en comes out as invented English for the pt
// parts; and whisper feeds its own previous text back as context, so one bad stretch
// becomes a loop ("So I'm listening to another message." × 576, 15 minutes lost).
// So a track is cut into ≤ 30 s chunks at its quietest moments, and each chunk gets
// its own language detection and a fresh context.

/** RMS of s16le mono PCM per `frameMs` frame (16 kHz). */
export function frameRms(pcm, frameMs = 50) {
  const per = 16 * frameMs; // samples per frame
  const n = Math.floor(pcm.length / 2 / per);
  const out = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = 0; i < per; i++) {
      const v = pcm.readInt16LE((f * per + i) * 2);
      sum += v * v;
    }
    out[f] = Math.sqrt(sum / per);
  }
  return out;
}

/**
 * Plan chunk boundaries (ms) over a track from its frame RMS. Each chunk is ≤ maxMs and
 * ends at the quietest frame within its last `searchMs`, so cuts land in pauses, not
 * mid-word. Chunks that never rise above `silenceRms` are skipped (nothing to transcribe).
 */
export function planChunks(rms, { frameMs = 50, maxMs = 30000, searchMs = 8000, silenceRms = 150 } = {}) {
  const total = rms.length;
  const maxF = Math.floor(maxMs / frameMs);
  const searchF = Math.floor(searchMs / frameMs);
  const chunks = [];
  let pos = 0;
  while (pos < total) {
    let end = total;
    if (total - pos > maxF) {
      end = pos + maxF;
      let best = end;
      for (let f = end; f > end - searchF && f > pos; f--) if (rms[f - 1] < rms[best - 1]) best = f;
      end = best;
    }
    let loud = false;
    for (let f = pos; f < end && !loud; f++) loud = rms[f] >= silenceRms;
    if (loud) chunks.push({ start: pos * frameMs, end: end * frameMs });
    pos = end;
  }
  return chunks;
}

/**
 * Drop runs of the same segment text beyond `keep` in a row — the shape of a whisper
 * loop. Real speech rarely says the exact same sentence three times back to back.
 */
export function dropRepeats(segments, keep = 2) {
  const out = [];
  let run = 0;
  for (const s of segments) {
    const prev = out[out.length - 1];
    run = prev && prev.text.toLowerCase() === s.text.toLowerCase() ? run + 1 : 0;
    if (run < keep) out.push(s);
  }
  return out;
}

/**
 * True when `buf` is already the WAV whisper wants (PCM s16, mono, 16 kHz) — the
 * tray's recordings are — so transcribe() can skip the ffmpeg normalize step.
 */
export function isWhisperWav(buf) {
  if (!buf || buf.length < 44) return false;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return false;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      if (off + 24 > buf.length) return false;
      const format = buf.readUInt16LE(off + 8);
      const channels = buf.readUInt16LE(off + 10);
      const rate = buf.readUInt32LE(off + 12);
      const bits = buf.readUInt16LE(off + 22);
      return format === 1 && channels === 1 && rate === 16000 && bits === 16;
    }
    off += 8 + size + (size % 2);
  }
  return false;
}

/**
 * POST a WAV to whisper-server's /inference. Rejects fast (connectTimeoutMs) when
 * nothing is listening, so the caller's whisper-cli fallback costs almost nothing.
 */
export function postInference({ port = DEFAULT_SERVER_PORT, fields, wavBuf, connectTimeoutMs = 300, timeoutMs = 120000 }) {
  const { body, contentType } = multipartBody(fields, wavBuf);
  return new Promise((resolve, reject) => {
    const req = request({
      host: SERVER_HOST,
      port,
      path: "/inference",
      method: "POST",
      agent: false, // one-shot connection: nothing left open to keep the CLI alive
      headers: { "Content-Type": contentType, "Content-Length": body.length },
    });
    const connectTimer = setTimeout(() => req.destroy(new Error("whisper-server: connect timeout")), connectTimeoutMs);
    req.on("socket", (s) => s.once("connect", () => clearTimeout(connectTimer)));
    req.setTimeout(timeoutMs, () => req.destroy(new Error("whisper-server: request timeout")));
    req.on("response", (res) => {
      clearTimeout(connectTimer);
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve(parseInferenceResponse(res.statusCode, Buffer.concat(chunks).toString("utf8")));
        } catch (e) {
          reject(e);
        }
      });
      res.on("error", reject);
    });
    req.on("error", (e) => {
      clearTimeout(connectTimer);
      reject(e);
    });
    req.end(body);
  });
}

// Edge punctuation/symbols around a word ("Jira," → "Jira").
const EDGE_PUNCT = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;

/**
 * whisper-server's per-token probabilities (verbose_json segments[].words, which are
 * really tokens) → words. A token that starts with a space begins a new word; a word's
 * probability is its weakest token. Special tokens ("[_BEG_]") and pure punctuation are
 * dropped. Pure. (D49)
 */
export function wordsFromTokens(tokens = []) {
  const out = [];
  let cur = null;
  const push = () => {
    if (!cur) return;
    const word = cur.word.trim().replace(EDGE_PUNCT, "");
    if (word) out.push({ word, p: Math.round(cur.p * 1000) / 1000 });
  };
  for (const t of tokens) {
    const raw = String((t && t.word) || "");
    if (!raw || raw.trimStart().startsWith("[_")) continue;
    const p = Number(t && t.probability);
    const hasLetters = raw.replace(EDGE_PUNCT, "").trim() !== "";
    if (/^\s/.test(raw) || !cur) {
      push();
      cur = { word: raw, p: 1 };
    } else cur.word += raw; // glued piece: "Ó" + "t" + "imo", or "auto" + "-" + "merge"
    // Punctuation pieces never make a word doubtful.
    if (hasLetters && Number.isFinite(p)) cur.p = Math.min(cur.p, p);
  }
  push();
  return out;
}

/** The words whisper wasn't sure of (probability below `threshold`), in order, deduped. Pure. */
export function doubtfulWords(tokens = [], threshold = 0.5) {
  const seen = new Set();
  return wordsFromTokens(tokens).filter((w) => {
    if (!(w.p < threshold) || seen.has(w.word.toLowerCase())) return false;
    seen.add(w.word.toLowerCase());
    return true;
  });
}
