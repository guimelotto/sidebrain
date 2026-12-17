// Pre-roll ring for the always-open mic (D26). Pure — no ffmpeg, no mic, no timers.
// Replays the 2026-09-28 bug: a fresh ffmpeg per press lost the first ~0.3–3 s of
// speech, so a capture must already contain the audio from just BEFORE the press.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PcmRing, pcmToWav } from "../src/mic-buffer.js";

// 1 kHz mono → 2 bytes per ms, so byte math reads as milliseconds.
const RATE = 1000;
const ring = (preRollMs) => new PcmRing({ sampleRate: RATE, preRollMs });

/** `ms` of audio where every sample carries `tag`, so we can tell where bytes came from. */
function audio(ms, tag) {
  const b = Buffer.alloc(ms * 2);
  for (let i = 0; i < ms; i++) b.writeInt16LE(tag, i * 2);
  return b;
}
const tags = (pcm) => {
  const out = [];
  for (let i = 0; i < pcm.length; i += 2) out.push(pcm.readInt16LE(i));
  return out;
};
const ms = (pcm) => pcm.length / 2;

test("a capture starts with the pre-roll from before the press", () => {
  const r = ring(300);
  r.write(audio(1000, 1)); // mic open long before the press
  r.begin(); // press
  r.write(audio(500, 2)); // speech while held
  const pcm = r.end();
  assert.equal(ms(pcm), 800);
  assert.deepEqual([...new Set(tags(pcm).slice(0, 300))], [1]); // the 300 ms just before
  assert.deepEqual([...new Set(tags(pcm).slice(300))], [2]);
});

test("the ring never holds more than the pre-roll", () => {
  const r = ring(200);
  for (let i = 0; i < 50; i++) r.write(audio(37, i));
  assert.equal(r.ringBytes, 400);
});

test("pre-roll is short when the mic only just opened", () => {
  const r = ring(1000);
  r.write(audio(120, 1));
  r.begin();
  r.write(audio(100, 2));
  assert.equal(ms(r.end()), 220);
});

test("chunks that split a sample still give whole samples", () => {
  const r = ring(100);
  const a = audio(50, 7);
  r.write(a.subarray(0, 33)); // odd split, like a pipe read
  r.write(a.subarray(33));
  r.begin();
  const b = audio(10, 8);
  r.write(b.subarray(0, 5));
  const pcm = r.end();
  assert.equal(pcm.length % 2, 0);
  assert.deepEqual(tags(pcm), [...Array(50).fill(7), 8, 8]);
});

test("back-to-back holds don't repeat audio across the join (D25 split hold)", () => {
  const r = ring(1000);
  r.write(audio(2000, 1));
  r.begin();
  r.write(audio(400, 2));
  const first = r.end();
  r.write(audio(200, 3)); // key dropped for 200 ms
  r.begin(); // pre-roll must start where the first capture ended, not 1 s back
  r.write(audio(300, 4));
  const second = r.end();
  assert.deepEqual([...new Set(tags(second))], [3, 4]);
  assert.equal(ms(first) + ms(second), 1000 + 400 + 200 + 300);
});

test("a cancelled press leaves the next pre-roll untouched", () => {
  const r = ring(300);
  r.write(audio(500, 1));
  r.begin();
  r.write(audio(100, 2));
  r.cancel();
  assert.equal(r.end(), null);
  r.begin();
  assert.equal(ms(r.end()), 300);
});

test("a capture survives a mic restart and the next one starts clean", () => {
  const r = ring(300);
  r.write(audio(500, 1));
  r.begin();
  r.write(audio(100, 2));
  r.reset(); // ffmpeg restarted mid-hold
  r.write(audio(100, 3));
  const pcm = r.end();
  assert.equal(ms(pcm), 500);
  assert.deepEqual(tags(pcm).slice(-100), Array(100).fill(3));
  r.write(audio(400, 4));
  r.begin();
  assert.deepEqual([...new Set(tags(r.end()))], [4]); // no reach back into the old stream
});

test("pcmToWav writes a 16-bit mono PCM header", () => {
  const pcm = audio(10, 5);
  const wav = pcmToWav(pcm, { sampleRate: 16000 });
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(28), 32000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test("tail returns only the newest audio, whole frames, across chunks", () => {
  const r = ring(1000);
  r.write(audio(100, 1));
  r.write(audio(30, 2));
  assert.deepEqual(tags(r.tail(50)), [...Array(20).fill(1), ...Array(30).fill(2)]);
  const odd = audio(10, 3);
  r.write(odd.subarray(0, 5)); // half a sample at the end is left out
  assert.equal(ms(r.tail(50)), 50);
  assert.equal(r.tail(50).readInt16LE(98), 3);
});

test("tail never reaches past the ring", () => {
  const r = ring(40);
  r.write(audio(100, 1));
  assert.equal(ms(r.tail(500)), 40);
  assert.equal(new PcmRing().tail(50).length, 0);
});
