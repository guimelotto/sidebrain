import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config, ROOT } from "./config.js";
import { PcmRing, pcmToWav } from "./mic-buffer.js";
import { killProc } from "./proc.js";
import { parseAudioDevices, specToName } from "./mic-devices.js";
import {
  DEFAULT_SERVER_PORT,
  chooseLanguage,
  cleanTranscript,
  cliArgs,
  dropRepeats,
  frameRms,
  inferenceFields,
  isWhisperWav,
  parseCliDetection,
  parseWhisperJson,
  planChunks,
  postInference,
  vadArgs,
  doubtfulWords,
} from "./whisper.js";
import { WhisperServer } from "./whisper-server.js";

const WHISPER_BIN = config.whisper.bin; // "whisper-cli"
// Core Audio capture helper (native/systap, D35/D36/D38) — system audio, or a mic with --mic.
export const SYSTAP_BIN = resolve(ROOT, (config.meeting && config.meeting.systapBin) || "native/build/systap");
const WHISPER_MODEL = resolve(ROOT, config.whisper.model);

/** List avfoundation capture devices (so the user can find their mic index). */
export function listDevices() {
  const r = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""],
    { encoding: "utf8" },
  );
  // ffmpeg prints the device list to stderr.
  return r.stderr || r.stdout || "";
}

/**
 * Connected audio input names, without blocking (the tray polls this while it runs,
 * so it must not freeze the hotkey loop the way spawnSync would).
 *
 * Resolves `null` — "unknown", NOT "no mics" — when the listing times out or
 * fails. When macOS Core Audio wedges, `-list_devices` hangs forever (seen
 * 2026-09-30); treating that as an empty list closed a working mic stream and
 * left the app saying "no microphone connected" (D34). One listing at a time:
 * a call while one is running shares its result, so hung listers can't pile up,
 * and a timed-out one is SIGKILLed (a process stuck in Core Audio ignores SIGTERM).
 */
let listing = null;
export function listAudioDevices({ bin = "ffmpeg", timeoutMs = 5000 } = {}) {
  if (listing) return listing;
  listing = new Promise((resolve) => {
    execFile(
      bin,
      ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""],
      { timeout: timeoutMs, killSignal: "SIGKILL" },
      (err, stdout, stderr) => {
        // ffmpeg exits non-zero here by design (no input); the list is on stderr.
        // Only a kill (timeout) or a failed spawn means we don't know.
        if (err && (err.killed || err.signal || err.code === "ENOENT")) return resolve(null);
        resolve(parseAudioDevices(`${stderr || ""}${stdout || ""}`));
      },
    );
  }).finally(() => {
    listing = null;
  });
  return listing;
}

/**
 * Record from a mic to a 16 kHz mono WAV via ffmpeg/avfoundation.
 * Resolves when the user presses Enter (ffmpeg is asked to stop gracefully).
 * `device` is an avfoundation spec: ":0" = first audio input (no video).
 */
/**
 * Start recording from a mic to a 16 kHz mono WAV via ffmpeg/avfoundation.
 * Returns a controller: `stop()` finalizes the file and resolves with its path;
 * `done` rejects if ffmpeg dies on its own (bad device, etc.). Used by both the
 * CLI (stop on Enter) and the menubar app (stop on key release).
 */
export function startRecording(wavPath, { device = ":0" } = {}) {
  const ff = spawn(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error",
      "-f", "avfoundation", "-i", device,
      "-ar", "16000", "-ac", "1",
      "-y", wavPath,
    ],
    { stdio: ["pipe", "ignore", "ignore"] },
  );

  let stopped = false;
  let settle;
  const done = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });

  ff.on("error", (e) =>
    settle.reject(
      new Error(`ffmpeg failed to start (${e.message}). List inputs with: brain capture --list-devices`),
    ),
  );
  ff.on("close", (code) => {
    if (!stopped && code !== 0) {
      settle.reject(
        new Error(`ffmpeg exited ${code} — wrong --device? List inputs with: brain capture --list-devices`),
      );
    } else {
      settle.resolve(wavPath);
    }
  });

  return {
    done,
    stop() {
      if (!stopped) {
        stopped = true;
        try {
          ff.stdin.write("q"); // graceful stop — flushes the WAV header
        } catch {
          killProc(ff, "SIGINT");
        }
      }
      return done;
    },
  };
}

