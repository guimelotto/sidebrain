#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";

// Load brain/.env if present so ANTHROPIC_API_KEY (the refine pass) is available
// without exporting it in the shell. Node >=20.12 ships process.loadEnvFile.
const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // ignore a malformed .env — the refine pass will just report the missing key
  }
}
import { recordMic, transcribe, listDevices } from "../src/capture.js";
import { enhanceText } from "../src/dictate.js";
import { fixNames } from "../src/names.js";
import { decideSuggestions, pendingSuggestions, runLearn } from "../src/learn.js";
import { applyDictionary, loadDictionary } from "../src/dictionary.js";
import { costSummary } from "../src/usage.js";
import { config, ROOT } from "../src/config.js";
import { exportDir, exportSummary, newMeetingDir, processMeeting, recentMeetings } from "../src/meeting.js";
import { MeetingRecorder } from "../src/meeting-recorder.js";

const program = new Command();
program
  .name("brain")
  .description("Local-first voice & audio toolkit for macOS: dictation, meeting notes, read-aloud and an English tutor, all on-device.")
  .version(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);

program
  .command("dictate", { isDefault: true })
  .description("Record (or read a file) → transcribe with whisper → optional refine → print the text")
  .option("-f, --file <path>", "transcribe an existing audio file instead of recording")
  .option("-d, --device <spec>", "avfoundation input spec (default: config app.device, else :0 = first mic)", (config.app && config.app.device) || ":0")
  .option("-l, --lang <code>", "transcription language: pt | en | auto (detect, then pin to one of dictate.languages)", "en")
  .option("--enhance", "run the refine pass (tone + grammar) before returning")
  .option("--names", "names-only pass: Claude may only swap misheard words for dictionary terms (D50)")
  .option("--json", "print { text, … } as JSON (progress to stderr) — for the menubar app")
  .action(async (opts) => {
    const out = opts.json ? (s) => process.stderr.write(s) : (s) => process.stdout.write(s);

    let audioPath = opts.file;
    let tmpDir;
    if (!audioPath) {
      tmpDir = mkdtempSync(join(tmpdir(), "brain-dictate-"));
      audioPath = join(tmpDir, "rec.wav");
      await recordMic(audioPath, { device: opts.device });
    }

    out(`Transcribing (local whisper, ${opts.lang})…\n`);
    let heard, lang, via, doubts;
    try {
      // lang = the language actually used — with --lang auto, the detected one (D29).
      ({ text: heard, language: lang, via, doubts } = await transcribe(audioPath, { language: opts.lang, log: out }));
    } finally {
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    }
    if (opts.lang === "auto") out(`Detected language: ${lang}\n`);

    if (!heard) {
      if (opts.json) console.log(JSON.stringify({ text: "", raw: "", heard: "", lang, via, enhanced: false, reason: "no_speech" }));
      else console.log("No speech detected.");
      return;
    }

    // Personal dictionary (D30): fix names/jargon whisper gets wrong, before refine
    // and again on the final text.
    const dict = loadDictionary();
    const raw = applyDictionary(heard, dict);
    let text = raw;
    let provider = "none";
    let cost = 0;
    let swaps = [];
    if (opts.names && !opts.enhance) {
      try {
        const r = await fixNames(raw, { language: lang, dictionary: dict, doubts: doubts || [] });
        text = r.text;
        swaps = r.swaps;
        cost = r.cost || 0;
        if (r.called) provider = "names";
        if (swaps.length) out(`Names: ${swaps.map((s) => `${s.from} → ${s.to}`).join(", ")}\n`);
      } catch (e) {
        out(`Names pass failed (${e.message}) — using the raw transcript.\n`);
      }
    } else if (opts.enhance) {
      out("Refining…\n");
      try {
        const r = await enhanceText(raw, { language: lang, dictionary: dict });
        text = applyDictionary((r.output || "").trim() || raw, dict); // raw if refine returns empty
        provider = r.provider;
        cost = r.cost || 0;
      } catch (e) {
        // Refine is optional polish: a network/API failure pastes the raw text
        // instead of losing the dictation.
        out(`Refine failed (${e.message}) — using the raw transcript.\n`);
      }
    }

    if (opts.json) {
      console.log(
        JSON.stringify({ text, raw, heard, doubts: doubts || [], swaps, lang, via, enhanced: provider === "cloud", provider, cost }),
      );
    } else {
      console.log(`\n${text}`);
      if (opts.enhance) console.log(`\n— refined ${provider} · $${cost.toFixed(4)}`);
    }
  });

