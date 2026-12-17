// "Review suggestions" window (D51): the pending `brain learn` suggestions, each with a
// checkbox. Checked ones are applied (dictionary / whisper prompt), unchecked ones are
// rejected and never offered again. The logic lives in ../src/learn.js (tested).
import { app, BrowserWindow, ipcMain } from "electron";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decideSuggestions, pendingSuggestions } from "../src/learn.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
let win = null;
let wired = false;
let hooks = { log: () => {}, onChange: () => {} };

function wire() {
  if (wired) return;
  wired = true;
  ipcMain.handle("learn:list", () => pendingSuggestions());
  ipcMain.handle("learn:decide", (_e, { apply, reject }) => {
    const r = decideSuggestions({ apply, reject });
    hooks.log(`learn: applied ${r.applied.length}, rejected ${r.rejected.length}`);
    hooks.onChange();
    return { applied: r.applied.length, rejected: r.rejected.length };
  });
  ipcMain.on("learn:close", () => win && win.close());
}

export function openLearnWindow({ log, onChange } = {}) {
  hooks = { log: log || hooks.log, onChange: onChange || hooks.onChange };
  wire();
  if (win && !win.isDestroyed()) {
    win.webContents.reload();
    app.focus({ steal: true });
    win.show();
    return;
  }
  win = new BrowserWindow({
    width: 620,
    height: 480,
    title: "Sidebrain — suggestions",
    alwaysOnTop: true,
    minimizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: { preload: join(HERE, "learn-preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(join(HERE, "learn.html"));
  win.once("ready-to-show", () => {
    app.focus({ steal: true });
    win.show();
  });
  win.on("closed", () => {
    win = null;
  });
}
