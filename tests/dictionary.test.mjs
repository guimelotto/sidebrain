import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const { loadDictionary, normalizeDictionary, applyDictionary, dictionaryTerms, dictionaryHint, ensureDictionary } =
  await import("../src/dictionary.js");
after(() => cleanup(home));

const file = join(home, "dictionary.json");
const writeDict = (s) => writeFileSync(file, typeof s === "string" ? s : JSON.stringify(s));

const DICT = normalizeDictionary({
  words: ["Fulana", "DigitalOcean", "CRM", "Acme Corp", "Claude Code", "deploy"],
  replace: {
    "digital ocean": "DigitalOcean",
    "bit bucket": "Bitbucket",
    "cloud code": "Claude Code",
    "ação rápida": "Ação Rápida",
  },
});

test("loadDictionary — missing file → empty dictionary", () => {
  rmSync(file, { force: true });
  assert.deepEqual(loadDictionary(), { words: [], replace: {} });
});

test("loadDictionary — malformed JSON → empty dictionary, no throw", () => {
  writeDict("{ words: [oops");
  assert.deepEqual(loadDictionary(), { words: [], replace: {} });
  writeDict("[1, 2]");
  assert.deepEqual(loadDictionary(), { words: [], replace: {} });
  writeDict("null");
  assert.deepEqual(loadDictionary(), { words: [], replace: {} });
});

test("loadDictionary — reads BRAIN_HOME/dictionary.json, drops bad entries and _comments", () => {
  writeDict({
    _note: "hi",
    words: ["Fulana", " CRM ", "", 42, null, "Fulana"],
    replace: { _comment: "x", "digital ocean": "DigitalOcean", bad: 7, "  ": "x", empty: " " },
  });
  assert.deepEqual(loadDictionary(), {
    words: ["Fulana", "CRM"],
    replace: { "digital ocean": "DigitalOcean" },
  });
});

test("loadDictionary — wrong-typed sections are ignored", () => {
  writeDict({ words: "Fulana", replace: ["a", "b"] });
  assert.deepEqual(loadDictionary(), { words: [], replace: {} });
});

test("applyDictionary — empty dictionary / empty text are no-ops", () => {
  assert.equal(applyDictionary("digital ocean", { words: [], replace: {} }), "digital ocean");
  assert.equal(applyDictionary("digital ocean"), "digital ocean");
  assert.equal(applyDictionary("", DICT), "");
});

test("applyDictionary — replace is case-insensitive and multi-word", () => {
  assert.equal(applyDictionary("sobe no Digital Ocean hoje", DICT), "sobe no DigitalOcean hoje");
  assert.equal(applyDictionary("DIGITAL OCEAN", DICT), "DigitalOcean");
  assert.equal(applyDictionary("digital\n  ocean", DICT), "DigitalOcean"); // any whitespace run
});

test("applyDictionary — words fix casing of exact case-insensitive matches", () => {
  assert.equal(applyDictionary("falei com a fulana", DICT), "falei com a Fulana");
  assert.equal(applyDictionary("o digitalocean caiu", DICT), "o DigitalOcean caiu");
  assert.equal(applyDictionary("no crm e no acme corp", DICT), "no CRM e no Acme Corp");
});

test("applyDictionary — all-lowercase words are hint-only (sentence start stays capitalized)", () => {
  assert.equal(applyDictionary("Deploy amanhã.", DICT), "Deploy amanhã.");
});

test("applyDictionary — whole words only, never inside a word", () => {
  assert.equal(applyDictionary("Crmcrm", DICT), "Crmcrm");
  assert.equal(applyDictionary("crms e crm_x e crm2", DICT), "crms e crm_x e crm2");
  assert.equal(applyDictionary("fulanaes", DICT), "fulanaes");
});

test("applyDictionary — accented letters count as word characters", () => {
  // "crmá" / "çcrm" are single words in Unicode terms — must not match "crm".
  assert.equal(applyDictionary("crmá çcrm ãcrm", DICT), "crmá çcrm ãcrm");
  // Accented phrases match case-insensitively, including accented capitals.
  assert.equal(applyDictionary("uma AÇÃO RÁPIDA agora", DICT), "uma Ação Rápida agora");
  assert.equal(applyDictionary("reação rápida", DICT), "reação rápida"); // "ação" inside "reação"
});

test("applyDictionary — keeps surrounding punctuation", () => {
  assert.equal(
    applyDictionary("(fulana), crm! \"digital ocean\"? cloud code.", DICT),
    '(Fulana), CRM! "DigitalOcean"? Claude Code.',
  );
  assert.equal(applyDictionary("crm-app, fulana's", DICT), "CRM-app, Fulana's");
});

test("applyDictionary — longest phrase wins over a shorter overlapping one", () => {
  const d = normalizeDictionary({
    words: ["Claude"],
    replace: { claude: "Claude", "claude code": "Claude Code", code: "CODE" },
  });
  assert.equal(applyDictionary("abre o claude code agora", d), "abre o Claude Code agora");
  assert.equal(applyDictionary("o claude e o code", d), "o Claude e o CODE");
});

test("applyDictionary — replace wins over words for the same phrase; output isn't re-matched", () => {
  const d = normalizeDictionary({ words: ["Crm"], replace: { crm: "CRM", CRM: "crm x" } });
  // later replace key overrides earlier; result "crm x" is not rewritten again
  assert.equal(applyDictionary("crm", d), "crm x");
  const d2 = normalizeDictionary({ words: ["Foo"], replace: { foo: "FOO" } });
  assert.equal(applyDictionary("foo", d2), "FOO");
});

test("applyDictionary — regex metacharacters in entries are literal", () => {
  const d = normalizeDictionary({ replace: { "c++": "C++", "a.b": "A.B" } });
  assert.equal(applyDictionary("uso c++ e a.b, não axb", d), "uso C++ e A.B, não axb");
});

test("dictionaryTerms / dictionaryHint — words plus replace targets, de-duplicated", () => {
  assert.deepEqual(dictionaryTerms(DICT), [
    "Fulana",
    "DigitalOcean",
    "CRM",
    "Acme Corp",
    "Claude Code",
    "deploy",
    "Bitbucket",
    "Ação Rápida",
  ]);
  const hint = dictionaryHint(DICT);
  assert.match(hint, /Fulana, DigitalOcean, CRM/);
  assert.equal(dictionaryHint({ words: [], replace: {} }), "");
  assert.equal(dictionaryHint(), "");
});

test("the repo dictionary.example.json is valid and non-empty", () => {
  const repo = new URL("../dictionary.example.json", import.meta.url);
  const d = normalizeDictionary(JSON.parse(readFileSync(repo, "utf8")));
  assert.ok(d.words.length > 0);
  assert.equal(applyDictionary("digital ocean", d), "DigitalOcean");
});

test("ensureDictionary — seeds dictionary.json from the example once, never overwrites", () => {
  rmSync(file, { force: true });
  writeFileSync(join(home, "dictionary.example.json"), JSON.stringify({ words: ["Example"] }));
  assert.equal(ensureDictionary(), file);
  assert.deepEqual(loadDictionary().words, ["Example"]);
  writeDict({ words: ["Mine"] });
  ensureDictionary();
  assert.deepEqual(loadDictionary().words, ["Mine"]);
  rmSync(join(home, "dictionary.example.json"));
  rmSync(file);
  ensureDictionary(); // no example, no file → still no crash, nothing created
  assert.equal(existsSync(file), false);
});
