// Meeting auto-record (D39, src/meet-auto.js): Meet-call detection + the start/stop state
// machine. Fake systap / osascript scripts stand in — no Core Audio, no Chrome.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const a = await import("../src/meet-auto.js");
after(() => cleanup(home));

function fake(name, body) {
  const p = join(home, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

test("isMeetCallUrl: only a call code, not Meet's home or other sites", () => {
  assert.ok(a.isMeetCallUrl("https://meet.google.com/abc-defg-hij"));
  assert.ok(a.isMeetCallUrl("https://meet.google.com/abc-defg-hij?authuser=1"));
  assert.ok(a.isMeetCallUrl("https://meet.google.com/meet/xyz-abcd-efg?authuser=me%40example.com"), "code under /meet/");
  assert.ok(!a.isMeetCallUrl("https://meet.google.com/meet/"));
  assert.ok(!a.isMeetCallUrl("https://meet.google.com/"));
  assert.ok(!a.isMeetCallUrl("https://meet.google.com/landing"));
  assert.ok(!a.isMeetCallUrl("https://evil.com/meet.google.com/abc-defg-hij"));
  assert.ok(!a.isMeetCallUrl("https://meet.google.com/abc-defg-hijk"));
});

test("chromeUsingMic: Chrome or its helpers; FineTune / brain's own capture don't count", () => {
  assert.ok(a.chromeUsingMic([{ pid: 1, bundle: "com.google.Chrome.helper" }]));
  assert.ok(a.chromeUsingMic([{ pid: 1, bundle: "com.google.Chrome" }]));
  assert.ok(!a.chromeUsingMic([{ pid: 1, bundle: "com.finetuneapp.FineTune" }, { pid: 2, bundle: "" }]));
  assert.ok(!a.chromeUsingMic([{ pid: 1, bundle: "com.google.Chromecast" }]));
  assert.ok(
    a.chromeUsingMic([
      { pid: 9, bundle: "", path: "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper" },
    ]),
    "a helper with no bundle ID, by path",
  );
  assert.ok(!a.chromeUsingMic([{ pid: 9, bundle: "", path: "/opt/homebrew/bin/ffmpeg" }]));
  assert.ok(!a.chromeUsingMic(null));
});

test("listMicUsers: parses the helper's JSON; failure or hang → null", async () => {
  const ok = fake("users-ok", `echo '[{"pid":746,"bundle":"com.finetuneapp.FineTune"}]'`);
  assert.deepEqual(await a.listMicUsers({ bin: ok }), [{ pid: 746, bundle: "com.finetuneapp.FineTune" }]);
  assert.equal(await a.listMicUsers({ bin: fake("users-bad", "echo nope") }), null);
  assert.equal(await a.listMicUsers({ bin: fake("users-hang", "exec sleep 30"), timeoutMs: 200 }), null);
  assert.equal(await a.listMicUsers({ bin: join(home, "missing") }), null);
});

test("chromeTabUrls: one URL per line; an AppleScript error is reported, not thrown", async () => {
  const ok = fake("osa-ok", `printf 'https://mail.google.com/\\nhttps://meet.google.com/abc-defg-hij\\n\\n'`);
  assert.deepEqual(await a.chromeTabUrls({ bin: ok }), {
    urls: ["https://mail.google.com/", "https://meet.google.com/abc-defg-hij"],
  });
  const denied = fake("osa-denied", "echo 'execution error: Not authorized to send Apple events to Google Chrome. (-1743)' >&2; exit 1");
  assert.match((await a.chromeTabUrls({ bin: denied })).error, /-1743/);
  const hang = fake("osa-hang", "exec sleep 30");
  assert.match((await a.chromeTabUrls({ bin: hang, timeoutMs: 200 })).error, /timed out/);
});

// Replay samples every 3 s: [inCall, recording] → actions.
function replay(auto, samples, { step = 3000 } = {}) {
  return samples.map(([inCall, recording], i) => auto.tick({ inCall, recording, now: i * step }));
}

test("starts after the call holds for startAfterMs; a short blip never records", () => {
  const auto = new a.MeetAuto({ startAfterMs: 6000, stopAfterMs: 30000 });
  // blip (one sample), gone, then a real call: start on the 3rd in-call sample (6 s)
  const out = replay(auto, [[true], [false], [true], [true], [true], [true]]);
  assert.deepEqual(out, [null, null, null, null, "start", null]);
});

test("a short drop doesn't stop; a real end stops after stopAfterMs", () => {
  const auto = new a.MeetAuto({ startAfterMs: 0, stopAfterMs: 9000 });
  const out = replay(auto, [
    [true, false], // start
    [true, true],
    [false, true], // drop 3 s
    [true, true], // back
    [false, true],
    [false, true],
    [false, true], // 9 s gone → stop
    [false, false],
  ]);
  assert.deepEqual(out, ["start", null, null, null, null, null, "stop", null]);
});

test("a manual recording during a call is adopted: no second start, stops with the call (D42)", () => {
  const auto = new a.MeetAuto({ startAfterMs: 0, stopAfterMs: 3000 });
  const out = replay(auto, [[true, true], [true, true], [false, true], [false, true]]);
  assert.deepEqual(out, [null, null, "stop", null], "3 s after the last in-call sample");
});

test("a manual recording with no call is never stopped", () => {
  const auto = new a.MeetAuto({ startAfterMs: 0, stopAfterMs: 3000 });
  const out = replay(auto, Array.from({ length: 20 }, () => [false, true]));
  assert.ok(out.every((x) => x === null));
});

test("2026-10-14: auto start, Stop, Start by hand mid-call → still stops when the call ends (D42)", () => {
  const auto = new a.MeetAuto({ startAfterMs: 0, stopAfterMs: 6000 });
  assert.equal(auto.tick({ inCall: true, now: 0 }), "start");
  assert.equal(auto.tick({ inCall: true, now: 3000, recording: true }), null);
  auto.release(); // ■ Stop
  assert.equal(auto.tick({ inCall: true, now: 6000 }), null);
  auto.manualStart(); // 📞 Start by hand, same call
  for (let t = 9000; t <= 60000; t += 3000) assert.equal(auto.tick({ inCall: true, now: t, recording: true }), null);
  assert.equal(auto.tick({ inCall: false, now: 63000, recording: true }), null);
  assert.equal(auto.tick({ inCall: false, now: 66000, recording: true }), "stop", "6 s after the call ended");
});

test("inCallFrom: readable tabs veto; unreadable or empty tabs fall back to the mic (D44)", () => {
  const urls = ["https://meet.google.com/abc-defg-hij"];
  assert.equal(a.inCallFrom({ chromeMic: true, tabs: { urls } }), true);
  assert.equal(a.inCallFrom({ chromeMic: false, tabs: { urls } }), false, "Chrome not on the mic");
  assert.equal(a.inCallFrom({ chromeMic: true, tabs: { urls: ["https://meet.google.com/"] } }), false);
  assert.equal(a.inCallFrom({ chromeMic: true, tabs: { urls: [] } }), true, "AppleScript blind: 0 windows");
  assert.equal(a.inCallFrom({ chromeMic: false, tabs: { urls: [] } }), false);
  const glitch = { error: "execution error: Can’t get item 12 of every tab. Invalid index. (-1719)" };
  assert.equal(a.inCallFrom({ chromeMic: true, tabs: glitch }), true);
  const denied = { error: "Not authorized to send Apple events to Google Chrome. (-1743)" };
  assert.equal(a.inCallFrom({ chromeMic: true, tabs: denied }), true);
});

test("tooSoonAfterStop: a Start within the guard after a Stop is a double click (D42)", () => {
  assert.equal(a.tooSoonAfterStop({ lastStopAt: null, now: 1000 }), false);
  assert.equal(a.tooSoonAfterStop({ lastStopAt: 1000, now: 4600, guardMs: 5000 }), true, "3.6 s, the real case");
  assert.equal(a.tooSoonAfterStop({ lastStopAt: 1000, now: 6000, guardMs: 5000 }), false);
});

test("idleRecordingWarning: after afterMs with no call, then every afterMs (D42)", () => {
  const min = 60000;
  const w = (o) => a.idleRecordingWarning({ afterMs: 90 * min, startedAt: 0, ...o });
  assert.equal(w({ now: 89 * min }), false);
  assert.equal(w({ now: 90 * min }), true, "no call ever seen");
  assert.equal(w({ now: 100 * min, lastCallAt: 30 * min }), false, "the call was 70 min ago");
  assert.equal(w({ now: 120 * min, lastCallAt: 30 * min }), true);
  assert.equal(w({ now: 150 * min, lastWarnAt: 120 * min }), false, "warned 30 min ago");
  assert.equal(w({ now: 210 * min, lastWarnAt: 120 * min }), true, "again 90 min later");
  assert.equal(w({ now: 999 * min, lastCallAt: -5 * min }), true, "a call before the recording counts from its start");
  assert.equal(a.idleRecordingWarning({ afterMs: 0, startedAt: 0, now: 999 * min }), false, "0 = off");
});

test("manual stop mid-call: no re-record until that call ends, then the next one records", () => {
  const auto = new a.MeetAuto({ startAfterMs: 0, stopAfterMs: 6000 });
  assert.equal(auto.tick({ inCall: true, now: 0 }), "start");
  auto.release(); // user clicked ■ Stop
  assert.equal(auto.tick({ inCall: true, now: 3000 }), null);
  assert.equal(auto.tick({ inCall: true, now: 6000 }), null);
  assert.equal(auto.tick({ inCall: false, now: 9000 }), null);
  assert.equal(auto.tick({ inCall: false, now: 12000 }), null, "call over (6 s gone)");
  assert.equal(auto.tick({ inCall: true, now: 15000 }), "start", "next call records");
});

test("a failed start (permission) doesn't retry every poll", () => {
  const auto = new a.MeetAuto({ startAfterMs: 0, stopAfterMs: 6000 });
  assert.equal(auto.tick({ inCall: true, now: 0 }), "start");
  auto.release();
  for (let t = 3000; t < 30000; t += 3000) assert.equal(auto.tick({ inCall: true, now: t }), null);
});
