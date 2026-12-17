// English tutor (D61), step 5: the progress profile across meetings.
//
// Reads each reviewed meeting's english/result.json and builds data/english/profile.json:
// counts per category and per habit ("pattern") over time, whether each is getting
// better or worse, the pronunciation patterns that stand out, filler use, and the top
// three things to focus on. Pure: the pipeline passes the results in.
import { isFlagged, PATTERNS } from "./pronunciation.js";
import { CATEGORIES } from "./review.js";

const SEVERITY_WEIGHT = { low: 1, medium: 2, high: 3 };

// Words he leans on, counted locally in the literal transcript (per 100 words).
export const FILLER_PATTERNS = {
  "uh/um": /\b(uh+|um+|hmm+)\b/gi,
  yeah: /\byeah\b/gi,
  so: /\bso\b/gi,
  "I think": /\bI think\b/gi,
  "you know": /\byou know\b/gi,
  "I mean": /\bI mean\b/gi,
  basically: /\bbasically\b/gi,
  actually: /\bactually\b/gi,
  "kind of": /\bkind of\b/gi,
  "on my side": /\bon (my|our) side\b/gi,
};

/** Filler counts in a text → { name: count }. Pure. */
export function countFillers(text) {
  const out = {};
  for (const [k, re] of Object.entries(FILLER_PATTERNS)) out[k] = (String(text || "").match(re) || []).length;
  return out;
}

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

/**
 * Compare a rate in the recent half of the meetings against the earlier half.
 * `series` = [{ count, words }] oldest first. → "improving" | "worsening" | "stable" |
 * "new" (only in the recent half) | "gone" (only in the earlier half) | "unknown"
 * (fewer than `minMeetings` meetings or too few words to tell). Pure.
 */
export function trendOf(series, { minMeetings = 4, minWords = 600, minCount = 4, better = 0.75, worse = 1.33 } = {}) {
  const s = series.filter((x) => x.words > 0);
  if (s.length < minMeetings) return "unknown";
  // A habit seen a couple of times, or all in one meeting, has no trend yet.
  if (s.reduce((n, x) => n + x.count, 0) < minCount || s.filter((x) => x.count > 0).length < 2) return "unknown";
  const half = Math.floor(s.length / 2);
  const old = s.slice(0, half);
  const recent = s.slice(half);
  const sum = (arr, k) => arr.reduce((n, x) => n + x[k], 0);
  const ow = sum(old, "words");
  const rw = sum(recent, "words");
  if (ow < minWords / 2 || rw < minWords / 2) return "unknown";
  const or = sum(old, "count") / ow;
  const rr = sum(recent, "count") / rw;
  if (or === 0 && rr === 0) return "stable";
  if (or === 0) return "new";
  if (rr === 0) return sum(old, "count") >= 2 ? "gone" : "stable";
  const k = rr / or;
  return k <= better ? "improving" : k >= worse ? "worsening" : "stable";
}

/**
 * Build the profile from per-meeting results (any order) → the profile object.
 * `knownPatterns` in the result feeds the next review prompt so the same habit keeps
 * the same label across meetings.
 */
