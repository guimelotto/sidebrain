// Read aloud (D57): the reverse of dictation — paste a text, brain speaks it with Kokoro,
// a small local TTS model (models/kokoro-v1.0.onnx), through a tiny server on 127.0.0.1
// (native/tts/server.py, run by `uv`). Text in, audio out, all on this Mac.
//
// This file holds the pure parts (clean, detect language, split into sentences, pick a
// voice — tested in tests/tts.test.mjs), the HTTP client, and the server manager the
// tray and `brain speak` share.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { killProc } from "./proc.js";

export const TTS_HOST = "127.0.0.1";

/**
 * Text as it should be heard: markdown marks, code blocks and URLs out, paragraphs kept
 * (a blank line = a pause). Pure.
 */
export function cleanForSpeech(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, "\n") // code blocks don't read well
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // [text](url) → text
    .replace(/<?https?:\/\/[^\s>)]+>?/g, "link")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "") // headings
    .replace(/^[ \t]*>[ \t]?/gm, "") // quotes
    .replace(/^[ \t]*[-*+•][ \t]+/gm, "") // bullets
    .replace(/^[ \t]*\|?[ \t:|-]+\|[ \t:|-]*$/gm, "") // table rules
    .replace(/\|/g, ", ")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?;:]|$)/g, "$1$2")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const PT_WORDS = new Set("de que não o a os as do da dos das em um uma para com por é são está mais mas como se ao na no nas nos isso esse essa você eu ele ela também já foi muito quando onde porque então".split(" "));
const EN_WORDS = new Set("the and is are of to in that it for on with as was be this you not have at by from or but they we an will would can there their what which if about".split(" "));

/** "pt" or "en", from common words and Portuguese accents. Ties go to `fallback`. Pure. */
export function detectLang(text, fallback = "pt") {
  const words = String(text || "").toLowerCase().match(/\p{L}+/gu) || [];
  let pt = 0;
  let en = 0;
  for (const w of words.slice(0, 600)) {
    if (PT_WORDS.has(w)) pt++;
    if (EN_WORDS.has(w)) en++;
    if (/[ãõçáéíóúâêô]/.test(w)) pt += 0.5;
  }
  if (pt === en) return fallback;
  return pt > en ? "pt" : "en";
}

