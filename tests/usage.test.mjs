import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { freshHome, load, cleanup } from "./helpers.mjs";

const home = freshHome();
const { usage } = await load();
const { costOf, recordUsage, costSummary, readLedger } = usage;
after(() => cleanup(home));

const LEDGER = join(home, "data", "usage.jsonl");
function resetLedger() {
  rmSync(LEDGER, { force: true });
}

test("costOf prices a cloud call from config.pricing (USD per 1M tokens)", () => {
  const c = costOf("claude-sonnet-4-6", { input_tokens: 1_000_000, output_tokens: 1_000_000 });
  assert.equal(c, 18); // 3 in + 15 out
});

test("costOf returns 0 for a model with no pricing row", () => {
  assert.equal(costOf("some-unpriced-model", { input_tokens: 999_999 }), 0);
});

test("costOf counts cache reads and writes", () => {
  const c = costOf("claude-sonnet-4-6", {
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
  });
  assert.equal(Number(c.toFixed(4)), 4.05); // 0.30 + 3.75
});

test("recordUsage appends to the ledger and returns the cost", () => {
  resetLedger();
  const cost = recordUsage({
    command: "dictate",
    provider: "cloud",
    model: "claude-sonnet-4-6",
    usage: { input_tokens: 1000, output_tokens: 500 },
  });
  assert.ok(existsSync(LEDGER));
  assert.equal(Number(cost.toFixed(6)), 0.0105);
  const rows = readLedger();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].command, "dictate");
  assert.equal(rows[0].provider, "cloud");
});

test("recordUsage: a fixed cost (subscription, D35) overrides the price table", () => {
  resetLedger();
  const cost = recordUsage({
    command: "meeting",
    provider: "subscription",
    model: "claude-sonnet-4-6",
    usage: { input_tokens: 15000, output_tokens: 800 },
    cost: 0,
  });
  assert.equal(cost, 0);
  const [row] = readLedger();
  assert.equal(row.cost_usd, 0);
  assert.equal(row.input_tokens, 15000);
});

test("costSummary totals the ledger and groups by command/provider", () => {
  resetLedger();
  for (let i = 0; i < 3; i++) {
    recordUsage({
      command: "dictate",
      provider: "cloud",
      model: "claude-sonnet-4-6",
      usage: { input_tokens: 100, output_tokens: 100 },
    });
  }
  const { total, byCommand } = costSummary({ since: "all" });
  assert.equal(total.n, 3);
  assert.equal(total.i, 300);
  assert.equal(total.o, 300);
  assert.equal(byCommand.length, 1);
  assert.equal(byCommand[0].command, "dictate");
  assert.equal(byCommand[0].n, 3);
});

test("costSummary --since today keeps today's rows", () => {
  resetLedger();
  recordUsage({ command: "dictate", provider: "cloud", model: "claude-sonnet-4-6", usage: {} });
  assert.equal(costSummary({ since: "today" }).total.n, 1);
});

test("a missing ledger reads as empty, not an error", () => {
  resetLedger();
  assert.deepEqual(readLedger(), []);
  assert.equal(costSummary({ since: "all" }).total.n, 0);
});

test("costOf prices a dated model id with its alias row", async () => {
  const { costOf } = usage;
  assert.equal(
    costOf("claude-sonnet-4-6-20260101", { input_tokens: 1e6 }),
    costOf("claude-sonnet-4-6", { input_tokens: 1e6 }),
  );
});