export function buildProfile(results, { now = new Date(), recentMeetings = 8 } = {}) {
  const list = results
    .filter((r) => r && r.id && r.words > 0)
    .sort((a, b) => String(a.startedAt || a.id).localeCompare(String(b.startedAt || b.id)));

  const meetings = list.map((r) => {
    const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
    for (const i of r.issues || []) byCategory[i.category] = (byCategory[i.category] || 0) + 1;
    return {
      id: r.id,
      date: (r.startedAt || r.id).slice(0, 10),
      title: r.title || null,
      words: r.words,
      issues: (r.issues || []).length,
      per100: r.words ? round(((r.issues || []).length / r.words) * 100) : 0,
      byCategory,
    };
  });

  const categories = {};
  for (const c of CATEGORIES) {
    const series = list.map((r) => ({ count: (r.issues || []).filter((i) => i.category === c).length, words: r.words }));
    const total = series.reduce((n, x) => n + x.count, 0);
    const words = series.reduce((n, x) => n + x.words, 0);
    categories[c] = { total, per1000: words ? round((total / words) * 1000) : 0, trend: trendOf(series) };
  }

  // Habits: group issues by their pattern label across meetings.
  const pat = new Map();
  list.forEach((r, idx) => {
    for (const i of r.issues || []) {
      const key = i.pattern || i.category;
      const p = pat.get(key) || { pattern: key, category: i.category, count: 0, weight: 0, meetings: new Set(), recent: 0, examples: [] };
      p.count++;
      p.weight += SEVERITY_WEIGHT[i.severity] || 2;
      p.meetings.add(r.id);
      if (idx >= list.length - recentMeetings) p.recent += SEVERITY_WEIGHT[i.severity] || 2;
      if (p.examples.length < 4) p.examples.push({ meeting: r.id, original: i.original, corrected: i.corrected, explanation: i.explanation });
      pat.set(key, p);
    }
  });
  const recentWords = list.slice(-recentMeetings).reduce((n, r) => n + r.words, 0);
  const patterns = [...pat.values()]
    .map((p) => {
      const series = list.map((r) => ({ count: (r.issues || []).filter((i) => (i.pattern || i.category) === p.pattern).length, words: r.words }));
      return {
        pattern: p.pattern,
        category: p.category,
        count: p.count,
        meetings: p.meetings.size,
        per1000: recentWords ? round((p.recent / recentWords) * 1000) : 0, // severity-weighted, recent meetings
        trend: trendOf(series),
        examples: p.examples,
      };
    })
    .sort((a, b) => b.per1000 - a.per1000 || b.count - a.count);

  // Pronunciation: pool hits / chances per pattern; trend on the hit rate.
  const pronunciation = {};
  for (const key of Object.keys(PATTERNS)) {
    let hits = 0;
    let chances = 0;
    let baseline = null;
    let baselineChances = 0;
    const words = new Map();
    const series = [];
    for (const r of list) {
      const p = r.pronunciation && r.pronunciation.patterns && r.pronunciation.patterns[key];
      if (!p) continue;
      hits += p.hits;
      chances += p.chances;
      if (p.baseline != null) baseline = p.baseline;
      if (p.baselineChances != null) baselineChances = p.baselineChances;
      series.push({ count: p.hits, words: p.chances * 10 }); // trendOf wants a volume; chances ×10 keeps its thresholds sane
      for (const w of p.words || []) {
        const cur = words.get(w.word) || { word: w.word, hits: 0, chances: 0 };
        cur.hits += w.hits;
        cur.chances += w.chances;
        words.set(w.word, cur);
      }
    }
    const rate = chances ? round(hits / chances, 3) : 0;
    pronunciation[key] = {
      hits,
      chances,
      rate,
      baseline,
      baselineChances,
      flagged: isFlagged(key, { hits, chances, rate }, baseline, { minChances: 20, baselineChances }),
      trend: trendOf(series, { minWords: 200 }),
      words: [...words.values()].sort((a, b) => b.hits - a.hits).slice(0, 8),
    };
  }

  const totalWords = list.reduce((n, r) => n + r.words, 0);
  const fillers = {};
  for (const k of Object.keys(FILLER_PATTERNS)) {
    const series = list.map((r) => ({ count: (r.fillers && r.fillers[k]) || 0, words: r.verbatimWords || r.words }));
    const n = series.reduce((a, x) => a + x.count, 0);
    const w = series.reduce((a, x) => a + x.words, 0);
    fillers[k] = { per100: w ? round((n / w) * 100) : 0, trend: trendOf(series) };
  }

  return {
    updatedAt: now.toISOString(),
    meetingsReviewed: list.length,
    words: totalWords,
    meetings,
    categories,
    patterns: patterns.slice(0, 40),
    pronunciation,
    fillers,
    focus: pickFocus({ patterns, pronunciation }),
    // Fed back to the reviewer: only habits already seen in 2+ meetings, so one odd label
    // can't copy itself into every later review.
    knownPatterns: patterns.filter((p) => p.meetings >= 2).slice(0, 30).map((p) => p.pattern),
  };
}

// Catch-all labels: real problems, but not one habit you can practise.
const BUCKETS = new Set(["wrong preposition (other)", "wrong word choice"]);

/**
 * Top three things to work on: the two heaviest grammar habits seen in at least two
 * meetings (severity-weighted, recent meetings first) plus the clearest pronunciation
 * pattern if one stands out from the native baseline; else a third grammar habit.
 * Catch-all buckets only fill in when there aren't enough specific habits. Pure.
 */
export function pickFocus({ patterns = [], pronunciation = {} }) {
  const specific = patterns.filter((p) => p.meetings >= 2 && p.category !== "fillers");
  const grammar = [...specific.filter((p) => !BUCKETS.has(p.pattern)), ...specific.filter((p) => BUCKETS.has(p.pattern))];
  const pool = grammar.length >= 2 ? grammar : patterns;
  const focus = pool.slice(0, 2).map((p) => ({
    kind: "grammar",
    key: p.pattern,
    category: p.category,
    trend: p.trend,
    count: p.count,
    example: p.examples[0] || null,
  }));
  const pron = Object.entries(pronunciation)
    .filter(([, p]) => p.flagged)
    .sort((a, b) => (b[1].rate - (b[1].baseline || 0)) * b[1].chances - (a[1].rate - (a[1].baseline || 0)) * a[1].chances)[0];
  if (pron) {
    focus.push({ kind: "pronunciation", key: pron[0], trend: pron[1].trend, rate: pron[1].rate, baseline: pron[1].baseline, words: pron[1].words.slice(0, 4) });
  } else if (pool[2]) {
    const p = pool[2];
    focus.push({ kind: "grammar", key: p.pattern, category: p.category, trend: p.trend, count: p.count, example: p.examples[0] || null });
  }
  return focus.slice(0, 3);
}
