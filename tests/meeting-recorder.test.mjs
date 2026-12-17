// Meeting recorder (D35, src/meeting-recorder.js): two tracks on one timeline. Fake
// systap / ffmpeg shell scripts stand in — no Core Audio, no mic, no real ffmpeg.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const { MeetingRecorder, WavTrack, padBytes, parseTapHeader } = await import("../src/meeting-recorder.js");
const { isWhisperWav } = await import("../src/whisper.js");
after(() => cleanup(home));

function fake(name, body) {
  const p = join(home, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

// Fake ffmpeg: passes its stdin (the systap stream) through as the "converted" audio.
const FFMPEG = fake("ffmpeg", "exec cat");
// Fake systap: logs its args, header on stderr, 1 s of "audio" on stdout, idle until SIGINT.
const ARGS_LOG = join(home, "systap-args");
const SYSTAP = fake(
  "systap",
  `echo "[$*]" >> ${ARGS_LOG}
trap 'exit 0' INT TERM
echo '{"rate":16000,"channels":1,"format":"f32le"}' >&2
head -c 32000 /dev/zero
while true; do sleep 0.05; done`,
);

test("padBytes: whole 16 kHz s16 samples", () => {
  assert.equal(padBytes(0), 0);
  assert.equal(padBytes(1000), 32000);
  assert.equal(padBytes(-5), 0);
  assert.equal(padBytes(0.04) % 2, 0);
});

test("parseTapHeader: the JSON format line, else null", () => {
  assert.deepEqual(parseTapHeader('{"rate":48000,"channels":2,"format":"f32le"}'), {
    rate: 48000,
    channels: 2,
    format: "f32le",
  });
  assert.equal(parseTapHeader("systap: create process tap (OSStatus 560947818)"), null);
  assert.equal(parseTapHeader('{"rate":0,"channels":2}'), null);
});

test("WavTrack: late first audio is padded with silence, header sizes patched on close", () => {
  const path = join(home, "t.wav");
  const t = new WavTrack(path, 1000);
  t.write(Buffer.alloc(3200, 1), 1500); // first audio 500 ms after t0
  t.write(Buffer.alloc(3200, 1), 1600);
  t.close();
  const buf = readFileSync(path);
  assert.ok(isWhisperWav(buf), "16 kHz mono s16 — whisper takes it as is");
  assert.equal(buf.readUInt32LE(40), 16000 + 6400);
  assert.equal(buf.readUInt32LE(4), 36 + 16000 + 6400);
  assert.equal(buf[44], 0, "padding is silence");
  assert.equal(buf[44 + 16000], 1, "audio starts after the padding");
  assert.equal(t.durationMs, 700);
});

test("record → stop writes both tracks + meta.json", async () => {
  const dir = join(home, "data", "meetings", "m1");
  const ended = [];
  const rec = new MeetingRecorder({
    dir,
    device: ":Fake Mic",
    systapBin: SYSTAP,
    ffmpegBin: FFMPEG,
    onTrackEnd: (n) => ended.push(n),
  });
  await rec.start();
  await new Promise((r) => setTimeout(r, 300));
  await rec.stop();
  for (const f of ["me.wav", "others.wav"]) {
    const buf = readFileSync(join(dir, f));
    assert.ok(isWhisperWav(buf), `${f} is a whisper-ready WAV`);
    assert.equal(buf.readUInt32LE(40), statSync(join(dir, f)).size - 44, `${f} header matches its data`);
  }
  for (const f of ["me.wav", "others.wav"]) assert.ok(readFileSync(join(dir, f)).length >= 44 + 32000);
  const calls = readFileSync(ARGS_LOG, "utf8").trim().split("\n").sort();
  assert.deepEqual(calls, ["[--mic Fake Mic]", "[]"], "one system tap + one mic capture by name (not avfoundation)");
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  assert.equal(meta.device, ":Fake Mic");
  assert.deepEqual(meta.mic, { rate: 16000, channels: 1, format: "f32le" });
  assert.ok(meta.startedAt && meta.endedAt);
  assert.deepEqual(Object.keys(meta.tracks).sort(), ["me", "others"]);
  assert.deepEqual(ended, [], "a requested stop is not reported as a track dying");
});

test("a tap that never reports its format (missing permission) rejects and is killed", async () => {
  const hang = fake("systap-hang", "exec sleep 30");
  const rec = new MeetingRecorder({
    dir: join(home, "data", "meetings", "m2"),
    device: ":0",
    systapBin: hang,
    ffmpegBin: FFMPEG,
    headerTimeoutMs: 200,
  });
  const t = Date.now();
  await assert.rejects(rec.start(), /System Audio Recording/);
  assert.ok(Date.now() - t < 3000);
});

test("a tap error line rejects with its message", async () => {
  const bad = fake("systap-bad", "echo 'systap: create process tap (OSStatus 1)' >&2; exit 1");
  const rec = new MeetingRecorder({ dir: join(home, "data", "meetings", "m3"), device: ":0", systapBin: bad, ffmpegBin: FFMPEG });
  await assert.rejects(rec.start(), /create process tap/);
});

test("a missing systap binary says how to build it", async () => {
  const rec = new MeetingRecorder({
    dir: join(home, "data", "meetings", "m4"),
    device: ":0",
    systapBin: join(home, "nope"),
    ffmpegBin: FFMPEG,
  });
  await assert.rejects(rec.start(), /build:systap/);
});
