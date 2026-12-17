// English tutor (D61, src/english/): extraction, the reviewer's JSON (parse + checks),
// pronunciation alignment, the profile, the HTML, and the whole pipeline against a
// fake `claude` with the literal-transcript cache pre-filled. No whisper, no mic, no
// network, no Python.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const fakeClaude = join(home, "claude");
writeFileSync(
  join(home, "config.json"),
  JSON.stringify({
    ...JSON.parse(readFileSync(join(home, "config.json"), "utf8")),
    models: { subscription: { bin: fakeClaude } },
    meeting: { owner: "Test Owner", summaryModel: "sonnet" },
    english: { backend: "subscription", model: "sonnet", minWords: 5, pronunciation: { enabled: false }, tts: { enabled: false } },
  }),
);
const X = await import("../src/english/extract.js");
const R = await import("../src/english/review.js");
const P = await import("../src/english/pronunciation.js");
const F = await import("../src/english/profile.js");
const H = await import("../src/english/report.js");
const V = await import("../src/english/verbatim.js");
const tutor = await import("../src/english/tutor.js");
const { readLedger } = await import("../src/usage.js");
after(() => cleanup(home));

const seg = (start, end, text, language = "en") => ({ start, end, text, language });

// --- extraction ----------------------------------------------------------------------

test("extractUtterances: English 'me' turns only, joined, cut by the others, with context", () => {
  const tracks = {
    me: {
      segments: [
        seg(10000, 12000, "I think that we can"),
        seg(12500, 15000, "plant some roses there."),
        seg(16000, 18000, "Então, isso não é bem assim.", "pt"),
        seg(30000, 33000, "Yeah, he don't know it yet."),
        seg(40000, 41000, "Tá bom, vamos lá então gente", "en"), // labelled en, but Portuguese
      ],
    },
    others: { segments: [seg(2000, 9000, "What do you think about the garden?"), seg(20000, 28000, "Does Bob know about the picnic?")] },
  };
  const us = X.extractUtterances(tracks);
  assert.deepEqual(
    us.map((u) => [u.id, u.start, u.end, u.text]),
    [
      ["u1", 10000, 15000, "I think that we can plant some roses there."],
      ["u2", 30000, 33000, "Yeah, he don't know it yet."],
    ],
  );
  assert.equal(us[0].context, "What do you think about the garden?");
  assert.equal(us[1].context, "Does Bob know about the picnic?", "only what was said since his last turn");
  assert.equal(us[0].words, 9);
  assert.equal(us[0].segments.length, 2);
});

test("extractUtterances: someone else speaking splits a turn; long context is trimmed from the left", () => {
  const long = "word ".repeat(200).trim();
  const us = X.extractUtterances({
    me: { segments: [seg(0, 1000, "First part here."), seg(1500, 2500, "Second part here.")] },
    others: { segments: [seg(-30000, -100, long), seg(1100, 1400, "wait, what was that")] },
  });
  assert.equal(us.length, 2);
  assert.ok(us[0].context.length <= 322 && us[0].context.startsWith("…"));
});

test("portugueseShare and reviewable", () => {
  assert.ok(X.portugueseShare("Então, isso não é bem assim") > 0.5);
  assert.equal(X.portugueseShare("So I think that we can do it"), 0);
  assert.deepEqual(
    X.reviewable([{ words: 2 }, { words: 5 }, { words: 9, verbatim: "Yeah, sure." }]).map((u) => u.words),
    [5],
  );
});

test("audioTimes undoes the drift stretch and pads; slicePcm cuts whole samples", () => {
  assert.deepEqual(X.audioTimes({ start: 10100, end: 20200 }, { driftScale: 1.01, padMs: 200 }), { start: 9800, end: 20200 });
  assert.deepEqual(X.audioTimes({ start: 100, end: 900 }, { padMs: 300, durationMs: 1000 }), { start: 0, end: 1000 });
  const pcm = Buffer.alloc(32000); // 1 s
  assert.equal(X.slicePcm(pcm, { start: 250, end: 500 }).length, 8000);
});

