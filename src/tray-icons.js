// Menu bar title as monochrome icons (D60).
//
// The tray title used to be emoji text. Now each slot (meeting, lead, language, refine)
// is an SF Symbol (or a short text like "PT") drawn by native/build/trayicons as an
// alpha mask; this module composes the masks into one template image, so macOS tints
// it for light and dark menu bars. Everything here is pure except renderTrayGlyphs,
// which runs the helper once at startup. If the helper is missing or fails, the tray
// falls back to the old emoji title (FALLBACK_EMOJI).
import { spawn } from "node:child_process";
import { killProc } from "./proc.js";

// Slot key → SF Symbol name. Override any of them in config `app.trayIcons`.
// Language codes are not here: a pinned language shows its code as text ("PT").
export const DEFAULT_SYMBOLS = {
  brain: "brain", // idle
  dictate: "waveform", // key held
  locked: "lock", // hands-free lock (D31)
  processing: "hourglass", // transcribing / refining, frame 1
  processingAlt: "hourglass.bottomhalf.filled", // frame 2
  pasted: "checkmark",
  error: "exclamationmark.triangle",
  clipboard: "clipboard", // copied, not pasted
  empty: "waveform.slash", // nothing heard
  notes: "doc.text", // meeting notes ready
  english: "character.book.closed", // English review ready (D61)
  meeting: "phone", // meeting recording (extra leading slot)
  auto: "globe", // language auto-detect (D29)
  refineOn: "sparkles",
  refineOff: "pencil",
  refineNames: "textformat",
};

// How the helper draws: symbols at 14 pt, language codes at 12 pt semibold, on a
// 22 pt tall canvas at 2x (Retina) — close to the system's own menu bar icons.
export const TRAY_REQUEST = { pointSize: 14, textSize: 12, height: 22, scale: 2, weight: "regular" };

// The emoji the title used before D60 — the fallback when the icons can't be drawn,
// and the language flags the dropdown menu still shows.
export const FALLBACK_EMOJI = {
  brain: "🧠", dictate: "⌨️", locked: "🔴", processing: "⏳", processingAlt: "⌛", pasted: "✅",
  error: "⚠️", clipboard: "📋", empty: "∅", notes: "📝", english: "🗣", meeting: "📞", auto: "🌐",
  refineOn: "✨", refineOff: "✏️", refineNames: "🔤", pt: "🇧🇷", en: "🇺🇸",
};

// Which keys can sit in each slot. A slot is as wide as its widest glyph, so the title
// never changes width when the glyph inside a slot changes.
const LEAD_KEYS = ["brain", "dictate", "locked", "processing", "processingAlt", "pasted", "error", "clipboard", "empty", "notes", "english"];
const REFINE_KEYS = ["refineOff", "refineNames", "refineOn"];
export function slotGroups(languages = []) {
  return {
    meeting: ["meeting"],
    lead: LEAD_KEYS,
    lang: ["auto", ...languages.map(langKey)],
    refine: REFINE_KEYS,
  };
}

// Language slot keys are prefixed so a language code can't clash with a symbol key.
export function langKey(code) {
  return code === "auto" ? "auto" : `lang:${code}`;
}

// What to ask the helper to draw: every slot key, with its symbol (config wins) or text.
// A symbol that macOS doesn't know falls back to the default one for that slot.
export function trayIconItems(overrides = {}, languages = []) {
  const items = [];
  for (const [key, def] of Object.entries(DEFAULT_SYMBOLS)) {
    const o = overrides[key];
    const symbol = typeof o === "string" && o.trim() ? o.trim() : def;
    items.push(symbol === def ? { key, symbol } : { key, symbol, fallback: def });
  }
  for (const code of languages) {
    if (code === "auto") continue;
    const o = overrides[code];
    const text = typeof o === "string" && o.trim() ? o.trim() : String(code).toUpperCase();
    items.push({ key: langKey(code), text });
  }
  return items;
}

