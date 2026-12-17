// "Fix last dictation" window (D47). A small editor for a past dictation: the owner
// types what it should have said, brain keeps the before/after pair
// (../src/corrections.js) and offers the word changes ("gira" → "Jira") as dictionary
// entries. The fixed text also goes to the clipboard, ready to paste over the wrong one.
// The logic lives in src/ (tested); this file is only the window and its IPC.
import { app, BrowserWindow, clipboard, ipcMain } from "electron";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recentDictations, markCorrected } from "../src/dictation-history.js";
import { recordCorrection } from "../src/corrections.js";
import { addToDictionary } from "../src/dictionary.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
let win = null;
let wired = false;
let hooks = { log: () => {}, onChange: () => {} };

function wire() {
  if (wired) return;
  wired = true;
  ipcMain.handle("fix:init", () => ({
    entries: recentDictations(10).map((e) => ({
      ts: e.ts,
      lang: e.lang,
      text: e.corrected || e.text,
      original: e.text,
      doubts: e.doubts || [],
    })),
  }));
  ipcMain.handle("fix:save", (_e, { ts, lang, before, after }) => {
    const rec = recordCorrection({ ts, lang, before, after });
    markCorrected(ts, after);
    clipboard.writeText(after);
    hooks.log(`correction saved (${rec.changes.length} change(s)): ${rec.changes.map((c) => `${c.from} → ${c.to}`).join(", ")}`);
    hooks.onChange();
    return { changes: rec.changes };
  });
  ipcMain.handle("fix:addDict", (_e, { fixes }) => {
    const added = addToDictionary(fixes || []);
    hooks.log(`dictionary +${added.length}: ${added.map((a) => `${a.from} → ${a.to}`).join(", ")}`);
    return { added };
  });
  ipcMain.on("fix:close", () => win && win.close());
}

/** Open (or focus) the window. `log` → app.log; `onChange` → refresh the tray menu. */
export function openFixWindow({ log, onChange } = {}) {
  hooks = { log: log || hooks.log, onChange: onChange || hooks.onChange };
  wire();
  if (win && !win.isDestroyed()) {
    win.webContents.send("fix:reload");
    app.focus({ steal: true });
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 560,
    height: 420,
    title: "Fix dictation",
    alwaysOnTop: true,
    resizable: true,
    minimizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: {
      preload: join(HERE, "fix-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(join(HERE, "fix.html"));
  win.once("ready-to-show", () => {
    app.focus({ steal: true }); // tray-only app: bring the window in front of the active one
    win.show();
    win.focus();
  });
  win.on("closed", () => {
    win = null;
  });
}
