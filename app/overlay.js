// Live-preview overlay (D48): a small translucent bar near the bottom of the screen the
// mouse is on, showing what the preview model hears while the dictate key is held —
// or, in waveform mode, just a moving mic level so you can see audio is coming in.
// It never takes focus or mouse clicks — the paste must still land in the app you were
// typing in — and it's created once, hidden, so the first show is instant.
import { BrowserWindow, screen } from "electron";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const WIDTH = 680;
const HEIGHT = 110;
let win = null;
let ready = false;
let queued = null;
let hideTimer = null; // the window hides only after the page's fade-out has run
const FADE_MS = 280;

export function createOverlay() {
  if (win && !win.isDestroyed()) return;
  win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: join(HERE, "overlay-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true);
  win.loadFile(join(HERE, "overlay.html"));
  win.webContents.once("did-finish-load", () => {
    ready = true;
    if (queued) send(queued);
    queued = null;
  });
  win.on("closed", () => {
    win = null;
    ready = false;
  });
}

function send(msg) {
  if (!win || win.isDestroyed()) return;
  if (!ready) {
    queued = msg;
    return;
  }
  win.webContents.send("overlay", msg);
}

function place() {
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { x, y, width, height } = d.workArea;
  win.setBounds({ x: Math.round(x + (width - WIDTH) / 2), y: Math.round(y + height - HEIGHT - 40), width: WIDTH, height: HEIGHT });
}

/**
 * Show (or update) the overlay. state: "listening" | "final". mode: "text" (live
 * preview words) | "wave" (scrolling mic level) | "pulse" (one circle that swells with
 * the voice). `rainbow` colors the pulse (D54). Fades in and out. Never steals focus.
 */
export function showOverlay(text, { state = "listening", mode = "text", rainbow = false } = {}) {
  createOverlay();
  clearTimeout(hideTimer); // shown again mid fade-out: just fade back in
  hideTimer = null;
  if (!win.isVisible()) {
    place();
    win.showInactive();
  }
  send({ text, state, mode, rainbow });
}

/** Push one mic level (0..1) to the waveform. Dropped while the page is loading. */
export function overlayLevel(v) {
  if (!win || win.isDestroyed() || !ready || !win.isVisible()) return;
  win.webContents.send("overlay-level", v);
}

/** Fade out, then hide the window. */
export function hideOverlay() {
  if (!win || win.isDestroyed() || !win.isVisible() || hideTimer) return;
  send({ text: "", state: "hidden" });
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (win && !win.isDestroyed()) win.hide();
  }, FADE_MS);
}
