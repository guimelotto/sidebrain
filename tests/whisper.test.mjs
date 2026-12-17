// whisper.cpp helpers (src/whisper.js): arg builders, language clamp, response parsing,
// WAV sniffing — all pure. postInference runs against an in-process 127.0.0.1 server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  chooseLanguage,
  cleanTranscript,
  cliArgs,
  dropRepeats,
  frameRms,
  inferenceFields,
  isWhisperWav,
  languageCode,
  multipartBody,
  parseCliDetection,
  parseInferenceResponse,
  parseWhisperJson,
  planChunks,
  postInference,
  serverArgs,
  vadArgs,
} from "../src/whisper.js";
import { pcmToWav } from "../src/mic-buffer.js";

test("cleanTranscript collapses whisper's per-segment newlines", () => {
  assert.equal(cleanTranscript(" Oi, tudo bem?\n E você?\n"), "Oi, tudo bem? E você?");
  assert.equal(cleanTranscript(""), "");
  assert.equal(cleanTranscript(undefined), "");
});

test("vadArgs: on only when enabled AND the model file exists", () => {
  assert.deepEqual(vadArgs({ vad: true, vadModel: "/m/vad.bin", vadModelExists: true }), ["--vad", "-vm", "/m/vad.bin"]);
  assert.deepEqual(vadArgs({ vad: true, vadModel: "/m/vad.bin", vadModelExists: false }), []);
  assert.deepEqual(vadArgs({ vad: false, vadModel: "/m/vad.bin", vadModelExists: true }), []);
});

test("cliArgs: pinned transcription keeps -l, -otxt and the prompt; detect mode uses -dl without -np", () => {
  const vad = ["--vad", "-vm", "v.bin"];
  const a = cliArgs({ model: "m.bin", wav: "a.wav", language: "pt", prefix: "/t/out", prompt: " Alice ", vad });
  assert.deepEqual(a, ["-m", "m.bin", "-f", "a.wav", "-l", "pt", "-nt", "-np", "-otxt", "-of", "/t/out", ...vad, "--prompt", "Alice"]);
  assert.ok(!cliArgs({ model: "m", wav: "a", language: "en", prefix: "p" }).includes("--prompt"));
  const d = cliArgs({ model: "m.bin", wav: "a.wav", detect: true, vad });
  assert.deepEqual(d, ["-m", "m.bin", "-f", "a.wav", "-l", "auto", "-dl", ...vad]);
  assert.ok(!d.includes("-np"), "-np would silence the detection line on stderr");
  const j = cliArgs({ model: "m.bin", wav: "a.wav", language: "en", prefix: "/t/out", vad, json: true });
  assert.deepEqual(j, ["-m", "m.bin", "-f", "a.wav", "-l", "en", "-np", "-oj", "-of", "/t/out", ...vad]);
});

test("parseWhisperJson: segments in ms, text cleaned, empty ones dropped", () => {
  const raw = JSON.stringify({
    transcription: [
      { offsets: { from: 0, to: 1520 }, text: " Primeira frase.\n" },
      { offsets: { from: 1600, to: 1700 }, text: "   " },
      { offsets: { from: 7840, to: 10440 }, text: " Segunda frase." },
    ],
  });
  assert.deepEqual(parseWhisperJson(raw), [
    { start: 0, end: 1520, text: "Primeira frase." },
    { start: 7840, end: 10440, text: "Segunda frase." },
  ]);
  assert.deepEqual(parseWhisperJson({}), []);
});

test("serverArgs binds 127.0.0.1 and matches whisper-cli's beam defaults", () => {
  const a = serverArgs({ model: "m.bin", port: 9000, vad: ["--vad", "-vm", "v.bin"] });
  assert.equal(a[a.indexOf("--host") + 1], "127.0.0.1");
  assert.equal(a[a.indexOf("--port") + 1], "9000");
  assert.equal(a[a.indexOf("-bs") + 1], "5");
  assert.equal(a[a.indexOf("-bo") + 1], "5");
  assert.ok(a.includes("--vad"));
  assert.equal(serverArgs({ model: "m" })[serverArgs({ model: "m" }).indexOf("--port") + 1], "8178");
});

test("inferenceFields: pinned vs detect; never sends a per-request vad flag", () => {
  const p = inferenceFields({ language: "pt", prompt: "  " });
  assert.deepEqual(p, { language: "pt", response_format: "json", beam_size: "5", best_of: "5" });
  assert.equal(inferenceFields({ language: "en", prompt: "Alice" }).prompt, "Alice");
  assert.deepEqual(inferenceFields({ detect: true }), { language: "auto", detect_language: "true", response_format: "json" });
  assert.equal(inferenceFields({ detect: true, probabilities: true }).response_format, "verbose_json");
  for (const f of [p, inferenceFields({ detect: true })]) assert.ok(!("vad" in f));
});

