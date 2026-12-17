import { test } from "node:test";
import assert from "node:assert/strict";
import { freshHome } from "./helpers.mjs";

freshHome();
const { editDistance, nameCandidates, buildNamesSystem, acceptNameFixes, fixNames } = await import("../src/names.js");
const T = ["Jira", "Karyson", "Claude Code", "AcmeCloud", "CRM", "Bitbucket"];

test("editDistance", () => {
  assert.equal(editDistance("gira", "jira"), 1);
  assert.equal(editDistance("", "abc"), 3);
  assert.equal(editDistance("same", "same"), 0);
});

test("nameCandidates — sound-alikes and doubts call Claude, plain text doesn't", () => {
  assert.equal(nameCandidates("abre o card no gira", T), true);
  assert.equal(nameCandidates("deploy no acme cloud", T), true);
  assert.equal(nameCandidates("manda pro bit bucket", T), true);
  assert.equal(nameCandidates("como está meu dia?", T), false);
  assert.equal(nameCandidates("abre o Jira", T), false); // already right
  assert.equal(nameCandidates("como está meu dia?", T, [{ word: "dia", p: 0.3 }]), true);
  assert.equal(nameCandidates("ambos", ["MB"]), false); // short terms never trigger
});

test("buildNamesSystem — terms, doubts, the gira example, no-other-changes rule", () => {
  const s = buildNamesSystem({ language: "pt", terms: ["Jira"], doubts: [{ word: "gira", p: 0.3 }] });
  assert.match(s, /Portuguese/);
  assert.match(s, /Known names and terms .*: Jira\./);
  assert.match(s, /unsure of: gira\./);
  assert.match(s, /a roda gira/);
  assert.match(s, /Do not change anything else/);
});

test("acceptNameFixes — keeps swaps into a known term, original punctuation kept", () => {
  assert.deepEqual(acceptNameFixes("abre o card no gira, por favor.", "Abre o card no Jira, por favor!", T), {
    text: "abre o card no Jira, por favor.",
    swaps: [{ from: "gira", to: "Jira" }],
  });
  assert.deepEqual(acceptNameFixes("usa o cloud code aqui", "usa o Claude Code aqui", T).text, "usa o Claude Code aqui");
});

test("acceptNameFixes — any other edit is thrown away", () => {
  assert.equal(acceptNameFixes("a roda gira sem parar", "a roda gira sem parar", T).text, "a roda gira sem parar");
  assert.equal(acceptNameFixes("isso é bom", "isso é ótimo", T).text, "isso é bom");
  assert.equal(acceptNameFixes("fala com o Harrison", "Fala com o Karyson amanhã", T).text, "fala com o Harrison");
  assert.equal(acceptNameFixes("oi", "", T).text, "oi");
});

test("fixNames — no API key → no call, text unchanged", async () => {
  const r = await fixNames("abre o gira", { language: "pt", dictionary: { words: T, replace: {} } });
  assert.deepEqual(r, { text: "abre o gira", swaps: [], called: false, cost: 0 });
});

test("acceptNameFixes — a swap must sound alike, or be a word whisper doubted", async () => {
  const { soundsAlike } = await import("../src/names.js");
  assert.equal(soundsAlike("gira", "Jira"), true);
  assert.equal(soundsAlike("Harrison", "Karyson"), false);
  assert.equal(acceptNameFixes("o Harrison Ford", "o Karyson Ford", T).text, "o Harrison Ford");
  assert.equal(acceptNameFixes("o Harrison falou", "o Karyson falou", T, [{ word: "Harrison", p: 0.3 }]).text, "o Karyson falou");
  assert.equal(acceptNameFixes("o crm", "o CRM", T).text, "o CRM"); // case-only fix always ok
});