test("locateQuote picks the segment that holds the quote", () => {
  const u = { start: 0, end: 9000, segments: [seg(0, 3000, "Yeah so the thing is"), seg(3000, 6000, "the cat never see the bird again"), seg(6000, 9000, "so yeah")] };
  assert.deepEqual(X.locateQuote(u, "never see the bird"), { start: 3000, end: 6000 });
  assert.deepEqual(X.locateQuote(u, ""), { start: 0, end: 9000 });
});

// --- literal transcript --------------------------------------------------------------

test("verbatim: repeat loops collapse; fields pin temperature 0 without fallback; -ojf parse", () => {
  assert.equal(V.collapseRepeats("on the- the- the- the- the- the pro"), "on the- the- the- pro");
  assert.equal(V.collapseRepeats("we we need it"), "we we need it");
  const f = V.verbatimFields("Um, uh.");
  assert.equal(f.temperature, "0.0");
  assert.equal(f.temperature_inc, "0.0");
  assert.equal(f.language, "en");
  assert.equal(f.prompt, "Um, uh.");
  const args = V.verbatimCliArgs({ model: "m.bin", wav: "a.wav", prefix: "out" });
  assert.ok(args.includes("-nf") && args.includes("-ojf") && args[args.indexOf("-tp") + 1] === "0");
  const parsed = V.parseFullJson({
    transcription: [{ text: " He don't", tokens: [{ text: " He", p: 0.9 }, { text: " don", p: 0.4 }, { text: "'t", p: 0.8 }] }],
  });
  assert.equal(parsed.text, "He don't");
  assert.deepEqual(parsed.words, [{ word: "He", p: 0.9 }, { word: "don't", p: 0.4 }]);
});

// --- the reviewer's answer -------------------------------------------------------------

const turns = [
  { id: "u1", text: "Maybe the cat just sits and never see the bird again.", verbatim: "Maybe the cat just, uh, sits and never see the bird again.", words: 11 },
  { id: "u2", text: "One of the main things that worth to mention is the weather.", verbatim: "One of the main things that's worth to mention is the- the weather.", words: 12 },
];

