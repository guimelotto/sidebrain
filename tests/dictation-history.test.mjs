import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, load, cleanup } from "./helpers.mjs";

// One home per test FILE (node --test isolates files in separate processes, and
// config.js is a cached singleton bound to BRAIN_HOME at first import — so a second
// freshHome() in the same file would NOT rebind it). We vary behaviour via the
// explicit `limit` arg and by mutating the live config object, not by re-homing.
const home = freshHome();
const { dictationHistory } = await load();
const { config } = await import("../src/config.js");
const { saveDictation, recentDictations, recordingsDir, updateDictation, dictationWavPath } = dictationHistory;

after(() => cleanup(home));

// Wipe the recordings dir so each test starts from a known-empty state.
function resetDir() {
  rmSync(recordingsDir(), { recursive: true, force: true });
}
// Throwaway source WAV (contents irrelevant — we only assert on the copy).
function makeWav(name) {
  const p = join(home, name);
  writeFileSync(p, `fake-audio-${name}`);
  return p;
}
function wavCount() {
  try {
    return readdirSync(recordingsDir()).filter((f) => f.endsWith(".wav")).length;
  } catch {
    return 0;
  }
}
// Deterministic, ordered timestamps — no Date() needed, and distinct so WAV
// filenames (derived from ts) don't collide.
function ts(i) {
  return `2026-07-13T18:${String(i).padStart(2, "0")}:00.000Z`;
}

test("saveDictation copies the WAV and records a manifest entry", () => {
  resetDir();
  const entry = saveDictation({
    wavPath: makeWav("a.wav"),
    text: "hello world",
    raw: "hello world",
    lang: "en",
    enhanced: false,
    ts: ts(0),
    limit: 10,
  });
  assert.equal(entry.text, "hello world");
  assert.equal(entry.lang, "en");
  assert.equal(entry.enhanced, false);
  // WAV named from a filesystem-safe timestamp (colons/dots → dashes) and copied in.
  assert.equal(entry.wav, "2026-07-13T18-00-00-000Z.wav");
  assert.ok(existsSync(join(recordingsDir(), entry.wav)));
});

test("recentDictations returns newest-first, capped at the requested count", () => {
  resetDir();
  saveDictation({ wavPath: makeWav("b.wav"), text: "first", ts: ts(1), limit: 10 });
  saveDictation({ wavPath: makeWav("c.wav"), text: "second", ts: ts(2), limit: 10 });
  saveDictation({ wavPath: makeWav("d.wav"), text: "third", ts: ts(3), limit: 10 });
  const recent = recentDictations(2);
  assert.equal(recent.length, 2);
  assert.deepEqual(recent.map((r) => r.text), ["third", "second"]);
});

test("history trims to the limit and deletes rotated-out WAVs", () => {
  resetDir();
  for (let i = 0; i < 5; i++) {
    saveDictation({ wavPath: makeWav(`rot${i}.wav`), text: `n${i}`, ts: ts(10 + i), limit: 3 });
  }
  const recent = recentDictations(10);
  assert.equal(recent.length, 3, "manifest trimmed to limit");
  assert.deepEqual(recent.map((r) => r.text), ["n4", "n3", "n2"]);
  assert.equal(wavCount(), 3, "only the retained WAVs remain on disk");
});

test("keepAudio=false records the transcript but keeps no WAV", () => {
  resetDir();
  config.dictate.keepAudio = false;
  try {
    const entry = saveDictation({ wavPath: makeWav("keep.wav"), text: "no audio kept", ts: ts(20), limit: 10 });
    assert.equal(entry.wav, null);
    assert.equal(entry.text, "no audio kept");
    assert.equal(wavCount(), 0);
  } finally {
    config.dictate.keepAudio = true; // restore for later tests
  }
});