test("languageCode maps whisper names and passes codes through", () => {
  assert.equal(languageCode("portuguese"), "pt");
  assert.equal(languageCode("English"), "en");
  assert.equal(languageCode("pt"), "pt");
  assert.equal(languageCode("klingon"), null);
  assert.equal(languageCode(null), null);
});

test("chooseLanguage clamps detection to the allowed list", () => {
  const allowed = ["en", "pt"];
  assert.equal(chooseLanguage({ detected: "pt", allowed }), "pt");
  assert.equal(chooseLanguage({ detected: "portuguese", allowed }), "pt");
  // off-list: most probable allowed one wins…
  assert.equal(chooseLanguage({ detected: "gl", probabilities: { gl: 0.6, pt: 0.3, en: 0.05 }, allowed }), "pt");
  // …else the first allowed
  assert.equal(chooseLanguage({ detected: "es", probabilities: { es: 0.99 }, allowed }), "en");
  assert.equal(chooseLanguage({ detected: null, allowed: ["pt", "en"] }), "pt");
  // no list configured → trust whisper
  assert.equal(chooseLanguage({ detected: "es", allowed: [] }), "es");
});

test("parseCliDetection reads whisper-cli's stderr line", () => {
  const err = "whisper_full: VAD is enabled\nwhisper_full_with_state: auto-detected language: pt (p = 0.999444)\n";
  assert.deepEqual(parseCliDetection(err), { language: "pt", p: 0.999444 });
  assert.equal(parseCliDetection("nothing here"), null);
});

test("parseInferenceResponse: text, detected language, errors", () => {
  assert.deepEqual(parseInferenceResponse(200, JSON.stringify({ text: " Oi.\n Tudo?\n" })), {
    text: "Oi. Tudo?",
    language: null,
    probabilities: null,
    tokens: [],
    segments: [],
  });
  assert.equal(parseInferenceResponse(200, '{"text":"","language":"portuguese"}').language, "pt");
  const v = parseInferenceResponse(
    200,
    JSON.stringify({ text: "", detected_language: "galician", language_probabilities: { gl: 0.6, pt: 0.4 } }),
  );
  assert.equal(v.language, "gl");
  assert.deepEqual(v.probabilities, { gl: 0.6, pt: 0.4 });
  assert.throws(() => parseInferenceResponse(500, '{"error":"failed to process audio"}'), /failed to process audio/);
  assert.throws(() => parseInferenceResponse(400, "Invalid request"), /bad response/);
});

test("parseInferenceResponse: verbose_json segments → ms, empty ones dropped", () => {
  const v = parseInferenceResponse(
    200,
    JSON.stringify({
      text: "a b",
      segments: [
        { start: 0, end: 2.48, text: " você manda" },
        { start: 2.48, end: 3, text: "  " },
        { start: 9.09, end: 11.13, text: " né?" },
      ],
    }),
  );
  assert.deepEqual(v.segments, [
    { start: 0, end: 2480, text: "você manda" },
    { start: 9090, end: 11130, text: "né?" },
  ]);
  // -nt server output has segments without times: ignored, not NaN
  assert.deepEqual(parseInferenceResponse(200, JSON.stringify({ text: "x", segments: [{ text: "x" }] })).segments, []);
});

test("inferenceFields: timestamps turns them back on per request (server runs -nt)", () => {
  const f = inferenceFields({ language: "pt", timestamps: true });
  assert.equal(f.response_format, "verbose_json");
  assert.equal(f.no_timestamps, "false");
  assert.equal(inferenceFields({ language: "pt" }).response_format, "json");
});

test("frameRms: per-50 ms RMS of s16 PCM", () => {
  const pcm = Buffer.alloc(800 * 2 * 2); // two 50 ms frames
  for (let i = 800; i < 1600; i++) pcm.writeInt16LE(1000, i * 2);
  assert.deepEqual([...frameRms(pcm)], [0, 1000]);
});