const fmtSuggestion = (s) =>
  `#${s.id} ${s.kind.padEnd(7)} ${s.kind === "replace" ? `${s.from} → ${s.to}` : s.to}${s.why ? `  — ${s.why}` : ""}`;

const learn = program
  .command("learn")
  .description("Review recent dictations with Claude and suggest dictionary / whisper-prompt fixes (D51)")
  .option("--days <n>", "how many days of dictations to read", (v) => Number(v))
  .option("--json", "print { added, pending, cost } as JSON")
  .action(async (opts) => {
    const r = await runLearn(opts.days ? { days: opts.days } : {});
    const pending = pendingSuggestions();
    if (opts.json) {
      console.log(JSON.stringify({ added: r.added.length, pending: pending.length, considered: r.considered, cost: r.cost }));
      return;
    }
    console.log(`Read ${r.considered} dictation(s) · $${(r.cost || 0).toFixed(4)} · ${r.added.length} new suggestion(s).`);
    for (const s of pending) console.log(fmtSuggestion(s));
    if (pending.length) console.log("\nApprove: brain learn apply <id…|all> · reject: brain learn reject <id…|all>");
  });

learn
  .command("list")
  .description("Show pending suggestions")
  .action(() => {
    const pending = pendingSuggestions();
    if (!pending.length) console.log("No pending suggestions.");
    for (const s of pending) console.log(fmtSuggestion(s));
  });

const pickIds = (ids) => (ids.includes("all") ? pendingSuggestions().map((s) => s.id) : ids.map(Number));

learn
  .command("apply <ids...>")
  .description("Apply suggestions (ids, or all)")
  .action((ids) => {
    const { applied } = decideSuggestions({ apply: pickIds(ids) });
    for (const s of applied) console.log("✓ " + fmtSuggestion(s));
    if (!applied.length) console.log("Nothing applied.");
  });

learn
  .command("reject <ids...>")
  .description("Reject suggestions (ids, or all) — they won't be offered again")
  .action((ids) => {
    const { rejected } = decideSuggestions({ reject: pickIds(ids) });
    for (const s of rejected) console.log("✗ " + fmtSuggestion(s));
    if (!rejected.length) console.log("Nothing rejected.");
  });

const meeting = program
  .command("meeting")
  .description("Meeting notes: record mic + system audio, transcribe locally, summarize with Claude");

meeting
  .command("record")
  .description("Record a meeting (your mic + the Mac's sound) until Enter, then transcribe + summarize")
  .option("-d, --device <spec>", "avfoundation mic spec", (config.app && config.app.device) || ":0")
  .option("--no-summary", "stop after the transcript")
  .action(async (opts) => {
    const rec = new MeetingRecorder({
      dir: newMeetingDir(),
      device: opts.device,
      systapBin: join(ROOT, (config.meeting && config.meeting.systapBin) || "native/build/systap"),
      log: (m) => console.error(m),
    });
    const dir = await rec.start();
    console.log(`● recording meeting → ${dir}\n  press Enter to stop.`);
    process.stdin.resume();
    await new Promise((r) => process.stdin.once("data", r));
    process.stdin.pause();
    await rec.stop();
    await runProcess(dir, { summary: opts.summary });
  });

