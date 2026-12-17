// Ordering rules for inline dictation pastes. Pure state machine — no BRAIN_HOME,
// no Electron, no timers. Replays the 2026-09-11 bug: the dictate key dropped
// mid-sentence, so chunk 1's paste fired while the key was already held again for
// chunk 2 (⌘V arrived as ⌥⌘V and pasted nothing, then the clipboard was restored).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PasteQueue } from "../src/paste-queue.js";

/** Queue with a clock we drive by hand, so gap math is deterministic. */
function atClock() {
  let t = 1000;
  const q = new PasteQueue({ now: () => t });
  return { q, advance: (ms) => (t += ms) };
}

test("a normal dictation pastes as soon as its transcript lands", () => {
  const { q } = atClock();
  q.keyDown();
  q.keyUp();
  q.beginInFlight();
  q.push("dá uma olhada agora.");
  assert.equal(q.ready(), false); // still transcribing
  q.endInFlight();
  assert.equal(q.ready(), true);
  assert.deepEqual(q.take(), { text: "dá uma olhada agora.", enhanced: false });
});

test("nothing is pasted while the dictate key is still down", () => {
  const { q } = atClock();
  q.keyDown();
  q.beginInFlight();
  q.push("first chunk");
  q.endInFlight();
  assert.equal(q.ready(), false, "key is held — a ⌘V now would arrive as ⌥⌘V");
  q.keyUp();
  assert.equal(q.ready(), true);
});

test("a hold that splits in two pastes once, in spoken order", () => {
  const { q, advance } = atClock();

  // chunk 1: key drops mid-sentence
  q.keyDown();
  advance(2709);
  q.keyUp();
  q.beginInFlight();

  // chunk 2: re-pressed 400ms later, while chunk 1 is still transcribing
  advance(400);
  const second = q.keyDown();
  assert.equal(second.gapMs, 400, "gap exposes the dropped key");

  // chunk 1 comes back mid-hold — must NOT paste
  q.push("Preciso que você aplique todas as correções que já");
  q.endInFlight();
  assert.equal(q.ready(), false);

  advance(7285);
  q.keyUp();
  q.beginInFlight();
  assert.equal(q.ready(), false, "chunk 2 is still transcribing");

  q.push("entendeu e tem certeza.");
  q.endInFlight();

  assert.equal(q.ready(), true);
  assert.deepEqual(q.take(), {
    text: "Preciso que você aplique todas as correções que já entendeu e tem certeza.",
    enhanced: false,
  });
});

test("the queue empties on take, so the next dictation starts clean", () => {
  const { q } = atClock();
  q.keyDown();
  q.keyUp();
  q.push("one");
  q.take();
  assert.equal(q.size, 0);
  assert.equal(q.ready(), false);
  assert.deepEqual(q.take(), { text: "", enhanced: false });
});

test("gapMs is null on the first press and measures release→press after that", () => {
  const { q, advance } = atClock();
  assert.equal(q.keyDown().gapMs, null);
  q.keyUp();
  advance(5000);
  assert.equal(q.keyDown().gapMs, 5000); // a deliberate second dictation
});

test("auto-repeat keydown/keyup are reported as repeats and change nothing", () => {
  const { q, advance } = atClock();
  q.keyDown();
  advance(50);
  assert.deepEqual(q.keyDown(), { repeat: true, gapMs: null });
  q.keyUp();
  assert.deepEqual(q.keyUp(), { repeat: true });
  advance(300);
  assert.equal(q.keyDown().gapMs, 300, "the repeat keyup did not move lastUpAt");
});

test("blank transcripts are dropped, so 'no speech' never pastes", () => {
  const { q } = atClock();
  q.keyDown();
  q.keyUp();
  assert.equal(q.push(""), false);
  assert.equal(q.push("   \n "), false);
  assert.equal(q.push(null), false);
  assert.equal(q.size, 0);
  assert.equal(q.ready(), false);
});

test("one refined chunk marks the whole paste as refined", () => {
  const { q } = atClock();
  q.keyDown();
  q.keyUp();
  q.push("raw half", false);
  q.push("refined half", true);
  assert.deepEqual(q.take(), { text: "raw half refined half", enhanced: true });
});

test("endInFlight never drops below zero", () => {
  const { q } = atClock();
  q.endInFlight();
  q.endInFlight();
  assert.equal(q.inFlight, 0);
  q.keyDown();
  q.keyUp();
  q.push("text");
  assert.equal(q.ready(), true, "a stray endInFlight must not deadlock the queue");
});
