// English tutor (D61), step 1: pick the owner's English turns out of a meeting.
//
// Input is the meeting's segments.json (whisper's segments per track, already in
// meeting time, D35/D36). Output is a list of "utterances": consecutive English
// segments from the "me" track joined into one spoken turn, each with a little of what
// the others said just before it, so the reviewer knows what he was answering.
// Everything here is pure, so the tests cover it without audio, whisper or Claude.

// Common Portuguese words that are not also English words. A chunk whisper labelled
// "en" can still hold Portuguese (the language is detected per ≤ 30 s chunk, D36); a
// segment where these make up a real share of the words is dropped.
const PT_WORDS = new Set(
  (
    "não nao é eu você voce vocês isso esse essa então entao tá ta pra para porque que " +
    "uma um mas mais muito também tambem aqui ali agora gente coisa fazer tem ter está " +
    "estou acho vai vou ele ela eles com sem sim ainda depois antes quando onde como " +
    "nós nos dele dela já ja só so lá la daí dai né ne tipo cara beleza obrigado valeu"
  ).split(/\s+/),
);
// Words in both lists that must not count as Portuguese.
const SHARED = new Set(["a", "so", "me", "no", "do", "ta", "la", "ne", "nos", "com", "sem", "para", "como", "tem", "ter", "mas"]);

const words = (text) => String(text || "").toLowerCase().match(/[\p{L}']+/gu) || [];

/** Share (0..1) of a text's words that are Portuguese-only. Pure. */
export function portugueseShare(text) {
  const w = words(text);
  if (!w.length) return 0;
  const pt = w.filter((x) => PT_WORDS.has(x) && !SHARED.has(x)).length;
  // Accented letters English never uses are a strong sign on their own.
  const accents = (String(text).match(/[ãõçáéíóúâêô]/giu) || []).length;
  return Math.min(1, (pt + accents) / w.length);
}

/** Number of words in a text. Pure. */
export const wordCount = (text) => words(text).length;

/**
 * The owner's English turns → [{ id, start, end, text, words, context, segments }].
 *
 *   tracks       segments.json ({ me: { segments }, others: { segments } })
 *   gapMs        join two English "me" segments into one turn when the pause is ≤ this
 *   maxMs        a turn longer than this starts a new one (keeps blocks reviewable)
 *   contextMs    how far back to look for what the others said
 *   contextChars keep at most the last N characters of that context
 *   maxPtShare   a segment with more Portuguese than this is skipped
 *
 * A turn is cut when someone else speaks in between, even inside `gapMs`. Times stay in
 * meeting time (ms); `audioTimes` maps them back onto me.wav.
 */
export function extractUtterances(
  tracks = {},
  { gapMs = 1500, maxMs = 45000, contextMs = 20000, contextChars = 320, maxPtShare = 0.15 } = {},
) {
  const me = ((tracks.me && tracks.me.segments) || [])
    .filter((s) => s && s.text && (s.language || "en") === "en" && portugueseShare(s.text) <= maxPtShare)
    .sort((a, b) => a.start - b.start);
  const others = ((tracks.others && tracks.others.segments) || []).slice().sort((a, b) => a.start - b.start);
  const othersBetween = (a, b) => others.some((o) => o.start > a && o.start < b && wordCount(o.text) >= 3);

  const turns = [];
  for (const s of me) {
    const last = turns[turns.length - 1];
    if (last && s.start - last.end <= gapMs && s.end - last.start <= maxMs && !othersBetween(last.end, s.start)) {
      last.end = Math.max(last.end, s.end);
      last.segments.push({ start: s.start, end: s.end, text: s.text });
    } else {
      turns.push({ start: s.start, end: s.end, segments: [{ start: s.start, end: s.end, text: s.text }] });
    }
  }

  let prevEnd = -Infinity;
  return turns.map((t, i) => {
    const text = t.segments.map((s) => s.text).join(" ").replace(/\s+/g, " ").trim();
    // Context: what the others said since his previous turn (at most contextMs back).
    const from = Math.max(prevEnd, t.start - contextMs);
    let context = others
      .filter((o) => o.end > from && o.start < t.start)
      .map((o) => o.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (context.length > contextChars) context = "…" + context.slice(-contextChars).replace(/^\S*\s/, "");
    prevEnd = t.end;
    return { id: `u${i + 1}`, start: t.start, end: t.end, text, words: wordCount(text), context, segments: t.segments };
  });
}

/**
 * Turns worth sending to the reviewer: drop one- and two-word answers ("Yeah.", "Okay,
 * sure.") — there is nothing to correct in them and they only cost tokens. Pure.
 */
export function reviewable(utterances, { minWords = 4 } = {}) {
  return utterances.filter((u) => (u.verbatim ? wordCount(u.verbatim) : u.words) >= minWords);
}

/**
 * Meeting time → me.wav time. processMeeting stretches a track's times by its
 * driftScale (D36) to line up with the wall clock; the audio itself is not stretched,
 * so divide it back out. `padMs` widens the window a little so the first and last
 * words aren't clipped. Pure.
 */
export function audioTimes({ start, end }, { driftScale = 1, padMs = 0, durationMs = Infinity } = {}) {
  const k = driftScale > 0 ? driftScale : 1;
  return {
    start: Math.max(0, Math.round(start / k) - padMs),
    end: Math.min(durationMs, Math.round(end / k) + padMs),
  };
}

/** Slice 16 kHz mono s16 PCM between two ms marks. Pure. */
export function slicePcm(pcm, { start, end }) {
  const bytesPerMs = 32; // 16000 samples/s × 2 bytes / 1000
  const a = Math.max(0, Math.floor(start * bytesPerMs) & ~1);
  const b = Math.min(pcm.length, Math.floor(end * bytesPerMs) & ~1);
  return pcm.subarray(a, Math.max(a, b));
}

/**
 * Where in a turn a quote was said → the meeting-time window of the segment(s) that
 * hold it, so the report can play just that sentence instead of a 45 s turn. Scores
 * each whisper segment by how many of the quote's words it holds; extends to the next
 * segment when the quote runs past the best one. Falls back to the whole turn. Pure.
 */
export function locateQuote(utterance, quote) {
  const q = words(quote);
  const segs = utterance.segments || [];
  if (!q.length || !segs.length) return { start: utterance.start, end: utterance.end };
  const score = (s) => {
    const w = new Set(words(s.text));
    return q.filter((x) => w.has(x)).length;
  };
  let best = 0;
  segs.forEach((s, i) => {
    if (score(s) > score(segs[best])) best = i;
  });
  let start = segs[best].start;
  let end = segs[best].end;
  if (score(segs[best]) < q.length && segs[best + 1] && score(segs[best + 1]) > 0) end = segs[best + 1].end;
  if (score(segs[best]) < q.length && best > 0 && score(segs[best - 1]) > 0) start = segs[best - 1].start;
  return { start, end };
}
