// Read aloud (D57): the pure text side — clean, detect language, split, voices, WAV join —
// and the HTTP client against an in-process 127.0.0.1 server. No Kokoro, no uv.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cleanForSpeech, detectLang, joinWavs, probeTts, splitForSpeech, synthesize, voiceFor } from "../src/tts.js";

test("cleanForSpeech drops markdown, code and URLs, keeps paragraphs", () => {
  const md = "# Title\n\nSome **bold** and _soft_ text with `code` and a [link](https://x.y/z).\n\n```js\nlet a = 1;\n```\n- item one\n- item two\nSee https://example.com/page now.";
  assert.equal(cleanForSpeech(md), "Title\n\nSome bold and soft text with code and a link.\n\nitem one\nitem two\nSee link now.");
  assert.equal(cleanForSpeech(""), "");
  assert.equal(cleanForSpeech("snake_case_name stays"), "snake_case_name stays");
});

test("detectLang tells Portuguese from English", () => {
  assert.equal(detectLang("Eu queria que você lesse esse texto em voz alta, por favor."), "pt");
  assert.equal(detectLang("I would like you to read this text out loud, please, and then stop."), "en");
  assert.equal(detectLang("Jira"), "pt"); // tie → fallback
  assert.equal(detectLang("Jira", "en"), "en");
});

test("splitForSpeech: sentences, short first chunk, nothing over maxChars", () => {
  const long = "Primeira frase curta. " + "Esta é uma frase bem comprida, com muitas vírgulas, que continua, e continua, e continua sem parar por um bom tempo até passar do limite. ".repeat(3) + "Fim!";
  const chunks = splitForSpeech(long, { maxChars: 80, firstMax: 40 });
  assert.equal(chunks[0].text, "Primeira frase curta.");
  assert.ok(chunks.every((c) => c.text.length <= 80), JSON.stringify(chunks.map((c) => c.text.length)));
  assert.equal(chunks.at(-1).text, "Fim!");
  assert.equal(chunks.map((c) => c.text).join(" ").replace(/\s+/g, " "), long.trim().replace(/\s+/g, " "));
});

test("splitForSpeech: a long first sentence is cut so the voice starts fast", () => {
  const chunks = splitForSpeech("Quando eu colar um texto muito grande aqui, com várias partes, o app precisa começar a falar logo, sem esperar tudo.", { firstMax: 50 });
  assert.ok(chunks[0].text.length <= 50, chunks[0].text);
  assert.ok(chunks.length >= 2);
});

test("splitForSpeech marks paragraph starts", () => {
  const chunks = splitForSpeech("One. Two.\n\nThree.");
  assert.deepEqual(chunks.map((c) => [c.text, c.para]), [["One.", true], ["Two.", false], ["Three.", true]]);
  assert.deepEqual(splitForSpeech("   \n ```x```"), []);
});

test("voiceFor picks the Kokoro voice and language code", () => {
  assert.deepEqual(voiceFor("pt"), { engine: "kokoro", voice: "pf_dora", lang: "pt-br" });
  assert.deepEqual(voiceFor("en"), { engine: "kokoro", voice: "af_heart", lang: "en-us" });
  assert.deepEqual(voiceFor("en", { voices: { en: "am_michael" } }), { engine: "kokoro", voice: "am_michael", lang: "en-us" });
  // D58: a language with a voice clone uses Qwen3-TTS; the others keep Kokoro.
  assert.deepEqual(voiceFor("pt", {}, ["pt"]), { engine: "qwen", voice: "clone", lang: "pt" });
  assert.deepEqual(voiceFor("en", {}, ["pt"]), { engine: "kokoro", voice: "af_heart", lang: "en-us" });
});

function wav(samples, rate = 24000) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(s, i * 2));
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test("joinWavs concatenates with a silent gap and fixes the sizes", () => {
  const out = joinWavs([wav([1, 2]), wav([3])], { gapMs: 1000 / 24000 * 2 }); // 2-sample gap
  assert.equal(out.readUInt32LE(40), (2 + 2 + 1) * 2);
  assert.equal(out.readUInt32LE(4), 36 + 10);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => out.readInt16LE(44 + i * 2)), [1, 2, 0, 0, 3]);
  assert.equal(joinWavs([]).length, 0);
});

test("synthesize posts JSON and returns the WAV; errors carry the server message", async () => {
  let got = null;
  const srv = createServer((req, res) => {
    if (req.method === "GET") return res.end("ok");
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      got = JSON.parse(b);
      if (got.text === "bad") {
        res.statusCode = 500;
        return res.end("boom");
      }
      res.end(wav([7]));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    assert.equal(await probeTts(port), true);
    const out = await synthesize("Olá.", { port, voice: "pf_dora", lang: "pt-br" });
    assert.deepEqual(got, { text: "Olá.", engine: "kokoro", voice: "pf_dora", lang: "pt-br", speed: 1 });
    assert.equal(out.readInt16LE(44), 7);
    await assert.rejects(synthesize("bad", { port, voice: "x", lang: "en-us" }), /tts 500: boom/);
  } finally {
    srv.close();
  }
  assert.equal(await probeTts(port), false);
});

test("TtsServer.cloneLangs: only when both reference files exist", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TtsServer } = await import("../src/tts.js");
  const d = mkdtempSync(join(tmpdir(), "tts-"));
  const clone = { lang: "pt", audio: join(d, "v.wav"), text: join(d, "v.txt"), model: "m" };
  assert.deepEqual(new TtsServer({ clone }).cloneLangs, []);
  writeFileSync(clone.audio, "x");
  assert.deepEqual(new TtsServer({ clone }).cloneLangs, []);
  writeFileSync(clone.text, "x");
  assert.deepEqual(new TtsServer({ clone }).cloneLangs, ["pt"]);
  assert.deepEqual(new TtsServer({}).cloneLangs, []);
});


test("readTtsPrefs / saveTtsPrefs: defaults, merge, bad values", async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readTtsPrefs, saveTtsPrefs } = await import("../src/tts.js");
  const f = join(mkdtempSync(join(tmpdir(), "tts-")), "tts.json");
  assert.deepEqual(readTtsPrefs(f), { speed: 1, ptVoice: "own" });
  writeFileSync(f, '{"speed":1.5}');
  assert.deepEqual(readTtsPrefs(f), { speed: 1.5, ptVoice: "own" }); // old file, only speed
  saveTtsPrefs(f, { ptVoice: "kokoro" });
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { speed: 1.5, ptVoice: "kokoro" });
  saveTtsPrefs(f, { speed: 2 });
  assert.deepEqual(readTtsPrefs(f), { speed: 2, ptVoice: "kokoro" }); // speed keeps the voice
  writeFileSync(f, '{"speed":3,"ptVoice":"x"}');
  assert.deepEqual(readTtsPrefs(f), { speed: 1, ptVoice: "own" });
  writeFileSync(f, "not json");
  assert.deepEqual(readTtsPrefs(f), { speed: 1, ptVoice: "own" });
});
