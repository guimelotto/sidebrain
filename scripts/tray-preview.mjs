#!/usr/bin/env node
// Draws every menu bar state on a light and a dark bar into one PNG, without starting
// the app (D60). Needs the helper: `npm run build:trayicons`.
//   node scripts/tray-preview.mjs [out.png]     (default: data/tray-preview.png)
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { config, ROOT } from "../src/config.js";
import { TrayIconCache, renderTrayGlyphs, slotGroups, trayIconItems, traySlots, TRAY_REQUEST } from "../src/tray-icons.js";

const out = process.argv[2] || join(config.paths.data, "tray-preview.png");
const langs = (config.dictate && config.dictate.languages) || ["pt", "en"];
const overrides = (config.app && config.app.trayIcons) || {};

const glyphs = await renderTrayGlyphs(join(ROOT, "native/build/trayicons"), {
  ...TRAY_REQUEST,
  items: trayIconItems(overrides, langs),
});
if (glyphs.missing.length) console.log("unknown symbols (fallback used):", glyphs.missing.join(", "));
const cache = new TrayIconCache(glyphs, slotGroups(langs));

const L = langs[0];
const STATES = [
  { lead: "brain", lang: L, refine: "refineOn" },
  { lead: "brain", lang: "auto", refine: "refineOff" },
  { lead: "brain", lang: langs[1] || L, refine: "refineNames" },
  { lead: "dictate", lang: L, refine: "refineOn" },
  { lead: "locked", lang: L, refine: "refineOn" },
  { lead: "processing", lang: L, refine: "refineOn" },
  { lead: "processingAlt", lang: L, refine: "refineOn" },
  { lead: "pasted", lang: L, refine: "refineOn" },
  { lead: "error", lang: L, refine: "refineOn" },
  { lead: "clipboard", lang: L, refine: "refineOn" },
  { lead: "empty", lang: L, refine: "refineOn" },
  { lead: "notes", lang: L, refine: "refineOn" },
  { lead: "english", lang: L, refine: "refineOn" },
  { meeting: true, lead: "brain", lang: "auto", refine: "refineOff" },
  { meeting: true, lead: "dictate", lang: L, refine: "refineOn" },
];

// Canvas: one row per state, left column light bar, right column dark bar.
const PAD = 16;
const BAR_H = 48; // 24 pt @2x
const imgs = STATES.map((s) => cache.get(traySlots(s)));
const colW = Math.max(...imgs.map((i) => i.width)) + PAD * 2;
const W = colW * 2;
const H = STATES.length * (BAR_H + 8) + 8;
const rgb = Buffer.alloc(W * H * 3, 255);
const LIGHT = [236, 236, 236];
const DARK = [40, 40, 44];
imgs.forEach((img, row) => {
  const top = 8 + row * (BAR_H + 8);
  [LIGHT, DARK].forEach((bg, col) => {
    const ink = col === 0 ? [0, 0, 0] : [255, 255, 255]; // what macOS does with a template image
    for (let y = 0; y < BAR_H; y++)
      for (let x = 0; x < colW; x++) rgb.set(bg, ((top + y) * W + col * colW + x) * 3);
    const oy = top + Math.floor((BAR_H - img.height) / 2);
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const a = img.data[(y * img.width + x) * 4 + 3] / 255;
        if (!a) continue;
        const i = ((oy + y) * W + col * colW + PAD + x) * 3;
        for (let c = 0; c < 3; c++) rgb[i + c] = Math.round(bg[c] * (1 - a) + ink[c] * a);
      }
  });
});

function png(w, h, rgbBuf) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgbBuf.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, png(W, H, rgb));
console.log(out);
