// Meeting notes (D35, src/meeting.js): merge two tracks into one transcript, build the
// summary prompt, and run the pipeline end to end. Whisper is skipped via the
// segments.json cache; the summary goes to a fake `claude` script. No mic, no network.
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
    models: { subscription: { bin: fakeClaude, model: "sonnet" } },
    meeting: { owner: "Test Owner", summaryBackend: "subscription", summaryModel: "sonnet", exportDir: join(home, "export") },
  }),
);
const m = await import("../src/meeting.js");
const { readLedger } = await import("../src/usage.js");
after(() => cleanup(home));

const seg = (start, end, text) => ({ start, end, text });

test("meetingId: local date + HHMM; newMeetingDir never reuses a folder", () => {
  assert.equal(m.meetingId(new Date(2026, 9, 6, 14, 5)), "2026-10-06-1405");
  const d = new Date(2026, 9, 6, 9, 0);
  const a = m.newMeetingDir(d);
  const b = m.newMeetingDir(d);
  assert.ok(a.endsWith("2026-10-06-0900") && b.endsWith("2026-10-06-0900-2"));
});

test("formatClock: mm:ss, h:mm:ss past an hour", () => {
  assert.equal(m.formatClock(0), "00:00");
  assert.equal(m.formatClock(247000), "04:07");
  assert.equal(m.formatClock(3727000), "1:02:07");
});

test("mergeSegments: interleaves by time, joins a speaker's turn, splits on long pauses", () => {
  const blocks = m.mergeSegments(
    {
      me: [seg(0, 2000, "Oi pessoal."), seg(2500, 4000, "Vamos começar?"), seg(30000, 32000, "Eu faço isso.")],
      others: [seg(5000, 9000, "Pode ser."), seg(9500, 12000, "Primeiro item é o deploy.")],
    },
    { gapMs: 3000 },
  );
  assert.deepEqual(
    blocks.map((b) => [b.speaker, b.start, b.text]),
    [
      ["me", 0, "Oi pessoal. Vamos começar?"],
      ["others", 5000, "Pode ser. Primeiro item é o deploy."],
      ["me", 30000, "Eu faço isso."],
    ],
  );
  assert.deepEqual(m.mergeSegments({}), []);
  const monologue = Array.from({ length: 30 }, (_, i) => seg(i * 5000, i * 5000 + 4500, `frase ${i}.`));
  const long = m.mergeSegments({ others: monologue }, { maxBlockMs: 60000 });
  assert.deepEqual(long.map((b) => b.start), [0, 60000, 120000], "a long turn splits every ~60 s");
});