test("missing wavPath yields a text-only entry (no crash)", () => {
  resetDir();
  const entry = saveDictation({ text: "typed, not recorded", ts: ts(30), limit: 10 });
  assert.equal(entry.wav, null);
  assert.equal(entry.text, "typed, not recorded");
  assert.equal(wavCount(), 0);
});

test("updateDictation rewrites the entry in place and keeps its WAV (re-paste in other language)", () => {
  resetDir();
  saveDictation({ wavPath: makeWav("old.wav"), text: "older", lang: "pt", ts: ts(40), limit: 10 });
  const last = saveDictation({ wavPath: makeWav("wrong.wav"), text: "wrong lang", raw: "wrong lang", lang: "pt", ts: ts(41), limit: 10 });
  const updated = updateDictation(last.ts, { text: "right lang", raw: "right lang", lang: "en", enhanced: false });
  assert.equal(updated.lang, "en");
  assert.equal(updated.wav, last.wav, "same audio file");
  const recent = recentDictations(10);
  assert.equal(recent.length, 2, "no duplicate entry");
  assert.deepEqual(recent.map((r) => [r.text, r.lang]), [["right lang", "en"], ["older", "pt"]]);
  assert.ok(dictationWavPath(recent[0]), "WAV still on disk");
});

test("updateDictation returns null once the entry has rotated out", () => {
  resetDir();
  assert.equal(updateDictation(ts(99), { text: "x" }), null);
});

test("dictationWavPath is null for a text-only entry", () => {
  resetDir();
  const entry = saveDictation({ text: "no audio", ts: ts(50), limit: 10 });
  assert.equal(dictationWavPath(entry), null);
});

// --- long text log (D47) ---------------------------------------------------------
test("dictation log — saves, re-pastes and corrections merge per ts; old records pruned", async () => {
  const h = await import("../src/dictation-history.js");
  const { rmSync } = await import("node:fs");
  rmSync(h.dictationLogPath(), { force: true });
  const ts = new Date().toISOString();
  h.saveDictation({ text: "no gira", raw: "no gira", lang: "pt", ts });
  h.updateDictation(ts, { text: "on the gira", lang: "en" });
  h.markCorrected(ts, "no Jira");
  const log = h.readDictationLog();
  const mine = log.find((r) => r.ts === ts);
  assert.equal(mine.text, "on the gira");
  assert.equal(mine.lang, "en");
  assert.equal(mine.corrected, "no Jira");
  assert.equal(h.recentDictations(1)[0].corrected, "no Jira");

  const old = "2020-01-01T00:00:00.000Z";
  h.appendDictationLog({ ts: old, text: "old" }, { days: 100000 });
  assert.ok(h.readDictationLog().some((r) => r.ts === old));
  h.appendDictationLog({ ts: new Date().toISOString(), text: "new" }, { days: 90 });
  assert.ok(!h.readDictationLog().some((r) => r.ts === old));
  assert.equal(h.readDictationLog({ sinceDays: 1 }).every((r) => Date.parse(r.ts) > Date.now() - 86400000), true);
});

test("dictation log — keeps what whisper heard before the dictionary", async () => {
  const h = await import("../src/dictation-history.js");
  const ts = new Date(Date.now() + 1000).toISOString();
  h.saveDictation({ text: "o Jira", raw: "o Jira", heard: "o jira", lang: "pt", ts });
  assert.equal(h.readDictationLog().find((r) => r.ts === ts).heard, "o jira");
});

test("dictation history — keeps the doubt list in the entry and the log", async () => {
  const h = await import("../src/dictation-history.js");
  const ts = new Date(Date.now() + 2000).toISOString();
  const doubts = [{ word: "gira", p: 0.31 }];
  h.saveDictation({ text: "o gira", raw: "o gira", doubts, lang: "pt", ts });
  assert.deepEqual(h.recentDictations(1)[0].doubts, doubts);
  assert.deepEqual(h.readDictationLog().find((r) => r.ts === ts).doubts, doubts);
});
