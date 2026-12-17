// Always-open mic (D26) on the systap source (D38): the mic comes from `systap --mic <name>`
// (Core Audio, no dropped buffers) instead of ffmpeg's avfoundation input (~10% lost, D36),
// and falls back to avfoundation whenever systap can't deliver, so dictation never stops.
// Fake systap / ffmpeg shell scripts stand in — no Core Audio, no mic.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const { LiveMic } = await import("../src/capture.js");
const { isWhisperWav } = await import("../src/whisper.js");
const live = [];
after(() => {
  for (const m of live) m.close();
  cleanup(home);
});

function fake(name, body) {
  const p = join(home, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

const ARGS = join(home, "systap-args");
const STREAM = "while :; do head -c 3200 /dev/zero; sleep 0.05; done";
// Fake ffmpeg: avfoundation input → its own "mic" stream (marked by a log line); else the
// converter, which passes systap's stream through.
const AVF_LOG = join(home, "avfoundation-used");
const FFMPEG = fake(
  "ffmpeg",
  `case "$*" in
  *avfoundation*) echo yes > ${AVF_LOG}; ${STREAM} ;;
  *) exec cat ;;
esac`,
);
const SYSTAP = fake(
  "systap",
  `echo "$*" > ${ARGS}
echo '{"rate":16000,"channels":1,"format":"f32le"}' >&2
${STREAM}`,
);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 3000) {
  const t = Date.now();
  while (!cond() && Date.now() - t < ms) await wait(20);
  return cond();
}

function mic(opts) {
  const logs = [];
  const m = new LiveMic({ device: ":Fake Mic", ffmpegBin: FFMPEG, tailMs: 0, log: (l) => logs.push(l), ...opts });
  live.push(m);
  m.logs = logs;
  return m;
}

test("streams from systap --mic <name> and records a whisper-ready WAV", async () => {
  writeFileSync(AVF_LOG, "");
  const m = mic({ systapBin: SYSTAP });
  m.start();
  assert.ok(await until(() => m.ready), "stream delivers audio");
  assert.equal(readFileSync(ARGS, "utf8").trim(), "--mic Fake Mic", "device name without the avfoundation ':'");
  assert.ok(m.logs.some((l) => /\(systap 16000 Hz × 1\)/.test(l)));
  const wav = join(home, "a.wav");
  const rec = m.record(wav);
  await wait(200);
  await rec.stop();
  const buf = readFileSync(wav);
  assert.ok(isWhisperWav(buf) && buf.length > 44 + 3200);
  assert.equal(readFileSync(AVF_LOG, "utf8"), "", "avfoundation never opened");
  m.close();
});

for (const [name, opts] of [
  ["systap not built", { systapBin: join(home, "missing") }],
  ["systap error (device unknown to Core Audio)", { systapBin: fake("systap-err", "echo 'systap: no input device named \"X\"' >&2; exit 1") }],
  ["systap silent (Core Audio stuck)", { systapBin: fake("systap-hang", "exec sleep 30"), openTimeoutMs: 200 }],
]) {
  test(`${name} → falls back to avfoundation`, async () => {
    writeFileSync(AVF_LOG, "");
    const m = mic(opts);
    m.start();
    assert.ok(await until(() => m.ready), "dictation still gets a mic");
    assert.equal(readFileSync(AVF_LOG, "utf8").trim(), "yes");
    assert.ok(m.logs.some((l) => /systap unavailable/.test(l)));
    assert.equal(m.useSystap, false);
    m.close();
  });
}

test("a second start() while systap is still opening spawns no second stream", async () => {
  // Startup does setDevice (→ restart → start) and then start() before systap's header
  // arrives; two streams in one ring made every dictation ~2× long and garbled.
  const m = mic({ systapBin: SYSTAP });
  m.start();
  m.start();
  assert.ok(await until(() => m.ready));
  await wait(200);
  assert.equal(m.logs.filter((l) => /live mic: streaming/.test(l)).length, 1);
  m.close();
});

test("a new device gets systap again after a fallback", () => {
  const m = mic({ systapBin: join(home, "missing") });
  m.useSystap = false;
  m.setDevice(":Other Mic");
  assert.equal(m.useSystap, true);
  m.close();
});

test("a restart (wake, stall) gives systap another try after a fallback", async () => {
  // One slow systap open near sleep used to pin the lossy avfoundation path for days.
  const m = mic({ systapBin: SYSTAP });
  m.useSystap = false;
  m.restart();
  assert.ok(await until(() => m.ready));
  assert.ok(m.logs.some((l) => /\(systap 16000 Hz × 1\)/.test(l)));
  m.close();
});

test("close() kills both processes", async () => {
  const m = mic({ systapBin: SYSTAP });
  m.start();
  assert.ok(await until(() => m.ready));
  const { src, ff } = m;
  m.close();
  assert.ok(await until(() => src.exitCode !== null || src.signalCode !== null));
  assert.ok(await until(() => ff.exitCode !== null || ff.signalCode !== null));
  assert.ok(!existsSync(join(home, "never")));
});