// Cut `s` (one long sentence) into pieces ≤ max chars, at a comma/semicolon/colon when
// possible, else at a space.
function cutLong(s, max) {
  const out = [];
  let rest = s;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    let at = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "), head.lastIndexOf(": "), head.lastIndexOf(" — "));
    if (at < max * 0.4) at = head.lastIndexOf(" ");
    if (at <= 0) at = max - 1;
    out.push(rest.slice(0, at + 1).trim());
    rest = rest.slice(at + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Text → chunks to synthesize one by one (play one while the next is made). Sentences,
 * never longer than `maxChars`; the first one kept short (`firstMax`) so the voice starts
 * fast. Each chunk: { text, para } — `para` true when it starts a new paragraph. Pure.
 */
export function splitForSpeech(text, { maxChars = 260, firstMax = 110 } = {}) {
  const chunks = [];
  const paras = cleanForSpeech(text).split(/\n+/).map((p) => p.trim()).filter(Boolean);
  for (const p of paras) {
    const sentences = p.match(/[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)/g) || [p];
    let first = true;
    for (const raw of sentences) {
      const s = raw.trim();
      if (!/[\p{L}\p{N}]/u.test(s)) {
        if (s && chunks.length) chunks[chunks.length - 1].text += s; // stray punctuation
        continue;
      }
      const max = chunks.length === 0 ? firstMax : maxChars;
      const pieces = cutLong(s, max);
      if (chunks.length === 0 && pieces.length > 1) pieces.splice(1, pieces.length - 1, ...cutLong(pieces.slice(1).join(" "), maxChars));
      for (const piece of pieces) {
        chunks.push({ text: piece, para: first });
        first = false;
      }
    }
  }
  return chunks;
}

/**
 * Engine + voice + language code for "pt" / "en". A language with a voice clone (D58,
 * `clone` = the languages whose reference files exist) uses Qwen3-TTS in the owner's
 * voice; the rest use a Kokoro preset voice. Pure.
 */
export function voiceFor(lang, cfg = {}, clone = []) {
  const l = lang === "en" ? "en" : "pt";
  if (clone.includes(l)) return { engine: "qwen", voice: "clone", lang: l };
  const voices = { pt: "pf_dora", en: "af_heart", ...(cfg.voices || {}) };
  const codes = { pt: "pt-br", en: "en-us" };
  return { engine: "kokoro", voice: voices[l], lang: codes[l] };
}

/**
 * Saved read-aloud choices (data/tts.json): `speed` (1, 1.25, 1.5, 2) and `ptVoice` —
 * "own" (the owner's cloned voice, D58) or "kokoro" (the Kokoro preset voice). The tray
 * menu switches the voice (D59). A missing or broken file → the defaults.
 */
export function readTtsPrefs(file) {
  let p = {};
  try {
    p = JSON.parse(readFileSync(file, "utf8")) || {};
  } catch {
    /* no saved choice */
  }
  return { speed: [1, 1.25, 1.5, 2].includes(p.speed) ? p.speed : 1, ptVoice: p.ptVoice === "kokoro" ? "kokoro" : "own" };
}

/** Merge `patch` into the saved choices. Returns the new prefs. */
export function saveTtsPrefs(file, patch) {
  const next = { ...readTtsPrefs(file), ...patch };
  writeFileSync(file, JSON.stringify(next) + "\n");
  return next;
}

/** GET / → true when the server answers 200 (it listens only once the model is loaded). */
export function probeTts(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const req = request({ host: TTS_HOST, port, path: "/", method: "GET", agent: false });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

/** One chunk → WAV Buffer (24 kHz mono s16le). */
export function synthesize(text, { port, engine = "kokoro", voice, lang, speed = 1, timeoutMs = 120000 }) {
  const body = Buffer.from(JSON.stringify({ text, engine, voice, lang, speed }));
  return new Promise((resolve, reject) => {
    const req = request(
      { host: TTS_HOST, port, path: "/tts", method: "POST", agent: false, headers: { "Content-Type": "application/json", "Content-Length": body.length } },
      (res) => {
        const parts = [];
        res.on("data", (d) => parts.push(d));
        res.on("end", () => {
          const buf = Buffer.concat(parts);
          if (res.statusCode === 200) resolve(buf);
          else reject(new Error(`tts ${res.statusCode}: ${buf.toString().slice(0, 200)}`));
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("tts timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

/** Join WAVs from synthesize() (same format) into one, with `gapMs` of silence between. Pure. */
export function joinWavs(wavs, { gapMs = 0 } = {}) {
  if (!wavs.length) return Buffer.alloc(0);
  const head = Buffer.from(wavs[0].subarray(0, 44));
  const rate = head.readUInt32LE(24);
  const gap = Buffer.alloc(Math.round((rate * gapMs) / 1000) * 2);
  const pcm = [];
  wavs.forEach((w, i) => {
    if (i) pcm.push(gap);
    pcm.push(w.subarray(44));
  });
  const data = Buffer.concat(pcm);
  head.writeUInt32LE(36 + data.length, 4);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/**
 * The Kokoro server, started on demand (`ensure()`) and stopped after `idleMs` without
 * use, so its ~400 MB only sit in memory while you listen. Spawned through `uv`, which
 * builds the Python env from the script header on first run.
 */
export class TtsServer {
  constructor({ uv = "uv", script, model, voices, clone = null, preloadClone = true, port = 8180, idleMs = 10 * 60000, log = () => {}, startTimeoutMs = 300000 } = {}) {
    // clone: { lang: "pt", audio, text, model } — the owner's voice for that language (D58)
    // preloadClone: load it as soon as the server starts (off when Kokoro is chosen, D59)
    Object.assign(this, { uv, script, model, voices, clone, preloadClone, port, idleMs, log, startTimeoutMs });
    this.child = null;
    this.starting = null;
    this.idleTimer = null;
    this.killOnExit = () => killProc(this.child, "SIGKILL");
  }

  /** Languages spoken in the owner's cloned voice (its reference files exist). */
  get cloneLangs() {
    const c = this.clone;
    return c && existsSync(c.audio) && existsSync(c.text) ? [c.lang] : [];
  }

  /** Model files present? (No → the read-aloud menu item says so.) */
  get installed() {
    return existsSync(this.model) && existsSync(this.voices) && existsSync(this.script);
  }

  /** Start if needed; resolves once it answers. Each call pushes the idle stop back. */
  async ensure() {
    this.touch();
    if (this.child && (await probeTts(this.port))) return;
    if (!this.starting) this.starting = this.start().finally(() => (this.starting = null));
    return this.starting;
  }

  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.child) this.log("tts server: idle — stopping");
      this.stop();
    }, this.idleMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  async start() {
    if (await probeTts(this.port)) {
      this.log(`tts server: something already answers on ${TTS_HOST}:${this.port} — using it`);
      return;
    }
    const t0 = Date.now();
    const args = ["run", "--quiet", "--script", this.script, "--model", this.model, "--voices", this.voices, "--port", String(this.port)];
    if (this.cloneLangs.length) args.push("--clone-audio", this.clone.audio, "--clone-text", this.clone.text, "--qwen-model", this.clone.model);
    if (this.cloneLangs.length && this.preloadClone) args.push("--preload-clone");
    const child = spawn(this.uv, args, { stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-800)));
    const failed = new Promise((_, reject) => {
      child.on("error", (e) => reject(new Error(e.code === "ENOENT" ? `${this.uv} not found — install uv (brew install uv)` : e.message)));
      child.on("close", (code) => {
        if (this.child === child) this.child = null;
        reject(new Error(`tts server exited (${code})${stderr ? ": " + stderr.trim().split("\n").pop() : ""}`));
      });
    });
    failed.catch(() => {});
    process.removeListener("exit", this.killOnExit);
    process.once("exit", this.killOnExit);
    const ready = (async () => {
      while (Date.now() - t0 < this.startTimeoutMs) {
        if (this.child !== child) return false;
        if (await probeTts(this.port)) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    })();
    const ok = await Promise.race([ready, failed]);
    if (!ok) {
      killProc(child, "SIGKILL");
      throw new Error(`tts server not ready after ${this.startTimeoutMs} ms`);
    }
    this.log(`tts server: ready on ${TTS_HOST}:${this.port} (${Date.now() - t0}ms)`);
  }

  stop() {
    clearTimeout(this.idleTimer);
    process.removeListener("exit", this.killOnExit);
    const child = this.child;
    this.child = null;
    killProc(child, "SIGTERM");
  }
}

/** The TtsServer for this install (config.tts, paths under the project root). */
export async function createTtsServer(opts = {}) {
  const { config, ROOT } = await import("./config.js");
  const { join } = await import("node:path");
  const t = config.tts || {};
  return new TtsServer({
    uv: t.uv || "uv",
    script: join(ROOT, t.script || "native/tts/server.py"),
    model: join(ROOT, t.model || "models/kokoro-v1.0.onnx"),
    voices: join(ROOT, t.voicesFile || "models/voices-v1.0.bin"),
    clone: t.clone
      ? {
          lang: t.clone.lang || "pt",
          audio: join(ROOT, t.clone.audio || "models/voice-pt.wav"),
          text: join(ROOT, t.clone.text || "models/voice-pt.txt"),
          model: t.clone.model || "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit",
        }
      : null,
    port: t.port || 8180,
    idleMs: (t.idleMinutes ?? 10) * 60000,
    ...opts,
  });
}
