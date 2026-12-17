import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshHome, load, cleanup } from "./helpers.mjs";

const home = freshHome();
const { dictate } = await load();
const { buildEnhanceSystem, languageName, enhanceText } = dictate;
after(() => cleanup(home));

test("languageName maps codes to human names", () => {
  assert.equal(languageName("en"), "English");
  assert.equal(languageName("pt"), "Portuguese");
  assert.equal(languageName("auto"), "the same language");
  assert.equal(languageName("de"), "de"); // unknown → passthrough
});

test("buildEnhanceSystem — blank custom prompt falls back to the built-in default", () => {
  const s = buildEnhanceSystem({ language: "en", customPrompt: "" });
  assert.match(s, /dictation cleanup assistant/i);
  assert.match(s, /English/); // {language} substituted
  assert.doesNotMatch(s, /\{language\}/);
});

test("buildEnhanceSystem — whitespace-only custom prompt also falls back", () => {
  const s = buildEnhanceSystem({ language: "pt", customPrompt: "   " });
  assert.match(s, /dictation cleanup assistant/i);
  assert.match(s, /Portuguese/);
});

test("buildEnhanceSystem — custom prompt is used verbatim, with {language} substituted", () => {
  const s = buildEnhanceSystem({ language: "pt", customPrompt: "Make it formal {language}." });
  assert.equal(s, "Make it formal Portuguese.");
});

test("buildEnhanceSystem — custom prompt without the token is left as-is", () => {
  const s = buildEnhanceSystem({ language: "en", customPrompt: "Fix grammar only." });
  assert.equal(s, "Fix grammar only.");
});

test("enhanceText without an API key returns the raw text (offline fallback)", async () => {
  const r = await enhanceText("olha só o teste", { language: "pt" });
  assert.equal(r.provider, "none");
  assert.equal(r.output, "olha só o teste"); // pasted as whisper heard it
  assert.equal(r.cost, 0);
});

test("buildEnhanceSystem — dictionary terms are appended as a separate section", () => {
  const s = buildEnhanceSystem({
    language: "pt",
    customPrompt: "Fix grammar only.",
    dictionary: { words: ["Fulana"], replace: { "digital ocean": "DigitalOcean" } },
  });
  assert.ok(s.startsWith("Fix grammar only.\n\n")); // owner prompt untouched, first
  assert.match(s, /Fulana, DigitalOcean/);
});

test("buildEnhanceSystem — empty or absent dictionary adds nothing", () => {
  const empty = { words: [], replace: {} };
  assert.equal(buildEnhanceSystem({ customPrompt: "Fix.", dictionary: empty }), "Fix.");
  assert.equal(buildEnhanceSystem({ customPrompt: "Fix." }), "Fix.");
});
