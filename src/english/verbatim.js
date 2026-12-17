// English tutor (D61), step 2: a more literal transcript of his English turns.
//
// The meeting transcript (D36) is whisper's normal, "clean" output: it drops "uh",
// restarts and repeats, and it quietly fixes small slips (a missing -s, a missing
// article). For a tutor that hides exactly what matters. Each English turn is cut out
// of me.wav and transcribed again with an initial prompt full of disfluencies (whisper
// copies the style of its prompt), temperature 0 with no fallback, and beam 5 — greedy
// decoding looped on restarts ("the- the- the- the- the-") in the tests on real
// meetings. Results are cached per turn in <meeting>/english/verbatim.json.
// Audio only ever goes to whisper on this Mac (rule 1).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config, ROOT } from "../config.js";
import { pcmToWav } from "../mic-buffer.js";
import { inferenceFields, postInference, wordsFromTokens, DEFAULT_SERVER_PORT } from "../whisper.js";
import { audioTimes, slicePcm } from "./extract.js";

export const VERBATIM_VERSION = 1;

// Whisper imitates its prompt's style: hesitations, restarts and a couple of real
// learner slips tell it to keep them instead of tidying up.
export const DEFAULT_VERBATIM_PROMPT =
  "Um, so, uh, I- I think, like, we was gonna... you know, the the thing is, uh, he don't, um, we needs to- to check it.";

/** Collapse a restart loop ("the- the- the- the- the-") to at most `keep` copies. Pure. */
export function collapseRepeats(text, keep = 3) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const out = [];
  let run = 0;
  const key = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
  for (const w of words) {
    const prev = out[out.length - 1];
    run = prev && key(prev) && key(prev) === key(w) ? run + 1 : 0;
    if (run < keep) out.push(w);
  }
  return out.join(" ");
}

/** Cache key for one turn: its window on me.wav. Pure. */
export const turnKey = (at) => `${at.start}-${at.end}`;

/** whisper-server form fields for the literal pass. Pure. */
export function verbatimFields(prompt = DEFAULT_VERBATIM_PROMPT) {
  return {
    ...inferenceFields({ language: "en", prompt, words: true }),
    temperature: "0.0",
    temperature_inc: "0.0", // no fallback to sampling: a retry at 0.2+ invents words
  };
}

/** whisper-cli args for the literal pass (when the warm server is down). Pure. */
export function verbatimCliArgs({ model, wav, prefix, prompt = DEFAULT_VERBATIM_PROMPT }) {
  return ["-m", model, "-f", wav, "-l", "en", "-np", "-ojf", "-of", prefix, "-tp", "0", "-nf", "-bs", "5", "-bo", "5", "--prompt", prompt];
}

/** whisper-cli -ojf output → { text, words: [{ word, p }] }. Pure. */
export function parseFullJson(raw) {
  const j = typeof raw === "string" ? JSON.parse(raw) : raw;
  const segs = j.transcription || [];
  const text = segs.map((s) => s.text || "").join(" ").replace(/\s+/g, " ").trim();
  const tokens = segs.flatMap((s) => (s.tokens || []).map((t) => ({ word: t.text, probability: t.p })));
  return { text, words: wordsFromTokens(tokens) };
}

function runWhisperCli(args) {
  const bin = (config.whisper && config.whisper.bin) || "whisper-cli";
  return new Promise((ok, fail) => {
    const w = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    w.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    w.on("error", (e) => fail(new Error(`${bin}: ${e.message}`)));
    w.on("close", (code) => (code === 0 ? ok() : fail(new Error(`${bin} exited ${code}: ${err.slice(-300)}`))));
  });
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Add `verbatim` (text) and `wordProbs` ([{ word, p }]) to each utterance, from the
 * cache when possible. Mutates and returns the list. Writes the cache after each turn,
 * so an interrupted run keeps what it did.
 */
export async function addVerbatim(utterances, { dir, cacheFile, driftScale = 1, prompt, wavFile = "me.wav", log = () => {} }) {
  const ec = config.english || {};
  prompt = prompt || ec.verbatimPrompt || DEFAULT_VERBATIM_PROMPT;
  const cache = readJson(cacheFile);
  const valid = cache && cache.version === VERBATIM_VERSION && cache.prompt === prompt;
  const items = valid ? cache.items || {} : {};
  const wavPath = join(dir, wavFile);
  let pcm = null;
  const durationMs = () => (pcm ? pcm.length / 32 : Infinity);
  const port = (config.whisper && config.whisper.serverPort) ?? DEFAULT_SERVER_PORT;
  let useServer = (config.whisper && config.whisper.server) ?? true;
  const model = resolve(ROOT, (config.whisper && config.whisper.model) || "models/ggml-large-v3-turbo.bin");
  let tmp = null;
  let done = 0;
  try {
    for (const u of utterances) {
      if (!pcm) {
        if (!existsSync(wavPath)) throw new Error(`no ${wavFile} in ${dir}`);
        pcm = readFileSync(wavPath).subarray(44);
      }
      const at = audioTimes(u, { driftScale, padMs: 250, durationMs: durationMs() });
      u.audio = at;
      const key = turnKey(at);
      if (items[key]) {
        u.verbatim = items[key].text;
        u.wordProbs = items[key].words;
        continue;
      }
      const wavBuf = pcmToWav(slicePcm(pcm, at));
      let r = null;
      if (useServer) {
        try {
          const res = await postInference({ port, fields: verbatimFields(prompt), wavBuf });
          r = { text: res.text, words: wordsFromTokens(res.tokens) };
        } catch (e) {
          useServer = false;
          if (e.code !== "ECONNREFUSED") log(`  whisper server unavailable (${e.message}) — using whisper-cli\n`);
        }
      }
      if (!r) {
        tmp = tmp || mkdtempSync(join(tmpdir(), "brain-english-"));
        const wav = join(tmp, "turn.wav");
        const prefix = join(tmp, "turn");
        writeFileSync(wav, wavBuf);
        await runWhisperCli(verbatimCliArgs({ model, wav, prefix, prompt }));
        r = parseFullJson(readFileSync(`${prefix}.json`, "utf8"));
      }
      r.text = collapseRepeats(r.text);
      items[key] = r;
      u.verbatim = r.text;
      u.wordProbs = r.words;
      done++;
      if (done % 10 === 0) log(`  re-transcribed ${done} turns…\n`);
      writeFileSync(cacheFile, JSON.stringify({ version: VERBATIM_VERSION, prompt, items }, null, 1) + "\n");
    }
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  return { utterances, fresh: done };
}