/**
 * Always-open mic for the menubar app (D26). One ffmpeg streams raw 16 kHz mono PCM
 * into a PcmRing that keeps the last `preRollMs`; `record()` starts a capture seeded
 * with that pre-roll, so a dictation starts before the key press instead of ~0.3–3 s
 * after it (the time a fresh ffmpeg takes to open the mic). Audio stays in memory
 * and ages out; a WAV is only written when a capture stops.
 *
 * Source (D38): `systap --mic <name>` → ffmpeg (f32 → 16 kHz mono s16). Not ffmpeg's own
 * avfoundation input: it keeps only the latest audio buffer and loses ~10% of the mic in
 * 10.7 ms holes (D36), which costs dictation syllables and short words. If systap can't
 * run (not built, device unknown to Core Audio, no audio within `openTimeoutMs`), the mic
 * falls back to avfoundation for this device, so dictation never stops working.
 *
 * Self-healing: if the stream exits (mic unplugged, sleep) or goes silent for `stallMs`
 * (no bytes at all — a real mic sends bytes even in silence), it is restarted. While
 * it's down, `ready` is false and the caller falls back to startRecording().
 */
export class LiveMic {
  constructor({
    device = ":0",
    preRollMs = 1000,
    tailMs = 300,
    stallMs = 3000,
    log = () => {},
    onExit = () => {},
    systapBin = SYSTAP_BIN,
    ffmpegBin = "ffmpeg",
    openTimeoutMs = 5000,
  } = {}) {
    this.device = device;
    this.systapBin = systapBin;
    this.ffmpegBin = ffmpegBin;
    this.openTimeoutMs = openTimeoutMs;
    this.useSystap = Boolean(systapBin); // false after systap failed for this device
    this.src = null; // systap process feeding this.ff (null on the avfoundation path)
    this.openTimer = null;
    this.onExit = onExit; // ffmpeg exited on its own (unplugged mic?) — caller may switch device
    this.tailMs = tailMs; // keep recording this long after release (audio still in the pipe)
    this.stallMs = stallMs;
    this.log = log;
    this.ring = new PcmRing({ preRollMs });
    this.ff = null;
    this.lastDataAt = 0;
    this.closed = false;
    this.pending = null; // capture in its tail window: { finish }
    this.restartTimer = null;
    this.stallTimer = null;
    this.failures = 0;
  }

  /** Stream is up and has delivered audio recently. */
  get ready() {
    return Boolean(this.ff) && this.lastDataAt > 0 && Date.now() - this.lastDataAt < this.stallMs;
  }

  /** Switch to another avfoundation device spec (":Name") and reopen the stream. */
  setDevice(device) {
    if (device === this.device) return;
    this.device = device;
    this.failures = 0;
    this.useSystap = Boolean(this.systapBin); // a new device gets a fresh try
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.restart();
  }

  start() {
    // this.src too: on the systap path ff only exists once the header arrives, and a second
    // start() in that gap opened a second stream into the same ring (2× audio).
    if (this.closed || this.ff || this.src || !this.device) return;
    this.ring.reset();
    this.lastDataAt = 0;
    if (this.useSystap) this.startSystap();
    else this.attach(this.spawnFfmpeg(["-f", "avfoundation", "-i", this.device]), "avfoundation");
    clearInterval(this.stallTimer);
    this.stallTimer = setInterval(() => this.checkStall(), this.stallMs);
  }

  spawnFfmpeg(input, stdin = "ignore") {
    return spawn(
      this.ffmpegBin,
      ["-hide_banner", "-loglevel", "error", ...input, "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"],
      { stdio: [stdin, "pipe", "pipe"] },
    );
  }

