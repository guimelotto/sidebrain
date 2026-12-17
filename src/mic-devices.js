import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

// Which mic to record from (D27). config.app.device is the preferred mic (the
// a USB mic at the desk), but away from the desk it isn't plugged in, and the app used
// to record nothing. Now the tray has a Microphone submenu:
//   • "auto" (default): the preferred mic when it's connected, else the built-in one,
//     re-checked while the app runs, so plugging/unplugging just works.
//   • a device name: always that one (falls back like auto while it's missing).
// The choice is one small JSON file in data/ (gitignored) — not config.json, which is
// committed and hand-edited.
//
// parseAudioDevices / pickDevice are pure and tested (tests/mic-devices.test.mjs).

const STATE = join(config.paths.data, "mic.json");

// Virtual devices carry no mic signal — never pick one on our own. The user can
// still choose one by name from the menu.
const VIRTUAL = /blackhole|loopback|soundflower|zoomaudio|microsoft teams|aggregate|virtual/i;
const BUILT_IN = /macbook|built-in|internal/i;

/** Audio input names from `ffmpeg -f avfoundation -list_devices true` stderr, in order. */
export function parseAudioDevices(listing) {
  const names = [];
  let inAudio = false;
  for (const line of String(listing).split("\n")) {
    if (/AVFoundation audio devices:/.test(line)) inAudio = true;
    else if (/AVFoundation video devices:/.test(line)) inAudio = false;
    else if (inAudio) {
      const m = line.match(/\]\s*\[\d+\]\s*(.+?)\s*$/);
      if (m) names.push(m[1]);
    }
  }
  return names;
}

/** Strip the avfoundation ":" prefix from a config spec (":USB Desk Mic" → name). */
export function specToName(spec) {
  return String(spec || "").replace(/^:/, "");
}

/**
 * Resolve the device to record from.
 * @param {string[]} available  names currently connected (parseAudioDevices)
 * @param {string} choice       "auto" or a device name (the menu choice)
 * @param {string} preferred    config.app.device name (the usual desk mic)
 * @returns {string|null} a connected device name, or null if there is none usable
 */
export function pickDevice({ available = [], choice = "auto", preferred = "" } = {}) {
  const has = (n) => n && available.includes(n);
  if (choice !== "auto" && has(choice)) return choice;
  if (has(preferred)) return preferred;
  const real = available.filter((n) => !VIRTUAL.test(n));
  return real.find((n) => BUILT_IN.test(n)) || real[0] || null;
}

/** The saved menu choice ("auto" when unset or unreadable). */
export function readMicChoice() {
  try {
    const { choice } = JSON.parse(readFileSync(STATE, "utf8"));
    return typeof choice === "string" && choice ? choice : "auto";
  } catch {
    return "auto";
  }
}

export function writeMicChoice(choice) {
  mkdirSync(config.paths.data, { recursive: true });
  writeFileSync(STATE, JSON.stringify({ choice }, null, 2));
}
