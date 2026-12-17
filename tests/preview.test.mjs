import { test } from "node:test";
import assert from "node:assert/strict";
import { freshHome } from "./helpers.mjs";

freshHome();
const { PreviewLoop, tailPcm, previewText } = await import("../src/preview.js");
const { inferenceFields, serverArgs } = await import("../src/whisper.js");
const { PcmRing } = await import("../src/mic-buffer.js");

// Manual timers: tests drive the loop one tick at a time.
function manualTimers() {
  const pending = [];
  return {
    pending,
    setTimer: (fn) => (pending.push(fn), fn),
    clearTimer: (t) => {
      const i = pending.indexOf(t);
      if (i >= 0) pending.splice(i, 1);
    },
    async fire() {
      const fn = pending.shift();
      if (fn) await fn();
    },
  };
}
const pcmMs = (ms) => Buffer.alloc(ms * 32);
const tick = () => new Promise((r) => setImmediate(r));

test("tailPcm — keeps the last maxMs, on a sample boundary", () => {
  assert.equal(tailPcm(pcmMs(500), 1000).length, 500 * 32);
  const t = tailPcm(Buffer.alloc(32001), 1000);
  assert.equal(t.length % 2, 0);
  assert.ok(t.length <= 32000);
});

test("previewText — collapses whitespace, keeps the end of long text", () => {
  assert.equal(previewText("  oi \n tudo   bem "), "oi tudo bem");
  const long = Array.from({ length: 80 }, (_, i) => `w${i}`).join(" ");
  const p = previewText(long, 40);
  assert.ok(p.startsWith("…"));
  assert.ok(p.endsWith("w79"));
  assert.ok(p.length <= 41);
});

test("PreviewLoop — waits for minMs of audio, then shows changed text only", async () => {
  const t = manualTimers();
  let audio = pcmMs(300);
  const shown = [];
  const answers = ["olá", "olá", "olá mundo"];
  const loop = new PreviewLoop({ transcribe: async () => answers.shift(), onText: (x) => shown.push(x), minMs: 800, ...t });
  loop.start(() => audio);
  await t.fire(); // too short → no request, reschedules
  assert.deepEqual(shown, []);
  audio = pcmMs(1000);
  await t.fire();
  await t.fire();
  await t.fire();
  assert.deepEqual(shown, ["olá", "olá mundo"]);
  loop.stop();
  assert.equal(t.pending.length, 0);
});

test("PreviewLoop — a result that lands after stop() is dropped", async () => {
  const t = manualTimers();
  let release;
  const shown = [];
  const loop = new PreviewLoop({
    transcribe: () => new Promise((r) => (release = r)),
    onText: (x) => shown.push(x),
    minMs: 0,
    ...t,
  });
  loop.start(() => pcmMs(1000));
  const p = t.fire();
  await tick();
  loop.stop();
  release("tarde demais");
  await p;
  assert.deepEqual(shown, []);
  assert.equal(t.pending.length, 0);
});

test("PreviewLoop — errors are reported and the loop keeps going", async () => {
  const t = manualTimers();
  const errors = [];
  const loop = new PreviewLoop({
    transcribe: async () => {
      throw new Error("refused");
    },
    onError: (e) => errors.push(e.message),
    minMs: 0,
    ...t,
  });
  loop.start(() => pcmMs(1000));
  await t.fire();
  assert.deepEqual(errors, ["refused"]);
  assert.equal(t.pending.length, 1);
  loop.stop();
});

test("whisper — greedy fields for the preview, beam 5 stays the default", () => {
  assert.equal(inferenceFields({ language: "pt", greedy: true }).beam_size, "1");
  assert.equal(inferenceFields({ language: "pt" }).beam_size, "5");
  const args = serverArgs({ model: "m.bin", port: 8179, decode: { beamSize: 1, bestOf: 1 } });
  assert.equal(args[args.indexOf("-bs") + 1], "1");
  assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
});

test("PcmRing.peek — reads the capture so far without ending it", () => {
  const r = new PcmRing({ preRollMs: 0 });
  assert.equal(r.peek(), null);
  r.begin();
  r.write(Buffer.alloc(101));
  assert.equal(r.peek().length, 100);
  r.write(Buffer.alloc(100));
  assert.equal(r.peek().length, 200);
  assert.equal(r.end().length, 200);
  assert.equal(r.peek(), null);
});

test("PreviewLoop — passes the detected language along with the text", async () => {
  const t = manualTimers();
  const shown = [];
  const loop = new PreviewLoop({
    transcribe: async () => ({ text: "hello there", language: "en" }),
    onText: (x, lang) => shown.push([x, lang]),
    minMs: 0,
    ...t,
  });
  loop.start(() => pcmMs(1000));
  await t.fire();
  loop.stop();
  assert.deepEqual(shown, [["hello there", "en"]]);
});

test("pcmLevel: silence is 0, loud is 1, speech in between", async () => {
  const { pcmLevel } = await import("../src/preview.js");
  const tone = (amp) => {
    const b = Buffer.alloc(1600);
    for (let i = 0; i < 800; i++) b.writeInt16LE(Math.round(amp * Math.sin(i / 3)), i * 2);
    return b;
  };
  assert.equal(pcmLevel(Buffer.alloc(1600)), 0);
  assert.equal(pcmLevel(null), 0);
  assert.equal(pcmLevel(tone(30000)), 1);
  const mid = pcmLevel(tone(1000)); // about -33 dBFS
  assert.ok(mid > 0.3 && mid < 0.7, String(mid));
});