  // systap prints its format as one JSON line on stderr before any audio; the converter
  // ffmpeg is spawned once that's known.
  startSystap() {
    const src = spawn(this.systapBin, ["--mic", specToName(this.device)], { stdio: ["ignore", "pipe", "pipe"] });
    this.src = src;
    let err = "";
    let header = null;
    const giveUp = (why) => {
      if (this.src !== src || this.closed) return;
      this.log(`live mic: systap unavailable (${why}) — using ffmpeg avfoundation for ${this.device}`);
      this.useSystap = false;
      this.restart({ retrySystap: false });
    };
    src.on("error", (e) => giveUp(e.message));
    src.stderr.on("data", (d) => {
      err = (err + d).slice(-500);
      if (header || !err.includes("\n")) return;
      try {
        header = JSON.parse(err.split("\n")[0]);
      } catch {
        return giveUp(err.trim());
      }
      const ff = this.spawnFfmpeg(
        ["-f", "f32le", "-ar", String(header.rate), "-ac", String(header.channels), "-i", "pipe:0"],
        "pipe",
      );
      src.stdout.pipe(ff.stdin);
      ff.stdin.on("error", () => {});
      this.attach(ff, `systap ${header.rate} Hz × ${header.channels}`);
    });
    src.on("close", (code, signal) => {
      if (this.src !== src || this.closed) return;
      if (this.lastDataAt === 0) return giveUp(err.trim() || `exited ${code ?? signal}`);
      // Mid-stream exit (unplugged): the converter ends with it and its close restarts.
    });
    clearTimeout(this.openTimer);
    this.openTimer = setTimeout(() => {
      if (this.src === src && this.lastDataAt === 0) giveUp(`no audio within ${this.openTimeoutMs}ms`);
    }, this.openTimeoutMs);
  }

  attach(ff, via) {
    this.ff = ff;
    let stderr = "";
    ff.stderr.on("data", (d) => (stderr = (stderr + d).slice(-500)));
    ff.stdout.on("data", (chunk) => {
      this.lastDataAt = Date.now();
      this.failures = 0;
      this.ring.write(chunk);
    });
    ff.on("error", (e) => this.log("live mic: ffmpeg failed to start: " + e.message));
    ff.on("close", (code, signal) => {
      if (this.ff !== ff) return;
      this.ff = null;
      this.killSrc();
      if (this.closed) return;
      this.log(`live mic: stream exited (${code ?? signal})${stderr ? " — " + stderr.trim() : ""}`);
      this.scheduleRestart();
      this.onExit();
    });
    this.log(`live mic: streaming from ${this.device} (${via})`);
  }

  killSrc() {
    clearTimeout(this.openTimer);
    const src = this.src;
    this.src = null;
    killProc(src, "SIGKILL");
  }

  // Backoff 1 s, 2 s, 4 s … capped at 30 s, so an unplugged mic doesn't spin.
  scheduleRestart() {
    if (this.closed || this.restartTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** this.failures++);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, delay);
  }

  checkStall() {
    if (!this.ff || this.lastDataAt === 0) return; // still opening; close/error handle a dead start
    if (Date.now() - this.lastDataAt >= this.stallMs) {
      this.log(`live mic: no audio for ${this.stallMs}ms — restarting`);
      this.restart();
    }
  }

  /** Kill and reopen the stream (stall, wake from sleep). */
  restart({ retrySystap = true } = {}) {
    // A fallback is for this attempt only: one slow open near sleep kept a lossy
    // avfoundation stream for 44 h. Each restart gives systap another try.
    if (retrySystap) this.useSystap = Boolean(this.systapBin);
    const ff = this.ff;
    this.ff = null;
    killProc(ff, "SIGKILL");
    this.killSrc();
    this.start();
  }

  // Close a capture still in its tail window right now, so a new press never
  // overlaps it (the PcmRing then starts the new pre-roll where this one ended).
  flushPending() {
    if (this.pending) this.pending.finish();
  }

  /**
   * Start a capture (pre-roll included). Same controller shape as startRecording():
   * `stop()` resolves with the WAV path; `cancel()` drops it without writing.
   */
  record(wavPath) {
    this.flushPending();
    this.ring.begin();
    let settled = null;
    const self = this;
    const done = new Promise((resolve, reject) => {
      settled = { resolve, reject };
    });
    let stopping = false;
    return {
      done,
      /** PCM recorded so far (s16le 16 kHz mono), for the live preview (D48). */
      peek() {
        return stopping ? null : self.ring.peek();
      },
      /** The newest `ms` of audio, for the waveform overlay. Cheap: no full copy. */
      tail(ms) {
        return stopping ? null : self.ring.tail(ms);
      },
      stop() {
        if (stopping) return done;
        stopping = true;
        const pending = {
          finish() {
            clearTimeout(pending.timer);
            if (self.pending === pending) self.pending = null;
            const pcm = self.ring.end() || Buffer.alloc(0);
            try {
              writeFileSync(wavPath, pcmToWav(pcm));
              settled.resolve(wavPath);
            } catch (e) {
              settled.reject(e);
            }
          },
        };
        pending.timer = setTimeout(() => pending.finish(), self.tailMs);
        self.pending = pending;
        return done;
      },
      cancel() {
        if (stopping) return;
        stopping = true;
        self.ring.cancel();
        settled.resolve(null);
      },
    };
  }

  close() {
    this.closed = true;
    this.flushPending();
    clearTimeout(this.restartTimer);
    clearInterval(this.stallTimer);
    const ff = this.ff;
    this.ff = null;
    killProc(ff, "SIGKILL");
    this.killSrc();
  }
}