meeting
  .command("process <dir>")
  .description("Transcribe (cached in segments.json) and summarize a recorded meeting folder")
  .option("--no-summary", "write transcript.md only")
  .option("--retranscribe", "ignore segments.json and run whisper again")
  .option("--json", "print { transcriptPath, summaryPath, title, … } as JSON (progress to stderr)")
  .action((dir, opts) => runProcess(dir, opts));

meeting
  .command("export")
  .description("Copy every meeting summary to meeting.exportDir (also done after each new summary)")
  .action(() => {
    if (!exportDir()) throw new Error("meeting.exportDir is not set in config.json");
    const done = recentMeetings(Infinity).map((m) => exportSummary(m.dir)).filter(Boolean);
    console.log(`✓ ${done.length} summar${done.length === 1 ? "y" : "ies"} → ${exportDir()}`);
  });

async function runProcess(dir, { summary = true, retranscribe = false, json = false } = {}) {
  const out = json ? (s) => process.stderr.write(s) : (s) => process.stdout.write(s);
  const r = await processMeeting(dir, { summary, retranscribe, log: out });
  if (json) return console.log(JSON.stringify(r));
  console.log(`\n✓ transcript: ${r.transcriptPath} (${r.blocks} blocks)`);
  if (r.summaryPath) console.log(`✓ summary:    ${r.summaryPath}${r.title ? ` — ${r.title}` : ""}`);
  if (r.exportPath) console.log(`✓ copied to:  ${r.exportPath}`);
  else if (!r.blocks) console.log("∅ no speech — nothing to summarize");
}

const english = program
  .command("english")
  .description("English tutor (D61): review what you said in English in your meetings");