test("planChunks: ≤ maxMs, cut at the quietest frame, silent chunks skipped", () => {
  // 100 frames of 50 ms = 5 s. Loud everywhere except a dip at frame 37 and silence 80+.
  const rms = Array.from({ length: 100 }, (_, f) => (f >= 80 ? 0 : f === 37 ? 10 : 1000));
  const chunks = planChunks(rms, { frameMs: 50, maxMs: 2000, searchMs: 1000 });
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks[0].end, 1900, "cut right after the dip at frame 37");
  for (const c of chunks) assert.ok(c.end - c.start <= 2000);
  assert.ok(chunks.every((c) => c.start < 4000), "the all-silent tail is skipped");
  assert.deepEqual(planChunks(Array(10).fill(0)), []);
});

test("dropRepeats: a loop keeps two copies, normal speech untouched", () => {
  const seg = (text) => ({ start: 0, end: 1, text });
  const loop = ["Oi.", ...Array(6).fill("So I'm listening to another message."), "Tchau.", "Yeah.", "Yeah."].map(seg);
  assert.deepEqual(
    dropRepeats(loop).map((s) => s.text),
    ["Oi.", "So I'm listening to another message.", "So I'm listening to another message.", "Tchau.", "Yeah.", "Yeah."],
  );
});

test("isWhisperWav: only 16 kHz mono s16 PCM skips ffmpeg", () => {
  assert.equal(isWhisperWav(pcmToWav(Buffer.alloc(3200))), true);
  const stereo = pcmToWav(Buffer.alloc(3200));
  stereo.writeUInt16LE(2, 22);
  assert.equal(isWhisperWav(stereo), false);
  const rate = pcmToWav(Buffer.alloc(3200));
  rate.writeUInt32LE(44100, 24);
  assert.equal(isWhisperWav(rate), false);
  assert.equal(isWhisperWav(Buffer.from("FORM....AIFF")), false);
  assert.equal(isWhisperWav(null), false);
});

test("multipartBody carries the fields and the WAV bytes", () => {
  const { body, contentType } = multipartBody({ language: "pt" }, Buffer.from("WAVDATA"));
  const boundary = contentType.split("boundary=")[1];
  const s = body.toString();
  assert.ok(s.includes(`--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\npt\r\n`));
  assert.ok(s.includes('name="file"; filename="audio.wav"'));
  assert.ok(s.includes("WAVDATA"));
  assert.ok(s.endsWith(`--${boundary}--\r\n`));
});

test("postInference: parses a server reply, rejects fast when nothing listens", async () => {
  let seen = "";
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen = `${req.method} ${req.url} ${b.includes('name="language"\r\n\r\npt') ? "pt" : "?"}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: " Olá.\n" }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const r = await postInference({ port, fields: { language: "pt" }, wavBuf: Buffer.from("x") });
  assert.equal(r.text, "Olá.");
  assert.equal(seen, "POST /inference pt");
  await new Promise((r) => srv.close(r));

  const t = Date.now();
  await assert.rejects(postInference({ port, fields: {}, wavBuf: Buffer.from("x") }));
  assert.ok(Date.now() - t < 1000, "a closed port must fail fast so the whisper-cli fallback is cheap");
});

// --- doubt list (D49) ------------------------------------------------------------
test("wordsFromTokens — glues pieces, weakest piece wins, punctuation never counts", async () => {
  const { wordsFromTokens, doubtfulWords } = await import("../src/whisper.js");
  const t = [
    { word: "[_BEG_]", probability: 1 },
    { word: " Ó", probability: 0.95 },
    { word: "t", probability: 0.99 },
    { word: "imo", probability: 0.99 },
    { word: ",", probability: 0.3 },
    { word: " o", probability: 0.9 },
    { word: " gira", probability: 0.31 },
    { word: " auto", probability: 0.9 },
    { word: "-", probability: 0.2 },
    { word: "merge", probability: 0.45 },
    { word: " Gira", probability: 0.2 },
    { word: ".", probability: 0.5 },
  ];
  assert.deepEqual(wordsFromTokens(t).map((w) => w.word), ["Ótimo", "o", "gira", "auto-merge", "Gira"]);
  assert.equal(wordsFromTokens(t)[0].p, 0.95);
  assert.deepEqual(doubtfulWords(t), [
    { word: "gira", p: 0.31 },
    { word: "auto-merge", p: 0.45 },
  ]);
  assert.deepEqual(doubtfulWords(t, 0.1), []);
  assert.deepEqual(wordsFromTokens([]), []);
});

test("inferenceFields — words:true asks for verbose_json", async () => {
  const { inferenceFields } = await import("../src/whisper.js");
  assert.equal(inferenceFields({ language: "pt", words: true }).response_format, "verbose_json");
  assert.equal(inferenceFields({ language: "pt" }).response_format, "json");
});