/** CLI recording: record until the user presses Enter, then stop and return the path. */
export function recordMic(wavPath, { device = ":0" } = {}) {
  const rec = startRecording(wavPath, { device });
  console.log("● recording… press Enter to stop.");
  process.stdin.resume();
  return new Promise((resolveP, reject) => {
    process.stdin.once("data", () => {
      process.stdin.pause();
      rec.stop().then(resolveP, reject);
    });
    rec.done.catch(reject); // ffmpeg died before Enter
  });
}

const whisperCfg = config.whisper || {};
const VAD_MODEL = resolve(ROOT, whisperCfg.vadModel || "models/ggml-silero-v6.2.0.bin");
const SERVER_PORT = whisperCfg.serverPort ?? DEFAULT_SERVER_PORT;

/** VAD flags for both whisper-cli and whisper-server — none if disabled or the model is missing (D28). */
export function whisperVadArgs() {
  return vadArgs({ vad: whisperCfg.vad ?? true, vadModel: VAD_MODEL, vadModelExists: existsSync(VAD_MODEL) });
}

/** The warm server the tray owns (D28): same model, port, and VAD as transcribe() expects. */
export function createWhisperServer(opts = {}) {
  return new WhisperServer({
    bin: whisperCfg.serverBin || "whisper-server",
    model: WHISPER_MODEL,
    port: SERVER_PORT,
    vad: whisperVadArgs(),
    ...opts,
  });
}

/**
 * The live-preview server (D48): a second, small model on its own port, greedy decoding,
 * so the text shown while the key is held never queues behind (or slows) the final
 * transcription. null when preview is off or its model is missing.
 */
export function createPreviewServer(opts = {}) {
  const p = whisperCfg.preview || {};
  if (p.enabled === false) return null;
  const model = resolve(ROOT, p.model || "models/ggml-small-q5_1.bin");
  if (!existsSync(model)) return null;
  return new WhisperServer({
    bin: whisperCfg.serverBin || "whisper-server",
    model,
    port: p.port ?? DEFAULT_SERVER_PORT + 1,
    vad: whisperVadArgs(),
    decode: { beamSize: 1, bestOf: 1 },
    ...opts,
  });
}