test("extractJson tolerates fences and chatter; throws on prose", () => {
  assert.deepEqual(R.extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(R.extractJson('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(R.extractJson('Here you go: {"a":3} hope it helps'), { a: 3 });
  assert.throws(() => R.extractJson("no json here"), /not JSON/);
});

test("validateReview keeps checked items and drops made-up quotes, no-op fixes, bad turns and categories", () => {
  const raw = {
    issues: [
      { turn: "u1", original: "never see the bird", corrected: "never sees the bird", natural: "never sees the bird", explanation: "3ª pessoa: sees.", category: "agreement", severity: "medium", pattern: "Missing third-person -s" },
      { turn: "u2", original: "worth to mention", corrected: "worth mentioning", natural: null, explanation: "worth + -ing.", category: "pt-transfer", severity: "HIGH", pattern: "worth to + verb" },
      { turn: "u1", original: "this sentence was never said", corrected: "x", category: "agreement" },
      { turn: "u1", original: "just sits", corrected: "just sits", category: "vocabulary" },
      { turn: "u9", original: "never see", corrected: "never sees", category: "agreement" },
      { turn: "u1", original: "never see", corrected: "never sees", category: "spelling" },
      { turn: "u1", original: "Never see the bird!", corrected: "never sees the bird", category: "agreement" },
    ],
    strengths: [
      { turn: "u2", quote: "the main things", why: "boa estrutura" },
      { turn: "u2", quote: "invented quote", why: "x" },
    ],
    summary: "Bom.",
  };
  const v = R.validateReview(raw, turns);
  assert.equal(v.issues.length, 2);
  assert.equal(v.issues[0].natural, null, "natural equal to corrected → null");
  assert.equal(v.issues[0].pattern, "missing third-person -s", "labels are lowercased");
  assert.equal(v.issues[1].category, "pt_transfer");
  assert.equal(v.issues[1].severity, "high");
  assert.deepEqual(
    v.dropped.map((d) => d.reason),
    ["quote not in the turn", "correction changes nothing", "unknown turn", "unknown category", "duplicate"],
  );
  assert.equal(v.strengths.length, 1);
  assert.equal(v.summary, "Bom.");
});

test("buildReviewSystem / buildReviewPrompt / planBlocks", () => {
  const s = R.buildReviewSystem({ owner: "Ana", explain: "pt" });
  assert.match(s, /Ana/);
  assert.match(s, /Brazilian Portuguese/);
  for (const c of R.CATEGORIES) assert.ok(s.includes(c), c);
  for (const l of R.SEED_PATTERNS) assert.ok(s.includes(`"${l}"`), l);
  const prompt = JSON.parse(R.buildReviewPrompt([{ ...turns[0], context: "So what happens?" }]));
  assert.deepEqual(Object.keys(prompt[0]), ["id", "verbatim", "plain", "before"]);
  const same = JSON.parse(R.buildReviewPrompt([{ id: "u1", text: "Same text.", verbatim: "same text" }]));
  assert.equal(same[0].plain, undefined, "no second pass when they match");
  const blocks = R.planBlocks([{ words: 900 }, { words: 900 }, { words: 50 }, { words: 2000 }], { maxWords: 1800 });
  assert.deepEqual(blocks.map((b) => b.length), [2, 1, 1]);
});

test("reviewBlocks: one call per block, retries a bad answer once, sums usage", async () => {
  let calls = 0;
  const generate = async ({ prompt }) => {
    calls++;
    const ids = JSON.parse(prompt).map((t) => t.id);
    if (calls === 1) return { output: "oops", usage: {} };
    return {
      output: JSON.stringify({ issues: ids.includes("u1") ? [{ turn: "u1", original: "never see", corrected: "never sees", category: "agreement" }] : [], strengths: [], summary: "ok" }),
      usage: { input_tokens: 10, output_tokens: 5 },
      model: "fake",
    };
  };
  const r = await R.reviewBlocks(turns, { generate, system: "s", maxWords: 15, concurrency: 1 });
  assert.equal(r.calls, 2);
  assert.equal(calls, 3);
  assert.equal(r.issues.length, 1);
  assert.deepEqual(r.usage, { input_tokens: 20, output_tokens: 10 });
  await assert.rejects(R.reviewBlocks(turns, { generate: async () => ({ output: "nope" }), system: "s" }), /not JSON/);
});

// --- pronunciation ---------------------------------------------------------------------

test("alignPhones lines up substitutions, deletions and insertions", () => {
  const exp = ["θ", "ɪ", "ŋ", "k"].map((p) => ({ p, w: 0 }));
  const al = P.alignPhones(exp, ["t", "ɪ", "ŋ", "k", "i"].map((p) => ({ p })));
  assert.deepEqual(al.map((a) => [a.e, a.h]), [["θ", "t"], ["ɪ", "ɪ"], ["ŋ", "ŋ"], ["k", "k"], [null, "i"]]);
  const del = P.alignPhones(["h", "aʊ", "s"].map((p) => ({ p, w: 0 })), ["aʊ", "s"].map((p) => ({ p })));
  assert.deepEqual(del.map((a) => [a.e, a.h]), [["h", null], ["aʊ", "aʊ"], ["s", "s"]]);
});

test("analyzeTurn spots th→t, dropped h, r as h, final vowel, -ed syllable; ignores unsure words", () => {
  const words = ["think", "house", "really", "big", "worked", "maybe"].map((word) => ({ word, p: 0.95 }));
  const expected = [["θ", "ɪ", "ŋ", "k"], ["h", "aʊ", "s"], ["ɹ", "iə", "l", "i"], ["b", "ɪ", "ɡ"], ["w", "ɜː", "k", "t"], ["m", "eɪ", "b", "i"]];
  const heardSeq = ["t", "ɪ", "ŋ", "k", "aʊ", "s", "h", "iə", "l", "i", "b", "ɪ", "ɡ", "i", "w", "ɜː", "k", "ɪ", "t", "m", "eɪ", "b", "i"];
  const f = P.analyzeTurn({ words, expected, heard: heardSeq.map((p, i) => [p, i * 60]) });
  const hit = (pattern, word) => f.find((x) => x.pattern === pattern && x.word === word)?.hit;
  assert.equal(hit("th_voiceless", "think"), true);
  assert.equal(hit("h_drop", "house"), true);
  assert.equal(hit("r_initial", "really"), true);
  assert.equal(hit("final_vowel", "big"), true);
  assert.equal(hit("ed_ending", "worked"), true);
  assert.equal(hit("final_vowel", "worked"), undefined, "-ed words are not counted twice");
  const unsure = P.analyzeTurn({ words: [{ word: "think", p: 0.3 }], expected: [["θ", "ɪ", "ŋ", "k"]], heard: [["t", 0], ["ɪ", 20], ["ŋ", 40], ["k", 60]] });
  assert.deepEqual(unsure, [], "a word whisper wasn't sure of is skipped");
  const clean = P.analyzeTurn({ words: [{ word: "think", p: 0.99 }], expected: [["θ", "ɪ", "ŋ", "k"]], heard: [["θ", 0], ["ɪ", 20], ["ŋ", 40], ["k", 60]] });
  assert.ok(clean.length && clean.every((x) => x.hit === false), "a clean word has no hits");
});

test("summarizeFindings + compareToBaseline: rates, words, examples, conservative flags", () => {
  const mk = (word, pattern, hit, ms = 100) => ({ word, pattern, hit, heard: "", expected: "", ms });
  const mine = P.summarizeFindings([
    { turn: "u1", offsetMs: 5000, findings: Array.from({ length: 12 }, (_, i) => mk(i < 9 ? "think" : "thanks", "th_voiceless", i < 9)) },
    { turn: "u2", findings: Array.from({ length: 12 }, () => mk("the", "th_voiced", true)) },
  ]);
  assert.equal(mine.th_voiceless.chances, 12);
  assert.equal(mine.th_voiceless.rate, 0.75);
  assert.deepEqual(mine.th_voiceless.words, [{ word: "think", hits: 9, chances: 9 }]);
  assert.equal(mine.th_voiceless.examples[0].ms, 5100, "example time is on me.wav");
  const cmp = P.compareToBaseline(mine, { th_voiceless: { rate: 0.4, chances: 100 }, th_voiced: { rate: 0.1, chances: 100 } });
  assert.equal(cmp.th_voiceless.flagged, true);
  assert.equal(cmp.th_voiced.flagged, false, "voiced th is never flagged (unreliable)");
  assert.equal(P.isFlagged("th_voiceless", { hits: 5, chances: 12, rate: 0.42 }, 0.4), false, "small gap");
  assert.equal(P.isFlagged("th_voiceless", { hits: 9, chances: 9, rate: 1 }, 0.1), false, "too few chances");
  assert.equal(P.isFlagged("th_voiceless", { hits: 9, chances: 12, rate: 0.75 }, null), false, "no baseline");
  assert.equal(P.isFlagged("th_voiceless", { hits: 9, chances: 12, rate: 0.75 }, 0.2, { baselineChances: 5 }), false, "thin baseline");
});

// --- profile -----------------------------------------------------------------------------

const issue = (category, pattern, severity = "medium") => ({ category, pattern, severity, original: "a", corrected: "b", explanation: "e" });

test("trendOf: halves compared; too little data says so", () => {
  const s = (counts) => counts.map((count) => ({ count, words: 400 }));
  assert.equal(R.CATEGORIES.length, 8);
  assert.equal(F.trendOf(s([5, 5])), "unknown");
  assert.equal(F.trendOf(s([6, 6, 2, 2])), "improving");
  assert.equal(F.trendOf(s([2, 2, 6, 6])), "worsening");
  assert.equal(F.trendOf(s([4, 4, 4, 4])), "stable");
  assert.equal(F.trendOf(s([0, 0, 3, 3])), "new");
  assert.equal(F.trendOf(s([3, 3, 0, 0])), "gone");
  assert.equal(F.trendOf(s([1, 1, 0, 0])), "unknown", "too few cases");
  assert.equal(F.trendOf(s([0, 0, 0, 6])), "unknown", "all in one meeting");
});

test("buildProfile: per-meeting counts, habits across meetings, trends, pronunciation pool, focus", () => {
  const pron = (hits, chances) => ({ patterns: { th_voiceless: { hits, chances, rate: hits / chances, baseline: 0.35, baselineChances: 100, words: [{ word: "think", hits, chances }] } } });
  const results = [
    { id: "2026-12-01-1000", words: 500, issues: [issue("agreement", "missing third-person -s"), issue("agreement", "missing third-person -s"), issue("articles", "missing article")], fillers: { yeah: 10 }, verbatimWords: 520, pronunciation: pron(15, 20) },
    { id: "2026-12-02-1000", words: 500, issues: [issue("agreement", "missing third-person -s", "high"), issue("pt_transfer", "worth to + verb")], fillers: { yeah: 8 }, verbatimWords: 510, pronunciation: pron(16, 20) },
    { id: "2026-12-03-1000", words: 500, issues: [issue("pt_transfer", "worth to + verb"), issue("articles", "missing article")], fillers: { yeah: 3 }, verbatimWords: 505, pronunciation: pron(14, 20) },
    { id: "2026-12-04-1000", words: 500, issues: [issue("fillers", "overuse of yeah")], fillers: { yeah: 2 }, verbatimWords: 500, pronunciation: pron(15, 20) },
    { id: "2026-12-05-1000", words: 0, issues: [] },
  ];
  const p = F.buildProfile(results, { now: new Date("2026-12-10T12:00:00Z") });
  assert.equal(p.meetingsReviewed, 4, "a meeting with no English words is left out");
  assert.equal(p.words, 2000);
  assert.deepEqual(p.meetings.map((m) => m.issues), [3, 2, 2, 1]);
  assert.equal(p.meetings[0].per100, 0.6);
  assert.equal(p.categories.agreement.total, 3);
  assert.equal(p.categories.agreement.trend, "unknown", "3 cases are too few for a trend");
  assert.equal(p.categories.pt_transfer.total, 2);
  const habit = p.patterns.find((h) => h.pattern === "missing third-person -s");
  assert.equal(habit.count, 3);
  assert.equal(habit.meetings, 2);
  assert.equal(p.pronunciation.th_voiceless.hits, 60);
  assert.equal(p.pronunciation.th_voiceless.flagged, true);
  assert.equal(p.fillers.yeah.trend, "improving");
  assert.deepEqual(p.focus.map((f) => f.kind), ["grammar", "grammar", "pronunciation"]);
  assert.ok(!p.focus.some((f) => f.category === "fillers"));
  assert.ok(p.knownPatterns.includes("worth to + verb"), "seen in 2 meetings → fed back");
  assert.ok(!p.knownPatterns.includes("overuse of yeah"), "seen once → not fed back");
  assert.deepEqual(F.countFillers("Uh, so, yeah, I think, uh, yeah. On my side, so"), {
    "uh/um": 2, yeah: 2, so: 2, "I think": 1, "you know": 0, "I mean": 0, basically: 0, actually: 0, "kind of": 0, "on my side": 1,
  });
});

test("pickFocus: catch-all buckets only fill in after specific habits", () => {
  const h = (pattern, meetings = 3) => ({ pattern, category: "prepositions", meetings, count: 5, trend: "stable", examples: [] });
  const f = F.pickFocus({ patterns: [h("wrong preposition (other)"), h("on instead of in"), h("wrong word choice"), h("missing article"), h("one-off", 1)] });
  assert.deepEqual(f.map((x) => x.key), ["on instead of in", "missing article", "wrong preposition (other)"]);
});

// --- HTML --------------------------------------------------------------------------------

test("reports: escaped, grouped by category, play buttons on me.wav windows, light + dark", () => {
  const result = {
    id: "2026-12-16-1718",
    title: "Daily <sync>",
    words: 200,
    verbatimWords: 210,
    issues: [
      { ...issue("agreement", "missing third-person -s"), original: "never see", corrected: "never sees", natural: null, at: { start: 103500, end: 108750 }, tts: "tts/abc.m4a", context: "What do you <think>?", said: "never see" },
      { ...issue("articles", "missing article", "high"), original: "in office", corrected: "in the office", at: { start: 0, end: 1000 } },
    ],
    strengths: [{ turn: "u1", quote: "pinch of salt", why: "idiom", at: { start: 2000, end: 3000 } }],
    summary: "Good & clear.",
    fillers: { yeah: 6 },
    pronunciation: { patterns: { th_voiceless: { hits: 9, chances: 12, rate: 0.75, baseline: 0.4, flagged: true, words: [{ word: "think", hits: 9, chances: 9 }], examples: [{ word: "think", ms: 5000 }] } } },
    provider: "subscription",
    model: "claude-opus-5-5",
  };
  const html = H.renderMeetingReport({ result, lang: "pt", audioSrc: "../me.wav" });
  assert.match(html, /prefers-color-scheme:dark/);
  assert.match(html, /Daily &lt;sync&gt;/);
  assert.ok(!html.includes("<sync>"), "titles are escaped");
  assert.match(html, /What do you &lt;think&gt;\?/);
  assert.match(html, /data-src="\.\.\/me\.wav" data-start="103\.50" data-end="108\.75"/);
  assert.match(html, /data-src="tts\/abc\.m4a"/);
  assert.match(html, /id="agreement"/);
  assert.match(html, /id="articles"/);
  assert.match(html, /Concordância/);
  assert.match(html, /<mark class="del">see<\/mark>/);
  assert.match(html, /<mark class="ins">sees<\/mark>/);
  assert.match(html, /experimental/);
  assert.match(html, /class="flag"/);
  assert.ok(!/https?:\/\//.test(html), "no external resources");

  const profile = F.buildProfile([{ ...result, startedAt: "2026-12-16T20:18:00Z" }]);
  const all = H.renderOverallReport({ profile, results: [result], lang: "en", meetingsPath: "../meetings" });
  assert.match(all, /Top 3 to focus on/);
  assert.match(all, /href="\.\.\/meetings\/2026-12-16-1718\/english\/report\.html"/);
  assert.match(all, /data-src="\.\.\/meetings\/2026-12-16-1718\/me\.wav"/);
  assert.match(all, /data-src="\.\.\/meetings\/2026-12-16-1718\/english\/tts\/abc\.m4a"/);
  assert.equal(H.lineChart([]), "");
  assert.match(H.lineChart([{ label: "a", value: 1 }, { label: "b", value: 2 }]), /<path class="ln" d="M/);
});

// --- the pipeline ------------------------------------------------------------------------

test("selectMeetings + reviewMeetings end to end with a fake claude (cached second run)", async () => {
  const { pcmToWav } = await import("../src/mic-buffer.js");
  const mk = (id, segs, others = []) => {
    const dir = join(home, "data", "meetings", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "segments.json"), JSON.stringify({ me: { language: "en", driftScale: 1, segments: segs }, others: { segments: others } }));
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ startedAt: `${id.slice(0, 10)}T15:00:00.000Z` }));
    writeFileSync(join(dir, "me.wav"), pcmToWav(Buffer.alloc(32000 * 60)));
    return dir;
  };
  const dir = mk("2026-12-16-1718", [seg(10000, 15000, "Maybe the cat just sits and never see the bird again."), seg(20000, 22000, "Yeah.")], [seg(1000, 9000, "How should the garden work?")]);
  mk("2026-12-15-1000", [seg(0, 1000, "Oi, tudo bem com vocês?", "pt")]);
  writeFileSync(join(dir, "summary.md"), "# Garden sync\n");

  assert.deepEqual(tutor.selectMeetings().map((m) => m.id), ["2026-12-16-1718"], "newest with enough English");
  assert.deepEqual(tutor.selectMeetings({ all: true }).map((m) => m.id), ["2026-12-16-1718"]);
  assert.deepEqual(tutor.selectMeetings({ since: "week", now: new Date("2026-12-20T00:00:00Z") }).map((m) => m.id), ["2026-12-16-1718"]);
  assert.throws(() => tutor.selectMeetings({ ids: ["nope"] }), /no processed meeting/);
  assert.equal(tutor.explainLanguage({}, ["pt", "en"]), "pt");
  assert.equal(tutor.explainLanguage({}, ["en"]), "en");
  assert.equal(tutor.nativeLanguage({}), "Brazilian Portuguese");
  assert.equal(tutor.nativeLanguage({ nativeLanguage: "Spanish" }), "Spanish");

  // The literal pass is cached per turn window; pre-fill it so no whisper is needed.
  mkdirSync(join(dir, "english"), { recursive: true });
  writeFileSync(
    join(dir, "english", "verbatim.json"),
    JSON.stringify({
      version: V.VERBATIM_VERSION,
      prompt: V.DEFAULT_VERBATIM_PROMPT,
      items: { "9750-15250": { text: "Maybe the cat just, uh, sits and never see the bird again.", words: [] } },
    }),
  );
  const answer = {
    issues: [{ turn: "u1", original: "never see the bird", corrected: "never sees the bird", natural: null, explanation: "Terceira pessoa: sees.", category: "agreement", severity: "medium", pattern: "missing third-person -s" }],
    strengths: [{ turn: "u1", quote: "just sits", why: "natural phrasing" }],
    summary: "Uma correção.",
  };
  writeFileSync(
    fakeClaude,
    `#!/bin/sh\ncat > ${join(home, "english-prompt.txt")}\necho "$@" > ${join(home, "english-args.txt")}\ncat <<'X'\n${JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: JSON.stringify(answer),
      usage: { input_tokens: 900, output_tokens: 120 },
      modelUsage: { "claude-sonnet-x": {} },
    })}\nX\n`,
  );
  chmodSync(fakeClaude, 0o755);

  const r = await tutor.reviewMeetings(tutor.selectMeetings(), { tts: false });
  assert.equal(r.meetings.length, 1);
  assert.equal(r.meetings[0].issues, 1);
  assert.equal(r.meetings[0].fresh, true);
  const sent = JSON.parse(readFileSync(join(home, "english-prompt.txt"), "utf8"));
  assert.deepEqual(sent.map((t) => t.id), ["u1"], "the one-word turn is not sent");
  assert.equal(sent[0].before, "How should the garden work?");
  assert.match(readFileSync(join(home, "english-args.txt"), "utf8"), /--system-prompt/);

  const result = JSON.parse(readFileSync(join(dir, "english", "result.json"), "utf8"));
  assert.equal(result.title, "Garden sync");
  assert.equal(result.words, 12, "all his English words count, short turns too");
  assert.deepEqual(result.issues[0].at, { start: 9600, end: 15400 });
  assert.equal(result.pronunciation, null, "pronunciation off in this config");
  assert.ok(existsSync(join(dir, "english", "report.html")));
  const profile = JSON.parse(readFileSync(join(home, "data", "english", "profile.json"), "utf8"));
  assert.equal(profile.meetingsReviewed, 1);
  assert.ok(existsSync(join(home, "data", "english", "report.html")));
  const rows = readLedger().filter((x) => x.command === "english");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost_usd, 0, "subscription calls are logged at $0");

  // Second run: everything comes from the cache, no new call.
  writeFileSync(fakeClaude, "#!/bin/sh\nexit 3\n");
  const again = await tutor.reviewMeetings(tutor.selectMeetings(), { tts: false });
  assert.equal(again.meetings[0].fresh, false);
  assert.equal(readLedger().filter((x) => x.command === "english").length, 1);

  // --force redoes the review: a failing claude is reported, not swallowed.
  await assert.rejects(tutor.reviewMeetings(tutor.selectMeetings(), { tts: false, force: true }), /claude/);
});
