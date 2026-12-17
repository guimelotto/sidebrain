// English tutor (D61), step 3: Claude reviews the owner's English turns.
//
// The turns go out as text only (rule 2): what he said (two transcripts of the same
// audio) plus a line of what the others said before it. Claude answers with JSON; the
// code below checks every item against the transcript before it is kept, so a made-up
// quote or a "correction" that changes nothing never reaches the report.
// Everything except reviewBlocks() is pure and tested.
import { createHash } from "node:crypto";

export const CATEGORIES = [
  "articles",
  "prepositions",
  "verb_tense",
  "agreement",
  "word_order",
  "pt_transfer",
  "vocabulary",
  "fillers",
];

/** Labels for the report, in Portuguese and English. */
export const CATEGORY_LABELS = {
  articles: { pt: "Artigos", en: "Articles" },
  prepositions: { pt: "Preposições", en: "Prepositions" },
  verb_tense: { pt: "Tempos verbais", en: "Verb tenses" },
  agreement: { pt: "Concordância", en: "Agreement" },
  word_order: { pt: "Ordem das palavras", en: "Word order" },
  pt_transfer: { pt: "Tradução literal / false friend", en: "Portuguese transfer / false friend" },
  vocabulary: { pt: "Vocabulário", en: "Vocabulary" },
  fillers: { pt: "Muletas", en: "Fillers" },
};

const ALIASES = {
  article: "articles",
  preposition: "prepositions",
  tense: "verb_tense",
  tenses: "verb_tense",
  verb_tenses: "verb_tense",
  verb_form: "verb_tense",
  subject_verb_agreement: "agreement",
  concordance: "agreement",
  order: "word_order",
  literal_translation: "pt_transfer",
  false_friend: "pt_transfer",
  portuguese_transfer: "pt_transfer",
  transfer: "pt_transfer",
  word_choice: "vocabulary",
  collocation: "vocabulary",
  filler: "fillers",
  crutch: "fillers",
  crutches: "fillers",
};

export const SEVERITIES = ["low", "medium", "high"];

// Bump when the prompt or the output shape changes: cached reviews made with an older
// version are redone on the next run.
export const PROMPT_VERSION = 6;

// Canonical labels for the habits Brazilian speakers of English tend to have. The
// reviewer picks from these first, so the same habit adds up across meetings in the
// profile instead of being spread over many one-off wordings (D61).
export const SEED_PATTERNS = [
  "on instead of in",
  "wrong preposition (other)",
  "extra preposition after verb",
  "missing third-person -s",
  "plural verb or pronoun mismatch",
  "singular noun instead of plural",
  "uncountable noun used as plural",
  "missing article",
  "extra article",
  "present instead of past",
  "wrong verb form after auxiliary",
  "missing auxiliary or have",
  "-ing vs to + verb",
  "question word order",
  "object or adjective out of place",
  "missing object pronoun",
  "literal translation of a set phrase",
  "false friend",
  "wrong word choice",
  "make / let / do / get confusion",
  "comparative or superlative form",
  "overused filler",
];

const LANG_NAMES = { pt: "Brazilian Portuguese", en: "English", es: "Spanish" };

/**
 * The reviewer's system prompt. `explain` = language of the explanations (the owner's
 * native language reads faster when the point is the English). Pure.
 */