test("formatTranscript: header, labels and timestamps", () => {
  const md = m.formatTranscript({
    blocks: [
      { speaker: "me", start: 0, end: 1, text: "Oi." },
      { speaker: "others", start: 65000, end: 2, text: "Hello." },
    ],
    startedAt: new Date(2026, 9, 6, 14, 30).toISOString(),
    durationMs: 1800000,
    languages: { me: "pt", others: "en" },
  });
  assert.match(md, /^# Transcrição — 2026-10-06 14:30/);
  assert.match(md, /\n_Duração: 30:00 · Eu: pt · Outros: en_\n\n\*\*/, "blank line before the first block");
  assert.match(md, /\*\*\[00:00\] Eu:\*\* Oi\.\n\n\*\*\[01:05\] Outros:\*\* Hello\./);
  assert.match(m.formatTranscript({ blocks: [] }), /Nenhuma fala/);
});

test("buildSummarySystem fills owner, labels and language; a custom prompt wins", () => {
  const s = m.buildSummarySystem({ language: "pt", owner: "Test Owner" });
  assert.match(s, /notes for Test Owner/);
  assert.match(s, /marked "Eu" are Test Owner/);
  assert.match(s, /marked "Outros"/);
  assert.match(s, /in Portuguese/);
  assert.ok(!/\{(owner|me|others|language)\}/.test(s), "no placeholder left");
  assert.equal(m.buildSummarySystem({ customPrompt: "Resuma em {language}.", language: "en" }), "Resuma em English.");
});

test("summaryLanguage: pinned wins; auto = the track that spoke more", () => {
  const tracks = {
    me: { language: "pt", segments: [seg(0, 1, "oi")] },
    others: { language: "en", segments: [seg(0, 1, "a much longer english turn")] },
  };
  assert.equal(m.summaryLanguage({ tracks, setting: "pt" }), "pt");
  assert.equal(m.summaryLanguage({ tracks }), "en");
  assert.equal(m.summaryLanguage({ tracks: { me: tracks.me } }), "pt");
});

test("driftScale: stretch a short track onto wall time, unless within tolerance", () => {
  // the 2026-10-06 meeting: mic held 1850 s of audio over a 2050 s call (avfoundation holes)
  assert.equal(Number(m.driftScale({ wallMs: 2050304, trackMs: 1850399 }).toFixed(3)), 1.108);
  assert.equal(m.driftScale({ wallMs: 2050304, trackMs: 2050146 }), 1);
  assert.equal(m.driftScale({ wallMs: 0, trackMs: 1000 }), 1);
});

test("summaryTitle: first '# ' line", () => {
  assert.equal(m.summaryTitle("# Planning do deploy\n\n## Resumo"), "Planning do deploy");
  assert.equal(m.summaryTitle("no title"), null);
});

function meetingFixture(id) {
  const dir = join(m.meetingsDir(), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({ startedAt: "2026-10-06T19:30:00.000Z", tracks: { me: { durationMs: 60000 }, others: { durationMs: 61000 } } }),
  );
  writeFileSync(
    join(dir, "segments.json"),
    JSON.stringify({
      me: { language: "pt", segments: [seg(0, 2000, "Eu mando o PR hoje.")] },
      others: { language: "pt", segments: [seg(3000, 6000, "Beleza, eu reviso amanhã.")] },
    }),
  );
  return dir;
}

test("processMeeting: cached segments → transcript.md + summary.md via the subscription, ledger at $0", async () => {
  writeFileSync(
    fakeClaude,
    `#!/bin/sh\ncat > ${join(home, "prompt.txt")}\ncat <<'X'\n${JSON.stringify({
      subtype: "success",
      is_error: false,
      result: "# PR e review\n\n## Resumo\n- PR hoje",
      usage: { input_tokens: 900, output_tokens: 60 },
      modelUsage: { "claude-sonnet-5-5": {} },
    })}\nX\n`,
  );
  chmodSync(fakeClaude, 0o755);
  const dir = meetingFixture("2026-10-06-1430");
  const r = await m.processMeeting(dir);
  assert.equal(r.blocks, 2);
  assert.equal(r.title, "PR e review");
  const transcript = readFileSync(join(dir, "transcript.md"), "utf8");
  assert.match(transcript, /\*\*\[00:00\] Eu:\*\* Eu mando o PR hoje\./);
  assert.match(transcript, /Duração: 01:01/);
  assert.equal(readFileSync(join(home, "prompt.txt"), "utf8"), transcript, "the model gets the transcript");
  const summary = readFileSync(join(dir, "summary.md"), "utf8");
  assert.match(summary, /^# PR e review/);
  assert.match(summary, /subscription · claude-sonnet-5-5/);
  const row = readLedger().pop();
  assert.equal(row.command, "meeting");
  assert.equal(row.provider, "subscription");
  assert.equal(row.cost_usd, 0);

  // D37: a copy for other tools, frontmatter first, transcript link made absolute
  assert.equal(r.exportPath, join(home, "export", "2026-10-06-1430.md"));
  const copy = readFileSync(r.exportPath, "utf8");
  assert.match(copy, /^---\ntype: meeting-notes\nid: 2026-10-06-1430\n/);
  assert.match(copy, /title: "PR e review"/);
  assert.match(copy, /\n---\n# PR e review/);
  assert.ok(copy.includes(`](${join(dir, "transcript.md")})`), "absolute transcript link");

  const [latest] = m.recentMeetings();
  assert.equal(latest.id, "2026-10-06-1430");
  assert.equal(latest.title, "PR e review");
  assert.ok(latest.hasSummary && latest.hasTranscript);
});

test("exportMarkdown: frontmatter with date, duration and absolute transcript path", () => {
  const md = m.exportMarkdown({
    id: "2026-10-06-1429",
    dir: "/x/meetings/2026-10-06-1429",
    summary: "# Arquitetura\n\n## Resumo\n- a\n\n---\n_x · [transcrição](transcript.md)_\n",
    meta: { startedAt: new Date(2026, 9, 6, 14, 29, 43).toISOString(), endedAt: new Date(2026, 9, 6, 15, 3, 53).toISOString() },
  });
  assert.match(md, /^---\ntype: meeting-notes\nid: 2026-10-06-1429\ndate: 2026-10-06T14:29\ntitle: "Arquitetura"\nduration: "34:10"\ntranscript: \/x\/meetings\/2026-10-06-1429\/transcript.md\nsource: brain\n---\n# Arquitetura/);
  assert.match(md, /\[transcrição\]\(\/x\/meetings\/2026-10-06-1429\/transcript\.md\)/);
});

test("processMeeting: a summary failure keeps the transcript and throws", async () => {
  writeFileSync(fakeClaude, `#!/bin/sh\ncat >/dev/null\necho '{"subtype":"success","is_error":true,"result":"usage limit reached"}'\nexit 1\n`);
  const dir = meetingFixture("2026-10-06-1600");
  await assert.rejects(m.processMeeting(dir), /usage limit reached/);
  assert.ok(existsSync(join(dir, "transcript.md")));
  assert.ok(!existsSync(join(dir, "summary.md")));
});

test("processMeeting: summary=false writes the transcript only", async () => {
  const dir = meetingFixture("2026-10-06-1700");
  const r = await m.processMeeting(dir, { summary: false });
  assert.equal(r.summaryPath, null);
  assert.ok(existsSync(join(dir, "transcript.md")));
});
