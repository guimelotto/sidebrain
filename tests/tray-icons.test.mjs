// Menu bar icons (D60): which glyphs the helper is asked for, and how the slot masks
// compose into one template bitmap. Pure — no helper binary, no Electron.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SYMBOLS,
  TrayIconCache,
  cellWidths,
  composeTray,
  emojiTitle,
  langKey,
  parseGlyphs,
  renderTrayGlyphs,
  slotGroups,
  trayIconItems,
  traySlots,
} from "../src/tray-icons.js";

/** A solid mask `w` px wide and `h` px tall. */
const solid = (w, h, a = 255) => ({ width: w, alpha: new Uint8Array(w * h).fill(a) });

test("trayIconItems: default symbols, language codes as uppercased text", () => {
  const items = trayIconItems({}, ["pt", "en", "es"]);
  const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
  assert.deepEqual(byKey.brain, { key: "brain", symbol: "brain" });
  assert.deepEqual(byKey.locked, { key: "locked", symbol: "lock" });
  assert.deepEqual(byKey.auto, { key: "auto", symbol: "globe" });
  assert.deepEqual(byKey["lang:pt"], { key: "lang:pt", text: "PT" });
  assert.deepEqual(byKey["lang:es"], { key: "lang:es", text: "ES" });
  assert.equal(items.length, Object.keys(DEFAULT_SYMBOLS).length + 3);
});

test("trayIconItems: overrides win, keep the default as fallback; blanks ignored", () => {
  const items = trayIconItems({ brain: "brain.head.profile", pasted: "  ", pt: "BR" }, ["pt"]);
  const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
  assert.deepEqual(byKey.brain, { key: "brain", symbol: "brain.head.profile", fallback: "brain" });
  assert.deepEqual(byKey.pasted, { key: "pasted", symbol: "checkmark" });
  assert.deepEqual(byKey["lang:pt"], { key: "lang:pt", text: "BR" });
});

test("traySlots: order is meeting, lead, language, refine; meeting only while recording", () => {
  assert.deepEqual(
    traySlots({ lead: "brain", lang: "pt", refine: "refineOn" }).map((s) => s.key),
    ["brain", "lang:pt", "refineOn"],
  );
  assert.deepEqual(
    traySlots({ meeting: true, lead: "dictate", lang: "auto", refine: "refineOff" }).map((s) => s.slot),
    ["meeting", "lead", "lang", "refine"],
  );
  assert.equal(langKey("auto"), "auto");
});

test("emojiTitle: the pre-D60 emoji title as fallback", () => {
  assert.equal(emojiTitle(traySlots({ lead: "brain", lang: "pt", refine: "refineOn" })), "🧠🇧🇷✨");
  assert.equal(emojiTitle(traySlots({ meeting: true, lead: "locked", lang: "auto", refine: "refineOff" })), "📞🔴🌐✏️");
  assert.equal(emojiTitle(traySlots({ lead: "processingAlt", lang: "es", refine: "refineNames" })), "⌛🌐🔤");
});

test("parseGlyphs: decodes masks and rejects a wrong size", () => {
  const g = parseGlyphs(
    JSON.stringify({ height: 2, scale: 2, items: { a: { width: 2, alpha: Buffer.from([1, 2, 3, 4]).toString("base64") } }, missing: ["x"] }),
  );
  assert.equal(g.height, 2);
  assert.deepEqual([...g.masks.a.alpha], [1, 2, 3, 4]);
  assert.deepEqual(g.missing, ["x"]);
  assert.throws(() => parseGlyphs({ height: 2, items: { a: { width: 3, alpha: "AAAA" } } }), /bad mask size/);
  assert.throws(() => parseGlyphs({ items: {} }), /bad trayicons reply/);
});

test("cellWidths: each slot is as wide as its widest glyph", () => {
  const masks = { brain: solid(10, 1), dictate: solid(14, 1), auto: solid(9, 1), "lang:pt": solid(11, 1) };
  const w = cellWidths(masks, slotGroups(["pt"]));
  assert.equal(w.lead, 14);
  assert.equal(w.lang, 11);
  assert.equal(w.meeting, 0); // no phone glyph drawn
});

test("composeTray: width doesn't change when the lead glyph changes; glyph centered", () => {
  const h = 2;
  const glyphs = { height: h, masks: { brain: solid(4, h), pasted: solid(2, h), "lang:pt": solid(3, h), refineOn: solid(3, h) } };
  const cells = cellWidths(glyphs.masks, slotGroups(["pt"]));
  const a = composeTray(glyphs, cells, traySlots({ lead: "brain", lang: "pt", refine: "refineOn" }), 1);
  const b = composeTray(glyphs, cells, traySlots({ lead: "pasted", lang: "pt", refine: "refineOn" }), 1);
  assert.equal(a.width, 4 + 1 + 3 + 1 + 3);
  assert.equal(b.width, a.width);
  assert.equal(a.data.length, a.width * h * 4);
  // BGRA, black ink: only alpha is set.
  const alphaRow = (img) => Array.from({ length: img.width }, (_, x) => img.data[x * 4 + 3]);
  assert.deepEqual(alphaRow(a), [255, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255]);
  assert.deepEqual(alphaRow(b), [0, 255, 255, 0, 0, 255, 255, 255, 0, 255, 255, 255]);
  assert.ok(a.data.every((v, i) => i % 4 === 3 || v === 0));
});

test("composeTray: the meeting slot adds its cell in front", () => {
  const h = 1;
  const glyphs = { height: h, masks: { meeting: solid(5, h), brain: solid(4, h), auto: solid(3, h), refineOff: solid(2, h) } };
  const cells = cellWidths(glyphs.masks, slotGroups([]));
  const without = composeTray(glyphs, cells, traySlots({ lead: "brain", lang: "auto", refine: "refineOff" }), 2);
  const withCall = composeTray(glyphs, cells, traySlots({ meeting: true, lead: "brain", lang: "auto", refine: "refineOff" }), 2);
  assert.equal(withCall.width, without.width + 5 + 2);
});

test("TrayIconCache: one bitmap per state, reused", () => {
  const glyphs = { height: 1, masks: { brain: solid(2, 1), auto: solid(2, 1), refineOn: solid(2, 1) } };
  const cache = new TrayIconCache(glyphs, slotGroups([]));
  const slots = traySlots({ lead: "brain", lang: "auto", refine: "refineOn" });
  const first = cache.get(slots);
  assert.equal(cache.get(traySlots({ lead: "brain", lang: "auto", refine: "refineOn" })), first);
  assert.notEqual(cache.get(traySlots({ lead: "pasted", lang: "auto", refine: "refineOn" })), first);
});

test("renderTrayGlyphs: a missing helper rejects (the tray keeps the emoji title)", async () => {
  await assert.rejects(renderTrayGlyphs("/nonexistent/trayicons", { items: [] }));
});
