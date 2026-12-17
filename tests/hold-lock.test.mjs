// Tap / hold / double-tap decisions for the dictate key. Pure state machine — no
// BRAIN_HOME, no Electron, no timers. The key case: the D25 dropped key (a long hold
// that splits in two, re-pressed 0.22 s later) must stay hold-to-talk, never a lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HoldLock } from "../src/hold-lock.js";

/** Machine with a clock we drive by hand. */
function atClock(opts = {}) {
  let t = 1000;
  const h = new HoldLock({ now: () => t, ...opts });
  return { h, advance: (ms) => (t += ms) };
}

/** Press, hold `ms`, release. Returns both actions. */
function press(h, advance, ms) {
  const down = h.keyDown().action;
  advance(ms);
  const up = h.keyUp().action;
  return { down, up };
}

test("a normal hold starts on down and stops on up", () => {
  const { h, advance } = atClock();
  assert.deepEqual(press(h, advance, 3000), { down: "start", up: "stop" });
  assert.equal(h.locked, false);
});

test("double-tap locks; the release of the second tap is ignored", () => {
  const { h, advance } = atClock();
  assert.deepEqual(press(h, advance, 120), { down: "start", up: "stop" }); // tap 1: discarded by minHoldMs
  advance(200);
  const second = h.keyDown();
  assert.equal(second.action, "lock");
  assert.equal(second.tapMs, 120);
  assert.equal(second.gapMs, 200);
  assert.equal(h.locked, true);
  advance(90);
  assert.equal(h.keyUp().action, "none", "still recording with the key up");
  assert.equal(h.locked, true);
});

test("a single tap stops a lock — on its release, so the paste lands with the key up", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  advance(150);
  press(h, advance, 100); // lock
  advance(20000); // talking hands-free
  assert.equal(h.keyDown().action, "none", "down only arms the stop");
  assert.equal(h.locked, true);
  advance(110);
  assert.equal(h.keyUp().action, "stop");
  assert.equal(h.locked, false);
});

test("D25 dropped key: hold 3 s, up, down 0.22 s later is NOT a lock", () => {
  const { h, advance } = atClock();
  assert.deepEqual(press(h, advance, 3000), { down: "start", up: "stop" });
  advance(220);
  assert.equal(h.keyDown().action, "start", "second half of a split hold is plain hold-to-talk");
  assert.equal(h.locked, false);
  advance(4000);
  assert.equal(h.keyUp().action, "stop");
});

test("D25 dropped key with the 0.40 s gap is not a lock either", () => {
  const { h, advance } = atClock();
  press(h, advance, 2709);
  advance(400);
  assert.equal(h.keyDown().action, "start");
});

test("a first press longer than maxTapMs is not a tap", () => {
  const { h, advance } = atClock();
  press(h, advance, 251);
  advance(100);
  assert.equal(h.keyDown().action, "start");
});

test("a first press exactly at maxTapMs still counts as a tap", () => {
  const { h, advance } = atClock();
  press(h, advance, 250);
  advance(350);
  assert.equal(h.keyDown().action, "lock");
});

test("a second tap after the gap window is a fresh press, not a lock", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  advance(351);
  assert.equal(h.keyDown().action, "start");
});

test("thresholds are configurable", () => {
  const { h, advance } = atClock({ maxTapMs: 400, doubleTapGapMs: 600 });
  press(h, advance, 380);
  advance(550);
  assert.equal(h.keyDown().action, "lock");
});

test("enabled:false never locks", () => {
  const { h, advance } = atClock({ enabled: false });
  press(h, advance, 100);
  advance(100);
  assert.equal(h.keyDown().action, "start");
});

test("double-tap to stop just stops — it doesn't lock again", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  advance(150);
  press(h, advance, 100); // lock
  advance(5000);
  assert.deepEqual(press(h, advance, 100), { down: "none", up: "stop" }); // stop tap
  advance(150);
  assert.equal(h.keyDown().action, "start", "second tap is a plain (short, discarded) hold");
  assert.equal(h.locked, false);
});

test("a triple tap locks on the second and stops on the third", () => {
  const { h, advance } = atClock();
  press(h, advance, 80);
  advance(120);
  assert.equal(press(h, advance, 80).down, "lock");
  advance(120);
  assert.deepEqual(press(h, advance, 80), { down: "none", up: "stop" });
  assert.equal(h.locked, false);
});

test("toggle combo presses are never taps (⌥+PgUp twice quickly doesn't lock)", () => {
  const { h, advance } = atClock();
  h.keyDown();
  advance(60);
  assert.equal(h.comboPressed().action, "abort", "the recording this press started is discarded");
  advance(60);
  assert.equal(h.keyUp().action, "stop"); // app no-ops: nothing is recording
  advance(150);
  assert.equal(h.keyDown().action, "start");
  assert.equal(h.comboPressed().action, "abort");
  advance(100);
  h.keyUp();
  assert.equal(h.locked, false);
});

test("a combo while locked toggles without stopping the lock", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  advance(150);
  press(h, advance, 100); // lock
  advance(3000);
  assert.equal(h.keyDown().action, "none");
  advance(80);
  assert.equal(h.comboPressed().action, "none", "locked recording keeps going");
  advance(80);
  assert.equal(h.keyUp().action, "none");
  assert.equal(h.locked, true);
  advance(2000);
  assert.deepEqual(press(h, advance, 100), { down: "none", up: "stop" });
});

test("a combo on the lock press cancels the lock", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  advance(150);
  assert.equal(h.keyDown().action, "lock");
  assert.equal(h.comboPressed().action, "abort");
  assert.equal(h.locked, false);
  advance(100);
  h.keyUp();
  assert.equal(h.locked, false);
});

test("a tap followed by a tap-then-combo does not lock later", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  advance(50);
  h.comboPressed(); // bare toggle key (toggleModifierEnabled=false) between taps
  advance(100);
  assert.equal(h.keyDown().action, "start");
});

test("reset while locked (Esc / max duration) goes back to idle", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  advance(150);
  press(h, advance, 100); // lock
  advance(1000);
  h.reset();
  assert.equal(h.locked, false);
  advance(5000);
  assert.deepEqual(press(h, advance, 2000), { down: "start", up: "stop" });
});

test("reset while the key is down swallows its release", () => {
  const { h, advance } = atClock();
  h.keyDown(); // hold, then Esc
  advance(500);
  h.reset();
  advance(500);
  assert.equal(h.keyUp().action, "none");
  advance(100);
  assert.equal(h.keyDown().action, "start", "no double-tap candidate survives a reset");
});

test("reset forgets a pending double-tap candidate", () => {
  const { h, advance } = atClock();
  press(h, advance, 100);
  h.reset();
  advance(100);
  assert.equal(h.keyDown().action, "start");
});

test("repeat keydowns while held don't change anything", () => {
  const { h, advance } = atClock();
  assert.equal(h.keyDown().action, "start");
  assert.equal(h.keyDown().action, "start", "idempotent start (mirrors old startCapture-on-every-keydown)");
  advance(2000);
  assert.equal(h.keyUp().action, "stop");

  press(h, advance, 100);
  advance(100);
  assert.equal(h.keyDown().action, "lock");
  assert.equal(h.keyDown().action, "none");
  h.keyUp();
  assert.equal(h.locked, true);
});

test("a keyup with no keydown is ignored", () => {
  const { h } = atClock();
  assert.equal(h.keyUp().action, "none");
  assert.equal(h.keyDown().action, "start");
});
