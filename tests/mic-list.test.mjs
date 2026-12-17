// Device listing when macOS Core Audio hangs (D34, 2026-09-30): `ffmpeg -list_devices`
// never returned, the tray read that as "no mics", closed a working stream, and 64
// hung listers piled up. A hang must read as `null` (unknown), get SIGKILLed, and
// never run twice at once. Fake ffmpeg scripts — no real ffmpeg, no mic.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const { listAudioDevices } = await import("../src/capture.js");
after(() => cleanup(home));

function fake(name, body) {
  const p = join(home, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

const LISTING = `[AVFoundation indev @ 0x1] AVFoundation audio devices:
[AVFoundation indev @ 0x1] [0] USB Desk Mic
[AVFoundation indev @ 0x1] [1] MacBook Pro Microphone`;

test("a normal listing (ffmpeg exits 1 by design) is parsed", async () => {
  const bin = fake("ok.sh", `cat >&2 <<'X'\n${LISTING}\nX\nexit 1`);
  assert.deepEqual(await listAudioDevices({ bin }), ["USB Desk Mic", "MacBook Pro Microphone"]);
});

test("a hung listing resolves null (unknown), not an empty list", async () => {
  // exec so the kill hits the sleeping process itself, like a real hung ffmpeg.
  const bin = fake("hang.sh", "trap '' TERM\nexec sleep 30");
  const t = Date.now();
  assert.equal(await listAudioDevices({ bin, timeoutMs: 200 }), null);
  assert.ok(Date.now() - t < 3000, "gave up at the timeout instead of waiting");
});

test("a missing binary resolves null", async () => {
  assert.equal(await listAudioDevices({ bin: join(home, "nope") }), null);
});

test("concurrent calls share one listing", async () => {
  const bin = fake("slow.sh", `sleep 0.2\ncat >&2 <<'X'\n${LISTING}\nX\nexit 1`);
  const a = listAudioDevices({ bin });
  const b = listAudioDevices({ bin });
  assert.equal(a, b);
  assert.equal((await a).length, 2);
});
