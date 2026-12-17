// Read aloud (D57): the tray's text box ("🔊 Read aloud…") and the floating player that
// speaks a text with the local Kokoro voice. The text side (clean, split, language,
// voice) and the server live in ../src/tts.js (tested); this file is the two windows,
// the reading session and their IPC.
//
// The session synthesizes ahead of the player (a few sentences), so the voice starts
// within about a second and never waits between sentences. The player is an <audio>
// element, so macOS shows it in Now Playing and the media keys / AirPods control it.
import { app, BrowserWindow, ipcMain, screen } from "electron";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../src/config.js";
import { createTtsServer, detectLang, readTtsPrefs, saveTtsPrefs, splitForSpeech, synthesize, voiceFor } from "../src/tts.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const STATE = join(config.paths.data, "tts.json"); // { speed, ptVoice } — see readTtsPrefs
const AHEAD = 3; // sentences made ahead of the one playing
const PLAYER_W = 520;
const PLAYER_H = 76;

let server = null;
let reader = null; // text box window
let player = null; // floating player window
let playerReady = false;
let session = null; // { id, chunks, voice, lang, cache: Map<i, Promise<Buffer>> }
let sessionId = 0;
let log = () => {};
let wired = false;

const readSpeed = () => readTtsPrefs(STATE).speed;

/** Set up once from the tray: `log` → app.log. Creates the server manager (not started). */
export async function initReadAloud(opts = {}) {
  log = opts.log || log;
  server = await createTtsServer({ log, preloadClone: ptVoice() === "own" });
  wire();
  return server.installed;
}

/** Portuguese voice (D59): "own" (your cloned voice) or "kokoro" (the Kokoro preset voice). */
export function ptVoice() {
  return readTtsPrefs(STATE).ptVoice;
}

/** Is the own voice set up (both reference files in models/)? */
export function ownVoiceAvailable() {
  return Boolean(server && server.cloneLangs.length);
}

/** Switch the Portuguese voice. Takes effect from the next text read. */
export function setPtVoice(v) {
  saveTtsPrefs(STATE, { ptVoice: v === "kokoro" ? "kokoro" : "own" });
  if (server) server.preloadClone = v !== "kokoro"; // next server start
  log("read aloud: portuguese voice → " + v);
}

export function readAloudInstalled() {
  return Boolean(server && server.installed);
}

export function stopReadAloudServer() {
  if (server) server.stop();
}

// One sentence's audio, made at most once per session.
function chunkAudio(s, i) {
  if (i < 0 || i >= s.chunks.length) return null;
  if (!s.cache.has(i)) {
    const p = server.ensure().then(() => synthesize(s.chunks[i].text, { port: server.port, engine: s.engine, voice: s.voice, lang: s.lang }));
    p.catch(() => {});
    s.cache.set(i, p);
  }
  return s.cache.get(i);
}

function wire() {
  if (wired) return;
  wired = true;
  ipcMain.handle("player:chunk", async (_e, { id, i }) => {
    const s = session;
    if (!s || s.id !== id) return null;
    for (let k = i + 1; k <= i + AHEAD; k++) chunkAudio(s, k); // stay ahead
    for (const k of s.cache.keys()) if (k < i - 2) s.cache.delete(k); // keep memory flat
    try {
      const wav = await chunkAudio(s, i);
      return wav ? new Uint8Array(wav) : null;
    } catch (e) {
      log("read aloud: " + e.message);
      return { error: e.message };
    }
  });
  ipcMain.on("player:speed", (_e, speed) => {
    try {
      saveTtsPrefs(STATE, { speed });
    } catch {
      /* not critical */
    }
  });
  ipcMain.on("player:close", () => stopReading());
  ipcMain.handle("reader:init", () => ({ text: readerText }));
  ipcMain.on("reader:read", (_e, text) => {
    if (reader && !reader.isDestroyed()) reader.close();
    readText(text);
  });
  ipcMain.on("reader:close", () => reader && !reader.isDestroyed() && reader.close());
}

/** Start reading `text` (replaces whatever is playing). Returns false if there's nothing to read. */
export function readText(text) {
  const chunks = splitForSpeech(text);
  if (!chunks.length) return false;
  const lang = detectLang(text);
  const v = voiceFor(lang, config.tts, ptVoice() === "own" ? server.cloneLangs : []);
  session = { id: ++sessionId, text, chunks, engine: v.engine, voice: v.voice, lang: v.lang, cache: new Map() };
  chunkAudio(session, 0); // start the server / first sentence right away
  log(`read aloud: ${chunks.length} sentence(s), ${lang} (${v.voice})`);
  showPlayer({
    id: session.id,
    chunks: chunks.map((c) => ({ text: c.text, para: c.para })),
    lang,
    speed: readSpeed(),
    title: chunks[0].text.slice(0, 60),
  });
  return true;
}

export function stopReading() {
  session = null;
  if (player && !player.isDestroyed() && player.isVisible()) {
    player.webContents.send("player:stop");
    setTimeout(() => player && !player.isDestroyed() && !session && player.hide(), 280); // after the fade-out
  }
}

/** The text being read now, or null. */
export function readingText() {
  return session ? session.text : null;
}

/** Pause / resume (the hotkey while a text is playing). */
export function togglePause() {
  if (player && !player.isDestroyed() && session) player.webContents.send("player:toggle");
}

function createPlayer() {
  if (player && !player.isDestroyed()) return;
  playerReady = false;
  player = new BrowserWindow({
    width: PLAYER_W,
    height: PLAYER_H,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false, // clicks work, but it never takes the keyboard from your app
    acceptFirstMouse: true,
    type: "panel",
    webPreferences: {
      preload: join(HERE, "player-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  player.setAlwaysOnTop(true, "floating");
  player.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  player.loadFile(join(HERE, "player.html"));
  player.webContents.once("did-finish-load", () => {
    playerReady = true;
    if (pendingStart) player.webContents.send("player:start", pendingStart);
    pendingStart = null;
  });
  player.on("closed", () => {
    player = null;
    playerReady = false;
  });
}

let pendingStart = null;
function showPlayer(start) {
  createPlayer();
  if (!player.isVisible()) {
    // Bottom-center of the screen the mouse is on, above the dictation overlay.
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const { x, y, width, height } = d.workArea;
    player.setBounds({ x: Math.round(x + (width - PLAYER_W) / 2), y: Math.round(y + height - PLAYER_H - 150), width: PLAYER_W, height: PLAYER_H });
    player.showInactive();
  }
  if (playerReady) player.webContents.send("player:start", start);
  else pendingStart = start;
}

let readerText = "";
/** The "Read aloud" text box, prefilled with `text` (the clipboard). */
export function openReader(text = "") {
  readerText = text;
  // Warm the voice while the text is being pasted: the first sentence then plays at once.
  if (server && server.installed) server.ensure().catch((e) => log("read aloud: " + e.message));
  if (reader && !reader.isDestroyed()) {
    reader.webContents.send("reader:reload");
    app.focus({ steal: true });
    reader.show();
    reader.focus();
    return;
  }
  reader = new BrowserWindow({
    width: 560,
    height: 420,
    title: "Read aloud",
    alwaysOnTop: true,
    minimizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: {
      preload: join(HERE, "reader-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  reader.loadFile(join(HERE, "reader.html"));
  reader.once("ready-to-show", () => {
    app.focus({ steal: true });
    reader.show();
    reader.focus();
  });
  reader.on("closed", () => {
    reader = null;
  });
}
