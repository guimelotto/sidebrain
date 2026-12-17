import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { pcmToWav } from "./mic-buffer.js";
import { specToName } from "./mic-devices.js";
import { killProc } from "./proc.js";

// Meeting recorder (D35): two tracks, written side by side into one meeting folder.
//   me.wav     — the mic (`systap --mic <name>`), i.e. the owner's voice
//   others.wav — the Mac's system audio (`systap`, a Core Audio process tap),
//                i.e. everyone else on the call
// Two tracks = "who spoke" for free: no diarization model.
//
// Both come from native/build/systap as f32 PCM, go through ffmpeg to raw 16 kHz mono
// s16, and are written straight to WAV. Not ffmpeg's avfoundation for the mic: it drops
// ~10% of the audio in 10.7 ms holes, which also made the mic track drift minutes behind
// the call over half an hour (D36). Each track starts with silence padding equal to how
// late its first audio arrived after t0, so both files share one timeline.

export const TRACK_FILES = { me: "me.wav", others: "others.wav" };
const BYTES_PER_MS = 32; // 16 kHz × 2 bytes, mono

/** Bytes of silence for `ms`, rounded to whole samples. */
export function padBytes(ms) {
  return Math.max(0, Math.round(ms * 16)) * 2;
}

/** One growing WAV: header first (sizes 0), PCM appended, sizes patched on close. */
export class WavTrack {
  constructor(path, t0) {
    this.path = path;
    this.t0 = t0;
    this.bytes = 0;
    this.firstAt = null;
    this.fd = openSync(path, "w");
    writeSync(this.fd, pcmToWav(Buffer.alloc(0)));
  }

  write(chunk, now = Date.now()) {
    if (this.fd == null) return;
    if (this.firstAt == null) {
      this.firstAt = now;
      const pad = padBytes(now - this.t0);
      if (pad) this.append(Buffer.alloc(pad));
    }
    this.append(chunk);
  }

  append(buf) {
    writeSync(this.fd, buf);
    this.bytes += buf.length;
  }

  get durationMs() {
    return this.bytes / BYTES_PER_MS;
  }

  close() {
    if (this.fd == null) return;
    const sizes = Buffer.alloc(4);
    sizes.writeUInt32LE(36 + this.bytes);
    writeSync(this.fd, sizes, 0, 4, 4);
    sizes.writeUInt32LE(this.bytes);
    writeSync(this.fd, sizes, 0, 4, 40);
    closeSync(this.fd);
    this.fd = null;
  }
}

/** Read systap's first stderr line ({"rate":48000,"channels":2,...}); null if it isn't one. */
export function parseTapHeader(line) {
  try {
    const h = JSON.parse(line);
    return h && h.rate > 0 && h.channels > 0 ? h : null;
  } catch {
    return null;
  }
}

const S16_OUT = ["-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"];

export class MeetingRecorder {
  /**
   * dir      — the meeting folder (created)
   * device   — avfoundation mic spec (":USB Desk Mic")
   * onTrackEnd(name, reason) — a track's process died on its own mid-meeting
   */
  constructor({
    dir,
    device,
    systapBin,
    ffmpegBin = "ffmpeg",
    headerTimeoutMs = 5000,
    log = () => {},
    onTrackEnd = () => {},
  }) {
    Object.assign(this, { dir, device, systapBin, ffmpegBin, headerTimeoutMs, log, onTrackEnd });
    this.procs = [];
    this.tracks = {};
    this.endedEarly = {}; // track → why its process died mid-meeting
    this.stopping = false;
    this.startedAt = null;
  }

  /**
   * Start both systap sources (system audio + mic). Rejects, leaving nothing running, if
   * either never reports its format — for the system tap that's almost always the
   * missing "System Audio Recording" permission, which makes Core Audio wait forever
   * instead of failing.
   */
  async start() {
    mkdirSync(this.dir, { recursive: true });
    const sources = {
      others: spawn(this.systapBin, [], { stdio: ["ignore", "pipe", "pipe"] }),
      me: spawn(this.systapBin, ["--mic", specToName(this.device)], { stdio: ["ignore", "pipe", "pipe"] }),
    };
    this.procs.push(sources.others, sources.me);
    let headers;
    try {
      const [others, me] = await Promise.all([this.waitHeader(sources.others), this.waitHeader(sources.me)]);
      headers = { others, me };
    } catch (e) {
      for (const p of this.procs) killProc(p, "SIGKILL");
      this.procs = [];
      throw e;
    }

    const t0 = Date.now();
    this.startedAt = new Date(t0);
    for (const name of ["others", "me"]) {
      this.tracks[name] = new WavTrack(join(this.dir, TRACK_FILES[name]), t0);
      const h = headers[name];
      const ff = this.ffmpeg(name, ["-f", "f32le", "-ar", String(h.rate), "-ac", String(h.channels), "-i", "pipe:0"]);
      sources[name].stdout.pipe(ff.stdin);
      ff.stdin.on("error", () => {}); // ffmpeg gone — its close handler reports it
      this.watch(sources[name], name, name === "me" ? "mic capture" : "system-audio tap");
    }
    this.writeMeta({ device: this.device, tap: headers.others, mic: headers.me });
    this.log(
      `meeting: recording → ${this.dir} (mic ${this.device} ${headers.me.rate} Hz × ${headers.me.channels}, ` +
        `system ${headers.others.rate} Hz × ${headers.others.channels})`,
    );
    return this.dir;
  }

