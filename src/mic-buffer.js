// Pre-roll buffer for the always-on mic (D26).
//
// Why this exists (bug found 2026-09-28): the start of a dictation was missing. The
// old recorder spawned a fresh ffmpeg on every Right ⌥ press, and opening the mic
// takes ~0.3–0.5 s normally and up to ~3 s after the mic has sat idle for 25+ min
// (the USB mic / CoreAudio wake up slowly). Everything said in that gap was never
// recorded — the WAVs start mid-word with no leading silence.
//
// The fix: one ffmpeg stays open and streams raw PCM into this ring buffer, which
// always holds the last `preRollMs` of audio. A key press starts a capture seeded
// with that pre-roll, so the recording begins BEFORE the press instead of ~0.5–3 s
// after it. Audio lives only in memory and is dropped as it ages out; nothing is
// kept or sent unless a capture is running.
//
// Pure — no ffmpeg, no timers, no I/O — so it's testable (tests/mic-buffer.test.mjs).
// src/capture.js (LiveMic) feeds it; app/main.js decides when to begin/end.

/**
 * Raw PCM ring + one capture at a time. Format is signed 16-bit little-endian (s16le).
 * Positions are absolute byte offsets into the stream since the last reset.
 */
export class PcmRing {
  constructor({ sampleRate = 16000, channels = 1, preRollMs = 1000 } = {}) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.frameBytes = 2 * channels;
    this.capacity = this.bytesFor(preRollMs);
    this.capture = null;
    this.reset();
  }

  /** Bytes in `ms` of audio, rounded down to whole frames. */
  bytesFor(ms) {
    const frames = Math.floor((this.sampleRate * ms) / 1000);
    return frames * this.frameBytes;
  }

  get capturing() {
    return this.capture !== null;
  }

  /** Feed a chunk from the mic stream. Chunks may split a sample; that's fine. */
  write(chunk) {
    if (!chunk || !chunk.length) return;
    if (this.capture) this.capture.chunks.push(chunk);
    this.ring.push(chunk);
    this.ringBytes += chunk.length;
    this.written += chunk.length;
    this.trim();
  }

  // Drop the oldest bytes past capacity, a whole number of frames at a time. The
  // stream starts frame-aligned, so the ring's front stays aligned too.
  trim() {
    let excess = this.ringBytes - this.capacity;
    excess -= excess % this.frameBytes;
    while (excess > 0 && this.ring.length) {
      const head = this.ring[0];
      if (head.length <= excess) {
        this.ring.shift();
        this.ringBytes -= head.length;
        excess -= head.length;
      } else {
        this.ring[0] = head.subarray(excess);
        this.ringBytes -= excess;
        excess = 0;
      }
    }
  }

  /**
   * Start a capture seeded with the pre-roll (up to the last `preRollMs`). The
   * pre-roll never reaches back past where the previous capture ended, so two
   * back-to-back holds (a key that dropped mid-sentence, D25) don't repeat words.
   */
  begin() {
    const ringStart = this.written - this.ringBytes;
    let from = Math.max(ringStart, this.lastEnd);
    if (from % this.frameBytes) from += this.frameBytes - (from % this.frameBytes); // stay on a sample
    const chunks = [];
    let pos = ringStart;
    for (const c of this.ring) {
      const cEnd = pos + c.length;
      if (cEnd > from) chunks.push(pos >= from ? c : c.subarray(from - pos));
      pos = cEnd;
    }
    this.capture = { start: from, chunks };
  }

  /** End the capture; returns its PCM, cut to whole frames. null if none running. */
  end() {
    if (!this.capture) return null;
    const pcm = Buffer.concat(this.capture.chunks);
    const len = pcm.length - (pcm.length % this.frameBytes);
    this.lastEnd = this.capture.start + len;
    this.capture = null;
    return pcm.subarray(0, len);
  }

  /**
   * The running capture's PCM so far, without ending it (live preview, D48), cut to
   * whole frames. null if no capture is running.
   */
  peek() {
    if (!this.capture) return null;
    const pcm = Buffer.concat(this.capture.chunks);
    this.capture.chunks = [pcm]; // keep the next peek cheap
    return pcm.subarray(0, pcm.length - (pcm.length % this.frameBytes));
  }

  /**
   * The newest `ms` of the stream (capture or not), cut to whole frames, without
   * copying the whole capture: the waveform overlay asks for it every ~50 ms. Pure.
   */
  tail(ms) {
    const end = this.written - (this.written % this.frameBytes);
    const ringStart = this.written - this.ringBytes;
    const from = Math.max(ringStart, end - this.bytesFor(ms));
    const parts = [];
    let pos = this.written;
    for (let i = this.ring.length - 1; i >= 0 && pos > from; i--) {
      const c = this.ring[i];
      const cStart = pos - c.length;
      parts.unshift(c.subarray(Math.max(0, from - cStart), Math.min(c.length, end - cStart)));
      pos = cStart;
    }
    return Buffer.concat(parts);
  }

  /** Throw away the capture without returning it (aborted press). */
  cancel() {
    this.capture = null;
  }

  /**
   * Forget the ring (mic restarted — old audio is no longer contiguous). A running
   * capture survives with what it has and keeps growing from the new stream; its
   * start is rebased so `end()` still leaves `lastEnd` in the new coordinates.
   */
  reset() {
    this.ring = []; // Buffers, oldest first
    this.ringBytes = 0;
    this.written = 0; // absolute stream position
    this.lastEnd = 0; // where the previous capture stopped
    if (this.capture) {
      const have = this.capture.chunks.reduce((n, c) => n + c.length, 0);
      this.capture.start = -have;
    } else {
      this.capture = null; // { start, chunks } of the running capture, or null
    }
  }
}

/** Wrap s16le PCM in a 44-byte WAV (RIFF/PCM) header. */
export function pcmToWav(pcm, { sampleRate = 16000, channels = 1 } = {}) {
  const blockAlign = 2 * channels;
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16); // fmt chunk size
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * blockAlign, 28); // byte rate
  h.writeUInt16LE(blockAlign, 32);
  h.writeUInt16LE(16, 34); // bits per sample
  h.write("data", 36, "ascii");
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