// Helper JSON reply → { height, scale, masks: { key: { width, alpha: Uint8Array } }, missing }.
export function parseGlyphs(reply) {
  const r = typeof reply === "string" ? JSON.parse(reply) : reply;
  if (!r || !Number.isInteger(r.height) || r.height <= 0 || !r.items) throw new Error("bad trayicons reply");
  const masks = {};
  for (const [key, it] of Object.entries(r.items)) {
    const alpha = new Uint8Array(Buffer.from(it.alpha || "", "base64"));
    if (alpha.length !== it.width * r.height) throw new Error(`bad mask size for ${key}`);
    masks[key] = { width: it.width, alpha };
  }
  return { height: r.height, scale: r.scale || 2, masks, missing: r.missing || [] };
}

// Width (px) of each slot: its widest glyph.
export function cellWidths(masks, groups) {
  const w = {};
  for (const [slot, keys] of Object.entries(groups)) {
    w[slot] = Math.max(0, ...keys.map((k) => (masks[k] ? masks[k].width : 0)));
  }
  return w;
}

// The keys shown right now, in title order: [meeting?, lead, language, refine].
export function traySlots({ meeting = false, lead, lang, refine }) {
  const slots = [];
  if (meeting) slots.push({ slot: "meeting", key: "meeting" });
  slots.push({ slot: "lead", key: lead }, { slot: "lang", key: langKey(lang) }, { slot: "refine", key: refine });
  return slots;
}

// Emoji title for the same slots (fallback when the icons are unavailable).
export function emojiTitle(slots) {
  return slots
    .map(({ key }) => FALLBACK_EMOJI[key] ?? FALLBACK_EMOJI[key.replace(/^lang:/, "")] ?? FALLBACK_EMOJI.auto)
    .join("");
}

// Composes the slot masks side by side into one BGRA bitmap (black, alpha from the
// masks), each glyph centered in its slot's cell, `gap` px between cells.
export function composeTray(glyphs, cells, slots, gap = 8) {
  const { height, masks } = glyphs;
  const width = slots.reduce((s, { slot }) => s + cells[slot], 0) + gap * Math.max(0, slots.length - 1);
  const data = new Uint8Array(Math.max(1, width) * height * 4);
  let x0 = 0;
  for (const { slot, key } of slots) {
    const cell = cells[slot];
    const m = masks[key];
    if (m && m.width) {
      const off = x0 + Math.floor((cell - m.width) / 2);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < m.width; x++) {
          const a = m.alpha[y * m.width + x];
          if (a) data[(y * width + off + x) * 4 + 3] = a;
        }
      }
    }
    x0 += cell + gap;
  }
  return { width: Math.max(1, width), height, data };
}

// Composed bitmaps, cached by the slot keys — a tray update is a Map lookup after the
// first time a state is shown.
export class TrayIconCache {
  constructor(glyphs, groups, gap = 8) {
    this.glyphs = glyphs;
    this.cells = cellWidths(glyphs.masks, groups);
    this.gap = gap;
    this.map = new Map();
  }
  get(slots) {
    const id = slots.map((s) => s.key).join("|");
    let img = this.map.get(id);
    if (!img) {
      img = composeTray(this.glyphs, this.cells, slots, this.gap);
      this.map.set(id, img);
    }
    return img;
  }
}

// Runs the helper once. Resolves the parsed glyphs; rejects on any failure (the caller
// then keeps the emoji title).
export function renderTrayGlyphs(bin, request, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return reject(e);
    }
    let out = "";
    let err = "";
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      killProc(child);
      finish(reject, new Error("trayicons timed out"));
    }, timeoutMs);
    child.on("error", (e) => finish(reject, e));
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      if (code !== 0) return finish(reject, new Error(`trayicons exited ${code}: ${err.trim()}`));
      try {
        finish(resolve, parseGlyphs(out));
      } catch (e) {
        finish(reject, e);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}
