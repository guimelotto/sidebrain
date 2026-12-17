import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const { wordChanges, recordCorrection, readCorrections } = await import("../src/corrections.js");
const { addToDictionary, loadDictionary } = await import("../src/dictionary.js");
after(() => cleanup(home));

test("wordChanges — a misheard word, edge punctuation ignored", () => {
  assert.deepEqual(wordChanges("abre o card no gira, por favor", "abre o card no Jira, por favor"), [
    { from: "gira", to: "Jira" },
  ]);
});

test("wordChanges — names, multi-word runs, repeats collapse", () => {
  assert.deepEqual(wordChanges("fala com o Harrison e o Harrison", "fala com o Karyson e o Karyson"), [
    { from: "Harrison", to: "Karyson" },
  ]);
  assert.deepEqual(wordChanges("usa o cloud code aqui", "usa o Claude Code aqui"), [
    { from: "cloud code", to: "Claude Code" },
  ]);
});

test("wordChanges — inserts, deletes, punctuation-only and long rewrites are skipped", () => {
  assert.deepEqual(wordChanges("eu vou lá", "eu vou lá amanhã"), []);
  assert.deepEqual(wordChanges("eu vou lá agora", "eu vou lá"), []);
  assert.deepEqual(wordChanges("ok, feito", "ok feito."), []);
  assert.deepEqual(wordChanges("a b c d e f", "u v w x y z"), []);
  assert.deepEqual(wordChanges("", "algo"), []);
});

test("recordCorrection — appends to data/corrections.jsonl, readCorrections reads it back", () => {
  const r = recordCorrection({ ts: "t1", lang: "pt", before: "no gira", after: "no Jira", now: "2026-11-25T00:00:00Z" });
  assert.deepEqual(r.changes, [{ from: "gira", to: "Jira" }]);
  writeFileSync(join(home, "data", "corrections.jsonl"), readFileSync(join(home, "data", "corrections.jsonl"), "utf8") + "{broken\n");
  const all = readCorrections();
  assert.equal(all.length, 1);
  assert.equal(all[0].after, "no Jira");
});

test("addToDictionary — case fix → words, others → replace, keeps comments, never overwrites", () => {
  writeFileSync(join(home, "dictionary.json"), JSON.stringify({ _note: "keep me", words: ["CRM"], replace: { "bit bucket": "Bitbucket" } }));
  const added = addToDictionary([
    { from: "jira", to: "Jira" },
    { from: "Harrison", to: "Karyson" },
    { from: "bit bucket", to: "Something Else" },
    { from: "crm", to: "CRM" },
    { from: "x", to: "x" },
  ]);
  assert.deepEqual(added, [
    { kind: "word", from: "jira", to: "Jira" },
    { kind: "replace", from: "harrison", to: "Karyson" },
  ]);
  const raw = JSON.parse(readFileSync(join(home, "dictionary.json"), "utf8"));
  assert.equal(raw._note, "keep me");
  assert.equal(raw.replace["bit bucket"], "Bitbucket");
  assert.deepEqual(loadDictionary().words, ["CRM", "Jira"]);
  assert.deepEqual(addToDictionary([{ from: "harrison", to: "Karyson" }]), []);
});