english
  .command("review [meetings...]")
  .description("Review your English in meetings (default: the newest one) → corrections, pronunciation, HTML report")
  .option("--last", "the newest meeting with English (default)")
  .option("-s, --since <when>", "meetings since: today | week | month | YYYY-MM-DD")
  .option("--all", "every processed meeting")
  .option("--force", "redo the Claude review and the pronunciation pass (cached otherwise)")
  .option("--no-pronunciation", "skip the local pronunciation pass")
  .option("--no-tts", "don't read the corrections aloud with Kokoro")
  .option("--open", "open the report when done")
  .option("--json", "print the result as JSON (progress to stderr)")
  .action(async (ids, opts) => {
    const out = opts.json ? (s) => process.stderr.write(s) : (s) => process.stdout.write(s);
    const { reviewMeetings, selectMeetings } = await import("../src/english/tutor.js");
    const list = selectMeetings({ ids, all: opts.all, since: opts.since, last: opts.last });
    if (!list.length) {
      if (opts.json) return console.log(JSON.stringify({ meetings: [], overallReport: null }));
      return console.log("No meeting with enough English to review.");
    }
    out(`Reviewing ${list.length} meeting(s): ${list.map((m) => m.id).join(", ")}\n`);
    const t0 = Date.now();
    const r = await reviewMeetings(list, { force: opts.force, pronunciation: opts.pronunciation, tts: opts.tts, log: out });
    if (opts.json) return console.log(JSON.stringify({ ...r, ms: Date.now() - t0 }));
    for (const m of r.meetings) console.log(`✓ ${m.id}: ${m.issues} correction(s) in ${m.words} words${m.fresh ? "" : " (cached)"} → ${m.reportPath}`);
    for (const e of r.errors) console.log(`✗ ${e}`);
    console.log(`✓ overview: ${r.overallReport}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    if (opts.open) {
      const { execFileSync } = await import("node:child_process");
      execFileSync("open", [list.length === 1 && r.meetings[0] ? r.meetings[0].reportPath : r.overallReport]);
    }
  });

english
  .command("report")
  .description("Rebuild the overview (data/english/profile.json + report.html) from reviewed meetings")
  .option("--open", "open it in the browser")
  .action(async (opts) => {
    const { rebuildProfile } = await import("../src/english/tutor.js");
    const { profile, reportPath } = rebuildProfile();
    console.log(`✓ ${profile.meetingsReviewed} meeting(s), ${profile.words} words → ${reportPath}`);
    for (const [n, f] of profile.focus.entries()) console.log(`  ${n + 1}. ${f.key}${f.trend && f.trend !== "unknown" ? ` (${f.trend})` : ""}`);
    if (opts.open) {
      const { execFileSync } = await import("node:child_process");
      execFileSync("open", [reportPath]);
    }
  });

program
  .command("devices")
  .description("List audio input devices (find your mic for config.app.device)")
  .action(() => {
    console.log(listDevices());
  });

program
  .command("cost")
  .description("Refine-pass usage + estimated cost from the local ledger (data/usage.jsonl)")
  .option("-s, --since <range>", "today | week | all", "all")
  .action((opts) => {
    const { since, total, byCommand } = costSummary({ since: opts.since });
    console.log(
      `Usage (${since}): ${total.n} call${total.n === 1 ? "" : "s"} · ` +
        `${total.i} in / ${total.o} out · $${total.c.toFixed(4)}`,
    );
    for (const r of byCommand) {
      console.log(
        `  ${r.command}/${r.provider}: ${r.n}× · ${r.i}/${r.o} tok · $${(r.c || 0).toFixed(4)}`,
      );
    }
  });

program
  .command("speak [text...]")
  .description("Read text aloud with the local Kokoro voice (D57). No text → reads stdin")
  .option("-f, --file <path>", "read this text file")
  .option("-o, --out <wav>", "write a WAV instead of playing it")
  .option("-l, --lang <pt|en>", "language (default: detected)")
  .option("--voice <own|kokoro>", "Portuguese voice (default: the tray menu choice)")
  .action(async (words, opts) => {
    const { readFileSync, writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { execFileSync } = await import("node:child_process");
    const tts = await import("../src/tts.js");
    let text = opts.file ? readFileSync(opts.file, "utf8") : words.join(" ");
    if (!text.trim() && !process.stdin.isTTY) text = readFileSync(0, "utf8");
    const chunks = tts.splitForSpeech(text);
    if (!chunks.length) throw new Error("nothing to read");
    const lang = opts.lang || tts.detectLang(text);
    const server = await tts.createTtsServer({ log: (m) => process.stderr.write(m + "\n"), idleMs: 60000 });
    // Same Portuguese voice as the tray menu (D59); --voice overrides it.
    const ptVoice = opts.voice || tts.readTtsPrefs(join(config.paths.data, "tts.json")).ptVoice;
    const { engine, voice, lang: code } = tts.voiceFor(lang, config.tts, ptVoice === "kokoro" ? [] : server.cloneLangs);
    if (!server.installed) throw new Error("Kokoro model missing — see docs/INSTALL.md steps 5 and 7");
    try {
      process.stderr.write(`Starting the voice (${engine === "qwen" ? "your voice" : voice})…\n`);
      await server.ensure();
      const port = server.port;
      if (opts.out) {
        const wavs = [];
        for (const c of chunks) wavs.push(await tts.synthesize(c.text, { port, engine, voice, lang: code }));
        writeFileSync(opts.out, tts.joinWavs(wavs, { gapMs: 120 }));
        console.log(`✓ ${opts.out}`);
        return;
      }
      const dir = mkdtempSync(join(tmpdir(), "brain-speak-"));
      try {
        let next = tts.synthesize(chunks[0].text, { port, engine, voice, lang: code });
        for (let i = 0; i < chunks.length; i++) {
          const wav = await next;
          if (i + 1 < chunks.length) next = tts.synthesize(chunks[i + 1].text, { port, engine, voice, lang: code });
          const f = join(dir, `${i}.wav`);
          writeFileSync(f, wav);
          process.stderr.write(chunks[i].text + "\n");
          execFileSync("afplay", [f]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      server.stop();
    }
  });

program.parseAsync().catch((err) => {
  console.error(`\n✗ ${err.message}`);
  process.exitCode = 1;
});
