// Live preview while the dictate key is held (D48). Every `intervalMs` the audio
// recorded so far goes to the small preview whisper-server (127.0.0.1 only, rule 1)
// and the text is shown in a quiet overlay. It's only a preview: the pasted text
// still comes from the full model after release, so a wrong preview costs nothing.
//
// The loop is pure and injectable (no timers or HTTP of its own unless given), so it's
// tested in tests/preview.test.mjs. app/main.js wires it to the mic and the overlay.
import { pcmToWav } from "./mic-buffer.js";
import { cleanTranscript, inferenceFields, postInference } from "./whisper.js";

const BYTES_PER_MS = 32; // s16le, 16 kHz, mono

/** The last `maxMs` of s16le PCM, cut on a sample boundary. Pure. */
export function tailPcm(pcm, maxMs) {
  if (!pcm) return pcm;
  const len = pcm.length - (pcm.length % 2); // whole samples only
  const max = Math.floor(maxMs * BYTES_PER_MS);
  if (len <= max) return pcm.subarray(0, len);
  let from = len - max;
  if (from % 2) from += 1;
  return pcm.subarray(from, len);
}

/**
 * Loudness of s16le PCM as 0..1 for the waveform overlay: RMS in dBFS, mapped so
 * `floorDb` (room noise) is 0 and `topDb` (loud speech) is 1. Pure.
 */
export function pcmLevel(pcm, { floorDb = -55, topDb = -12 } = {}) {
  if (!pcm || pcm.length < 2) return 0;
  const n = pcm.length >> 1;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    sum += v * v;
  }
  const rms = Math.sqrt(sum / n);
  if (rms < 1) return 0;
  const db = 20 * Math.log10(rms / 32768);
  return Math.min(1, Math.max(0, (db - floorDb) / (topDb - floorDb)));
}

/** Text for the overlay: whitespace collapsed, and only its end when it's long. Pure. */
export function previewText(text, maxChars = 220) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length <= maxChars) return t;
  const cut = t.slice(t.length - maxChars);
  const sp = cut.indexOf(" ");
  return "…" + (sp > 0 && sp < 30 ? cut.slice(sp + 1) : cut);
}

/**
 * One preview transcription over HTTP → { text, language }.
 * `language` "auto" lets the small model detect it every round, so the preview follows
 * what is actually being said. Pinning a language the speaker isn't using makes whisper
 * TRANSLATE into it — which is what the preview did before. A detected language outside
 * `allowed` (pt/en) returns text "" so a stray guess never shows.
 */
export async function transcribePreview(pcm, { port, language = "auto", allowed = [], prompt = "", timeoutMs = 5000 }) {
  const auto = language === "auto";
  const fields = inferenceFields({ language, prompt, greedy: true });
  if (auto) fields.response_format = "verbose_json"; // carries detected_language
  const r = await postInference({ port, fields, wavBuf: pcmToWav(pcm), timeoutMs });
  const lang = auto ? r.language : language;
  if (auto && allowed.length && !allowed.includes(lang)) return { text: "", language: lang };
  return { text: cleanTranscript(r.text || ""), language: lang };
}

/**
 * The preview loop. `start(peek)` begins a hold: `peek()` returns the PCM so far.
 * One request at a time; a result that comes back after `stop()` (or from an older
 * hold) is dropped, so the overlay never shows a stale line.
 */
export class PreviewLoop {
  constructor({
    transcribe, // async (pcm) => text | { text, language }
    onText = () => {}, // (text, language) => void — only called with fresh, changed text
    onError = () => {},
    intervalMs = 700,
    minMs = 800, // don't bother before this much audio
    maxMs = 25000, // whisper sees at most 30 s; show the tail of a long dictation
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (t) => clearTimeout(t),
  }) {
    Object.assign(this, { transcribe, onText, onError, intervalMs, minMs, maxMs, setTimer, clearTimer });
    this.gen = 0;
    this.peek = null;
    this.timer = null;
    this.busy = false;
    this.last = "";
  }

  get running() {
    return this.peek !== null;
  }

  start(peek) {
    this.stop();
    this.gen++;
    this.peek = peek;
    this.last = "";
    this.schedule();
  }

  stop() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.peek = null;
    this.gen++;
  }

  schedule() {
    if (!this.peek) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.tick();
    }, this.intervalMs);
  }

  /** One round: send the audio so far, show the answer if it's still current. */
  async tick() {
    if (!this.peek || this.busy) return;
    const gen = this.gen;
    let pcm = null;
    try {
      pcm = this.peek();
    } catch {
      pcm = null;
    }
    if (!pcm || pcm.length < this.minMs * BYTES_PER_MS) return this.schedule();
    this.busy = true;
    try {
      const r = await this.transcribe(tailPcm(pcm, this.maxMs));
      const { text, language = null } = typeof r === "string" ? { text: r } : r || {};
      if (gen === this.gen && text && text !== this.last) {
        this.last = text;
        this.onText(text, language);
      }
    } catch (e) {
      if (gen === this.gen) this.onError(e);
    } finally {
      this.busy = false;
    }
    if (gen === this.gen) this.schedule();
  }
}