  waitHeader(tap) {
    return new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(
        () => reject(new Error("system audio did not start — allow brain under System Settings › Privacy & Security › Screen & System Audio Recording (System Audio Recording Only)")),
        this.headerTimeoutMs,
      );
      const onData = (d) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        clearTimeout(timer);
        tap.stderr.off("data", onData);
        const header = parseTapHeader(buf.slice(0, nl));
        if (header) resolve(header);
        else reject(new Error("systap: " + buf.slice(0, nl).trim()));
        tap.stderr.on("data", (e) => this.log("systap: " + String(e).trim()));
      };
      tap.stderr.on("data", onData);
      tap.on("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`systap not runnable (${this.systapBin}): ${e.message} — build it with: npm run build:systap`));
      });
      tap.on("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`systap exited (${code}) before starting: ${buf.trim()}`));
      });
    });
  }

  ffmpeg(name, input) {
    const ff = spawn(this.ffmpegBin, ["-hide_banner", "-loglevel", "error", ...input, ...S16_OUT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.procs.push(ff);
    ff.stdout.on("data", (chunk) => this.tracks[name].write(chunk));
    let stderr = "";
    ff.stderr.on("data", (d) => (stderr = (stderr + d).slice(-500)));
    ff.closed = new Promise((resolve) => ff.on("close", resolve));
    ff.on("error", (e) => this.log(`meeting ${name}: ffmpeg failed to start: ${e.message}`));
    this.watch(ff, name, "ffmpeg", () => stderr);
    return ff;
  }

  watch(proc, name, what, detail = () => "") {
    proc.on("close", (code, signal) => {
      if (this.stopping) return;
      const reason = `${what} exited (${code ?? signal})${detail() ? " — " + detail().trim() : ""}`;
      this.log(`meeting ${name}: ${reason}`);
      this.endedEarly[name] = this.endedEarly[name] || reason;
      this.onTrackEnd(name, reason);
    });
  }

  writeMeta(extra = {}) {
    this.meta = {
      ...(this.meta || {}),
      startedAt: this.startedAt && this.startedAt.toISOString(),
      ...extra,
    };
    writeFileSync(join(this.dir, "meta.json"), JSON.stringify(this.meta, null, 2) + "\n");
  }

  get elapsedMs() {
    return this.startedAt ? Date.now() - this.startedAt.getTime() : 0;
  }

  /**
   * Stop both tracks and finalize the WAVs → the meeting folder. Each systap gets SIGINT
   * (it cleans up its Core Audio objects); its pipe closing ends that track's ffmpeg.
   * Anything still alive after `graceMs` is SIGKILLed — a process stuck in Core Audio
   * ignores polite signals (D34).
   */
  async stop({ graceMs = 3000 } = {}) {
    if (this.stopping) return this.dir;
    this.stopping = true;
    const sources = this.procs.slice(0, 2);
    const ffs = this.procs.slice(2);
    for (const p of sources) killProc(p, "SIGINT");
    const killer = setTimeout(() => this.procs.forEach((p) => killProc(p, "SIGKILL")), graceMs);
    await Promise.all(ffs.map((ff) => ff.closed));
    clearTimeout(killer);
    for (const t of Object.values(this.tracks)) t.close();
    this.writeMeta({
      endedAt: new Date().toISOString(),
      tracks: Object.fromEntries(
        Object.entries(this.tracks).map(([k, t]) => [
          k,
          {
            file: TRACK_FILES[k],
            durationMs: Math.round(t.durationMs),
            lateStartMs: t.firstAt ? t.firstAt - t.t0 : null,
            ...(this.endedEarly[k] ? { endedEarly: this.endedEarly[k] } : {}),
          },
        ]),
      ),
    });
    this.log(`meeting: stopped after ${Math.round(this.elapsedMs / 1000)} s`);
    return this.dir;
  }
}