export function buildReviewSystem({ owner = "the speaker", explain = "pt", native = "Brazilian Portuguese" } = {}) {
  const explainName = LANG_NAMES[explain] || explain;
  return `You are an experienced English teacher for adult professionals. Your student, ${owner}, is a ${native} speaker who works in English at a software company. You review what he actually SAID in work meetings, to help him sound more accurate and natural.

INPUT: a JSON list of his turns. Each turn has:
- "id": the turn id;
- "verbatim": a literal speech-to-text pass that keeps hesitations ("uh", "um"), restarts ("the- the") and repeats;
- "plain": a second, cleaner speech-to-text pass of the same audio (may be missing);
- "before": what other people said just before (context only, never review it).
Speech-to-text tends to silently FIX grammar, so a grammar slip that shows in either pass was almost certainly said. Proper names, product names and odd words that differ between the passes are mishearings: ignore them, never correct a name or a technical term, and never flag something that only looks wrong because the transcription is garbled.

FLAG only what a native speaker in a US tech workplace would notice as wrong or clearly non-native:
- articles (missing, extra or wrong a/an/the);
- prepositions;
- verb_tense (wrong tense or verb form, wrong participle, "did went");
- agreement (third-person -s, was/were, plural/singular, "does got");
- word_order (adverb or object in the wrong place, "keep simple everything", question order);
- pt_transfer (a literal translation from Portuguese or a false friend: "push the data", "actually" for "currently", "worth to mention", "make a question", "since 2 years");
- vocabulary (wrong word or collocation, unnatural word choice that is not a direct Portuguese calque);
- fillers (a crutch he leans on so often it gets in the way, at least 5 times in these turns: report at most 1 per review, as a pattern, with how often it shows up in the "explanation").

DO NOT FLAG normal informal spoken English, which natives say all the time:
- dropped subjects or auxiliaries in casual speech ("Should be all set", "Sounds good", "Makes sense", "You coming?");
- "gonna", "wanna", "gotta", "kinda", "guys", "yeah", "cool", "like" as a discourse marker;
- starting with "so", "but", "and"; sentence fragments; trailing off; run-on sentences;
- hesitations, restarts and self-corrections, unless the final version is still wrong;
- an occasional "uh"/"um" (only flag fillers as a pattern);
- tense backshift in reported speech ("he said he will" is fine when it is still true or still ahead);
- causative or result "get" ("I just got it deployed", "let's get this merged"), "got" for "have" ("I got a question"), and "would" / "can" in polite suggestions;
- a word that only sounds off because the transcript may have misheard it (if a fix needs you to guess what he meant, skip it);
- anything that is a matter of style rather than a mistake, or that you are not sure about. When in doubt, leave it out: a wrong correction is worse than a missed one.

For each problem give:
- "turn": the turn id;
- "original": the shortest exact quote from "verbatim" (or from "plain" if only that pass shows it) that contains the mistake, copied character for character, at most 12 words;
- "corrected": his exact words with only the minimal fix (never swap one of his words for another you guess he meant);
- "natural": how a native colleague would most likely say it, only when that differs from "corrected", else null;
- "explanation": one or two short sentences in ${explainName}, saying the rule, plainly;
- "category": one of ${CATEGORIES.join(", ")};
- "severity": "high" (confusing, changes the meaning, or sounds clearly wrong to anyone), "medium" (a noticeable non-native mistake), "low" (a small slip or polish);
- "pattern": the habit behind it, as a label. Use the closest one from this list, copied exactly: ${SEED_PATTERNS.map((x) => `"${x}"`).join(", ")}. Only if none fits, write a new short lowercase label that names the rule, not this sentence (good: "worth + -ing"; bad: "we are not the best on those").
Report the same mistake once per turn, and do not split one mistake into several items.

Also list up to 4 "strengths": things he did well that are worth keeping (a natural idiom, a correct tricky structure, clear phrasing), each with "turn", "quote" (exact words from the transcript) and "why" (one short sentence in ${explainName}).

Answer with ONLY a JSON object, no Markdown fences, in this shape:
{"issues":[{"turn":"u1","original":"…","corrected":"…","natural":null,"explanation":"…","category":"agreement","severity":"medium","pattern":"…"}],"strengths":[{"turn":"u2","quote":"…","why":"…"}],"summary":"two short sentences in ${explainName} about this set of turns"}`;
}

/** The user message for one block of turns. Pure. */
export function buildReviewPrompt(utterances) {
  const turns = utterances.map((u) => {
    const t = { id: u.id, verbatim: u.verbatim || u.text };
    if (u.verbatim && normalize(u.text) !== normalize(u.verbatim)) t.plain = u.text;
    if (u.context) t.before = u.context;
    return t;
  });
  return JSON.stringify(turns, null, 1);
}

/**
 * Split turns into blocks of at most `maxWords` of his speech each, so a long meeting
 * is a few calls instead of one huge one (or one call per turn). Pure.
 */
