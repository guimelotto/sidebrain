import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

// Cost ledger — one JSON object per line in data/usage.jsonl. Append-only, no
// database: a handful of LLM callers (refine, meeting summary), so a flat file is enough and keeps
// the app free of native deps.
const LEDGER = () => join(config.paths.data, "usage.jsonl");

/**
 * Estimated USD cost of one call, from config.pricing (USD per 1M tokens).
 * A model with no pricing entry costs $0.
 */
export function costOf(model, usage = {}) {
  // The API may answer with a dated id (claude-haiku-4-5-20251001) for an alias
  // we price as claude-haiku-4-5 — strip the date suffix if there's no exact row.
  const pricing = config.pricing || {};
  const p = pricing[model] || pricing[String(model).replace(/-\d{8}$/, "")];
  if (!p) return 0;
  const M = 1e6;
  return (
    ((usage.input_tokens || 0) * (p.input || 0)) / M +
    ((usage.output_tokens || 0) * (p.output || 0)) / M +
    ((usage.cache_read_input_tokens || 0) * (p.cacheRead || 0)) / M +
    ((usage.cache_creation_input_tokens || 0) * (p.cacheWrite || 0)) / M
  );
}

/**
 * Append one row to the ledger and return the computed cost.
 * Best-effort: a ledger failure can never break a dictation.
 * `cost` overrides the price lookup — the subscription path (D35) logs its tokens at $0.
 */
export function recordUsage({ command, provider, model, usage = {}, cost: fixedCost }) {
  const cost = fixedCost ?? costOf(model, usage);
  try {
    mkdirSync(config.paths.data, { recursive: true });
    appendFileSync(
      LEDGER(),
      JSON.stringify({
        ts: new Date().toISOString(),
        command,
        provider,
        model: model || null,
        input_tokens: usage.input_tokens || 0,
        output_tokens: usage.output_tokens || 0,
        cache_read: usage.cache_read_input_tokens || 0,
        cache_write: usage.cache_creation_input_tokens || 0,
        cost_usd: cost,
      }) + "\n",
    );
  } catch {
    /* ledger is best-effort */
  }
  return cost;
}

/** Read the ledger, skipping any corrupt line. */
export function readLedger() {
  try {
    return readFileSync(LEDGER(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return []; // no ledger yet
  }
}

function cutoffFor(since) {
  if (!since || since === "all") return null;
  const d = new Date();
  if (since === "today") {
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }
  if (since === "week") {
    d.setDate(d.getDate() - 7);
    return d.toISOString();
  }
  return null;
}

/** Aggregate the ledger: grand total + a per-provider breakdown. */
export function costSummary({ since = "all" } = {}) {
  const cutoff = cutoffFor(since);
  const rows = readLedger().filter((r) => !cutoff || r.ts >= cutoff);

  const total = { n: 0, i: 0, o: 0, c: 0 };
  const groups = new Map();
  for (const r of rows) {
    total.n += 1;
    total.i += r.input_tokens || 0;
    total.o += r.output_tokens || 0;
    total.c += r.cost_usd || 0;
    const key = `${r.command}/${r.provider}`;
    const g = groups.get(key) || { command: r.command, provider: r.provider, n: 0, i: 0, o: 0, c: 0 };
    g.n += 1;
    g.i += r.input_tokens || 0;
    g.o += r.output_tokens || 0;
    g.c += r.cost_usd || 0;
    groups.set(key, g);
  }

  const byCommand = [...groups.values()].sort((a, b) => b.c - a.c || b.n - a.n);
  return { since: since || "all", total, byCommand };
}