/** Async whisper-cli run (meetings: minutes of audio must not block the event loop). */
function runCliAsync(args) {
  return new Promise((resolveP, reject) => {
    const w = spawn(WHISPER_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    w.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
    w.on("error", (e) => reject(new Error(`${WHISPER_BIN} failed: ${e.message}`)));
    w.on("close", (code) =>
      code === 0 ? resolveP({ stderr }) : reject(new Error(`${WHISPER_BIN} exited ${code}: ${stderr.slice(-300)}`)),
    );
  });
}

function runCli(args) {
  const w = spawnSync(WHISPER_BIN, args, { encoding: "utf8" });
  if (w.error || w.status !== 0) {
    throw new Error(`${WHISPER_BIN} failed: ${(w.error && w.error.message) || w.stderr || w.stdout || w.status}`);
  }
  return w;
}

/**
 * Transcribe an audio file locally with whisper.cpp → { text, language, detected, via }.
 *
 * Tries the warm whisper-server first (D28) and falls back to whisper-cli when it isn't
 * reachable, so the CLI still works standalone. The audio only ever goes to 127.0.0.1.
 *
 * `language` is a whisper code ("pt", "en", …) or "auto". The transcription is ALWAYS
 * pinned to one language — a free `-l auto` run flips on pt↔en code-switching (D23).
 * "auto" first detects, clamps the answer to `languages` (config.dictate.languages),
 * then transcribes pinned to that (D29). `language` in the result is the one used;
 * `detected` is whisper's raw answer (may be outside the list, null if not detected).
 *
 * `prompt` is whisper's initial prompt (defaults to config.whisper.prompt): it biases
 * the RAW transcription toward your vocabulary/spelling. It's a context seed, not an
 * instruction — it can't rewrite tone (that's the cloud refine pass).
 */
export async function transcribe(
  audioPath,
  {
    language = "auto",
    prompt = whisperCfg.prompt || "",
    languages = (config.dictate && config.dictate.languages) || [],
    server = whisperCfg.server ?? true,
    log = () => {},
  } = {},
) {
  if (!existsSync(WHISPER_MODEL)) {
    throw new Error(`Whisper model not found at ${WHISPER_MODEL}. See docs/INSTALL.md step 5.`);
  }
  const tmp = mkdtempSync(join(tmpdir(), "brain-stt-"));
  try {
    // The tray's recordings are already 16 kHz mono s16 — skip the ffmpeg pass for those.
    let wav = audioPath;
    let wavBuf = readFileSync(audioPath);
    if (!isWhisperWav(wavBuf)) {
      wav = join(tmp, "audio.wav");
      const conv = spawnSync(
        "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-y", "-i", audioPath, "-ar", "16000", "-ac", "1", wav],
        { encoding: "utf8" },
      );
      if (conv.status !== 0) {
        throw new Error(`ffmpeg conversion failed: ${conv.stderr || conv.status}`);
      }
      wavBuf = readFileSync(wav);
    }

    let useServer = Boolean(server);
    const viaServer = async (fields) => {
      if (!useServer) return null;
      try {
        return await postInference({ port: SERVER_PORT, fields, wavBuf });
      } catch (e) {
        useServer = false; // down or failing — the rest of this call goes straight to the CLI
        if (e.code !== "ECONNREFUSED") log(`whisper server unavailable (${e.message}) — using whisper-cli\n`);
        return null;
      }
    };
    const vad = whisperVadArgs();

    let detected = null;
    let lang = language;
    if (language === "auto") {
      const d = await viaServer(inferenceFields({ detect: true }));
      let probabilities = null;
      if (d) {
        detected = d.language;
        // Off-list answer (e.g. Galician for Portuguese): ask again with probabilities,
        // so the clamp can pick the most likely allowed language rather than the first.
        if (detected && languages.length && !languages.includes(detected)) {
          const p = await viaServer(inferenceFields({ detect: true, probabilities: true }));
          probabilities = p && p.probabilities;
        }
      } else {
        try {
          const hit = parseCliDetection(runCli(cliArgs({ model: WHISPER_MODEL, wav, detect: true, vad })).stderr);
          detected = hit && hit.language;
        } catch (e) {
          log(`language detection failed (${e.message.split("\n")[0]}) — using ${languages[0] || "en"}\n`);
        }
      }
      lang = chooseLanguage({ detected, probabilities, allowed: languages });
    }

    const r = await viaServer(inferenceFields({ language: lang, prompt, words: true }));
    if (r) {
      // Words whisper wasn't sure of (D49) — server only; whisper-cli gives none.
      const doubts = doubtfulWords(r.tokens || [], (config.dictate && config.dictate.doubtThreshold) ?? 0.5);
      return { text: r.text, language: lang, detected, via: "server", doubts };
    }

    const prefix = join(tmp, "out");
    const w = runCli(cliArgs({ model: WHISPER_MODEL, wav, language: lang, prefix, prompt, vad }));
    const txtPath = `${prefix}.txt`;
    const text = existsSync(txtPath) ? readFileSync(txtPath, "utf8") : w.stdout || "";
    return { text: cleanTranscript(text), language: lang, detected, via: "cli", doubts: [] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Transcribe a long recording (a meeting track) into timestamped segments →
 * { segments: [{ start, end, text, language }], language, chunks, via }.
 *
 * The track is cut into ≤ 30 s chunks at pauses (planChunks), and each chunk is
 * detected → clamped to `languages` → transcribed pinned (D29) on its own, so a call
 * that switches pt↔en is transcribed in the right language throughout, and a bad
 * stretch can't snowball into a whisper loop across the whole file (D36). Uses the warm
 * server when it's up (between dictations — a dictation waits one chunk at most),
 * else whisper-cli per chunk. `language` = the one spoken most. Times are ms.
 */
export async function transcribeSegments(
  audioPath,
  {
    languages = (config.dictate && config.dictate.languages) || [],
    server = whisperCfg.server ?? true,
    log = () => {},
  } = {},
) {
  if (!existsSync(WHISPER_MODEL)) {
    throw new Error(`Whisper model not found at ${WHISPER_MODEL}. See docs/INSTALL.md step 5.`);
  }
  const tmp = mkdtempSync(join(tmpdir(), "brain-stt-"));
  try {
    let buf = readFileSync(audioPath);
    if (!isWhisperWav(buf)) {
      const wav = join(tmp, "audio.wav");
      const conv = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", audioPath, "-ar", "16000", "-ac", "1", wav], {
        encoding: "utf8",
      });
      if (conv.status !== 0) throw new Error(`ffmpeg conversion failed: ${conv.stderr || conv.status}`);
      buf = readFileSync(wav);
    }
    const pcm = buf.subarray(44); // our WAVs (and ffmpeg's) have the 44-byte header
    const chunks = planChunks(frameRms(pcm));
    const vad = whisperVadArgs();
    let useServer = Boolean(server);
    const viaServer = async (fields, wavBuf) => {
      if (!useServer) return null;
      try {
        return await postInference({ port: SERVER_PORT, fields, wavBuf });
      } catch (e) {
        useServer = false;
        log(`whisper server unavailable (${e.message}) — using whisper-cli per chunk\n`);
        return null;
      }
    };

    const segments = [];
    const spoken = {};
    for (const [i, c] of chunks.entries()) {
      if (i && i % 10 === 0) log(`  chunk ${i}/${chunks.length}\n`);
      const wavBuf = pcmToWav(pcm.subarray(c.start * 32, c.end * 32));
      let detected = null;
      let probabilities = null;
      const d = await viaServer(inferenceFields({ detect: true, probabilities: true }), wavBuf);
      let wav = null;
      if (d) {
        detected = d.language;
        probabilities = d.probabilities;
      } else {
        wav = join(tmp, `chunk-${i}.wav`);
        writeFileSync(wav, wavBuf);
        try {
          const hit = parseCliDetection((await runCliAsync(cliArgs({ model: WHISPER_MODEL, wav, detect: true, vad }))).stderr);
          detected = hit && hit.language;
        } catch {
          /* undetected → first allowed language */
        }
      }
      const lang = chooseLanguage({ detected, probabilities, allowed: languages });

      let segs;
      const r = !wav && (await viaServer(inferenceFields({ language: lang, timestamps: true }), wavBuf));
      if (r) segs = r.segments;
      else {
        if (!wav) {
          wav = join(tmp, `chunk-${i}.wav`);
          writeFileSync(wav, wavBuf);
        }
        const prefix = join(tmp, `chunk-${i}`);
        await runCliAsync(cliArgs({ model: WHISPER_MODEL, wav, language: lang, prefix, vad, json: true }));
        segs = existsSync(`${prefix}.json`) ? parseWhisperJson(readFileSync(`${prefix}.json`, "utf8")) : [];
      }
      for (const sg of segs) {
        segments.push({ start: c.start + sg.start, end: c.start + sg.end, text: sg.text, language: lang });
        spoken[lang] = (spoken[lang] || 0) + sg.text.length;
      }
    }
    const language = Object.entries(spoken).sort((a, b) => b[1] - a[1])[0]?.[0] || languages[0] || "en";
    return { segments: dropRepeats(segments), language, chunks: chunks.length, via: useServer ? "server" : "cli" };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