export function planBlocks(utterances, { maxWords = 1800 } = {}) {
  const blocks = [];
  let cur = [];
  let n = 0;
  for (const u of utterances) {
    const w = u.words || 0;
    if (cur.length && n + w > maxWords) {
      blocks.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(u);
    n += w;
  }
  if (cur.length) blocks.push(cur);
  return blocks;
}

/** Lowercase, drop punctuation and hyphen-restart marks, squeeze spaces. Pure. */
export function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pull the JSON object out of a model answer (tolerates ```json fences and chatter). Pure. */
export function extractJson(text) {
  const s = String(text || "").trim();
  try {
    return JSON.parse(s);
  } catch {
    /* fall through */
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {
      /* fall through */
    }
  }
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(s.slice(a, b + 1));
    } catch {
      /* fall through */
    }
  }
  throw new Error(`reviewer answer is not JSON: ${s.slice(0, 160)}`);
}

const clean = (v, max = 400) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Category name → one of CATEGORIES, or null. Pure. */
export function normalizeCategory(c) {
  const k = String(c || "").toLowerCase().trim().replace(/[\s-]+/g, "_");
  if (CATEGORIES.includes(k)) return k;
  return ALIASES[k] || null;
}

/**
 * Check the reviewer's answer against the turns it was given → { issues, strengths,
 * summary, dropped }. An issue is dropped when its turn is unknown, its quote is not
 * in that turn's transcript, the correction is empty or changes nothing, or the
 * category is unknown. Pure.
 */
export function validateReview(raw, utterances) {
  const byId = new Map(utterances.map((u) => [u.id, u]));
  const dropped = [];
  const issues = [];
  const seen = new Set();
  for (const it of Array.isArray(raw && raw.issues) ? raw.issues : []) {
    const u = byId.get(clean(it && it.turn, 20));
    const original = clean(it && it.original, 200);
    const corrected = clean(it && it.corrected, 240);
    let natural = clean(it && it.natural, 240) || null;
    const category = normalizeCategory(it && it.category);
    const severity = SEVERITIES.includes(String(it && it.severity).toLowerCase()) ? String(it.severity).toLowerCase() : "medium";
    const why = (reason) => dropped.push({ reason, item: it });
    if (!u) {
      why("unknown turn");
      continue;
    }
    if (!category) {
      why("unknown category");
      continue;
    }
    const nOrig = normalize(original);
    const inTurn = nOrig && (normalize(u.verbatim).includes(nOrig) || normalize(u.text).includes(nOrig));
    if (!inTurn) {
      why("quote not in the turn");
      continue;
    }
    // Fillers are a pattern, so "corrected" may be the same words minus the filler.
    if (!corrected || (normalize(corrected) === nOrig && category !== "fillers")) {
      why("correction changes nothing");
      continue;
    }
    if (natural && normalize(natural) === normalize(corrected)) natural = null;
    const key = `${u.id}|${nOrig}`;
    if (seen.has(key)) {
      why("duplicate");
      continue;
    }
    seen.add(key);
    issues.push({
      turn: u.id,
      original,
      corrected,
      natural,
      explanation: clean(it.explanation, 500),
      category,
      severity,
      pattern: clean(it.pattern, 60).toLowerCase() || category,
    });
  }
  const strengths = (Array.isArray(raw && raw.strengths) ? raw.strengths : [])
    .map((s) => ({ turn: clean(s && s.turn, 20), quote: clean(s && s.quote, 200), why: clean(s && s.why, 300) }))
    .filter((s) => {
      const u = byId.get(s.turn);
      const q = normalize(s.quote);
      return u && q && (normalize(u.verbatim).includes(q) || normalize(u.text).includes(q));
    })
    .slice(0, 6);
  return { issues, strengths, summary: clean(raw && raw.summary, 600), dropped };
}

/** Cache key for one meeting's review: prompt version + model + every turn's text. Pure. */
export function reviewKey({ utterances, model, version = PROMPT_VERSION, explain }) {
  const h = createHash("sha1");
  h.update(JSON.stringify({ version, model, explain, t: utterances.map((u) => [u.id, u.verbatim || u.text, u.text]) }));
  return h.digest("hex").slice(0, 16);
}

/**
 * Run the review, one model call per block (two at a time) → { issues, strengths,
 * summaries, dropped, calls, usage, model, ms }. `generate({ system, prompt })` is the
 * backend (subscription or API, injected by the pipeline). A block that fails twice
 * throws — the caller keeps everything else cached and the next run retries.
 */
export async function reviewBlocks(utterances, { generate, system, maxWords = 1800, concurrency = 2, log = () => {} }) {
  const blocks = planBlocks(utterances, { maxWords });
  const results = new Array(blocks.length);
  let next = 0;
  const t0 = Date.now();
  const worker = async () => {
    while (next < blocks.length) {
      const i = next++;
      const block = blocks[i];
      let lastErr;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          log(`  reviewing block ${i + 1}/${blocks.length} (${block.length} turns)…\n`);
          const r = await generate({ system, prompt: buildReviewPrompt(block) });
          results[i] = { ...validateReview(extractJson(r.output), block), usage: r.usage || {}, model: r.model };
          break;
        } catch (e) {
          lastErr = e;
          log(`  block ${i + 1} failed (${e.message.split("\n")[0]})${attempt === 1 ? " — retrying" : ""}\n`);
        }
      }
      if (!results[i]) throw lastErr;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, blocks.length) }, worker));
  const usage = {};
  for (const r of results) for (const [k, v] of Object.entries(r.usage)) if (typeof v === "number") usage[k] = (usage[k] || 0) + v;
  return {
    issues: results.flatMap((r) => r.issues),
    strengths: results.flatMap((r) => r.strengths),
    summaries: results.map((r) => r.summary).filter(Boolean),
    dropped: results.flatMap((r) => r.dropped),
    calls: blocks.length,
    usage,
    model: results.find((r) => r.model)?.model || null,
    ms: Date.now() - t0,
  };
}
