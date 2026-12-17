import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const L = await import("../src/learn.js");
const { loadDictionary } = await import("../src/dictionary.js");
after(() => cleanup(home));

test("buildLearnInput — known terms, corrections, heard/pasted/corrected/doubts, newest kept on budget", () => {
  const log = [
    { ts: "1", lang: "pt", heard: "velho demais", text: "velho demais" },
    { ts: "2", lang: "pt", heard: "abre o gira", text: "abre o gira", corrected: "abre o Jira", doubts: [{ word: "gira", p: 0.31 }] },
  ];
  const s = L.buildLearnInput({ log, corrections: [{ before: "o gira", after: "o Jira" }], terms: ["CRM"], whisperPrompt: "Jira." });
  assert.match(s, /Known terms .*: CRM\./);
  assert.match(s, /vocabulary hint today: Jira\./);
  assert.match(s, /before: o gira\n {2}after: {2}o Jira/);
  assert.match(s, /corrected by the person: abre o Jira/);
  assert.match(s, /unsure: gira \(31%\)/);
  const small = L.buildLearnInput({ log, maxChars: 200 });
  assert.match(small, /abre o gira/);
  assert.doesNotMatch(small, /velho demais/);
});

test("parseSuggestions — fences, bad items, known terms, risky replaces dropped", () => {
  const out = "```json\n" + JSON.stringify({
    suggestions: [
      { kind: "term", to: "Karyson", why: "name" },
      { kind: "term", to: "CRM", why: "known" },
      { kind: "prompt", to: "Jira", why: "in hint already" },
      { kind: "prompt", to: "Terraform", why: "jargon" },
      { kind: "replace", from: "clode code", to: "Claude Code", why: "always" },
      { kind: "replace", from: "roda", to: "Rhoda", why: "kept on purpose" },
      { kind: "replace", from: "ab", to: "AB", why: "too short" },
      { kind: "nope", to: "x" },
      { kind: "term", to: "Karyson", why: "dupe" },
      { kind: "term" },
    ],
  }) + "\n```";
  const s = L.parseSuggestions(out, { terms: ["CRM"], whisperPrompt: "Jira, CI.", corrections: [{ after: "a roda gira" }] });
  assert.deepEqual(s.map((x) => `${x.kind}:${x.from || ""}>${x.to}`), [
    "term:>Karyson",
    "prompt:>Terraform",
    "replace:clode code>Claude Code",
  ]);
  assert.deepEqual(L.parseSuggestions("not json"), []);
});

test("merge + decide — pending, apply to dictionary and whisper prompt, rejected never return", () => {
  writeFileSync(join(home, "dictionary.json"), JSON.stringify({ _note: "x", words: ["CRM"], replace: {} }));
  writeFileSync(join(home, "config.local.json"), JSON.stringify({ app: { device: ":Mic" }, whisper: { prompt: "CI, deploy." } }));
  const found = [
    { kind: "term", to: "Karyson", why: "", evidence: [] },
    { kind: "replace", from: "clode code", to: "Claude Code", why: "", evidence: [] },
    { kind: "prompt", to: "Terraform", why: "", evidence: [] },
    { kind: "term", to: "Grafana", why: "", evidence: [] },
  ];
  const added = L.mergeSuggestions(found, { lastTs: "2026-11-25T00:00:00Z" });
  assert.deepEqual(added.map((s) => s.id), [1, 2, 3, 4]);
  assert.equal(L.pendingSuggestions().length, 4);

  const r = L.decideSuggestions({ apply: [1, 2, 3], reject: [4] });
  assert.equal(r.applied.length, 3);
  assert.equal(r.rejected.length, 1);
  const dict = loadDictionary();
  assert.ok(dict.words.includes("Karyson"));
  assert.equal(dict.replace["clode code"], "Claude Code");
  const local = JSON.parse(readFileSync(join(home, "config.local.json"), "utf8"));
  assert.equal(local.whisper.prompt, "Terraform, CI, deploy.");
  assert.equal(local.app.device, ":Mic");
  assert.equal(L.pendingSuggestions().length, 0);

  // Seen before (applied or rejected) → not offered again.
  assert.deepEqual(L.mergeSuggestions(found), []);
  assert.equal(L.readLearnState().lastTs, "2026-11-25T00:00:00Z");
});

test("runLearn — no API key → clear error, no call", async () => {
  await assert.rejects(() => L.runLearn(), /ANTHROPIC_API_KEY/);
});
