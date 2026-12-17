// Preload for the read-aloud player (D57): a tiny, explicit bridge — no Node in the page.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("player", {
  chunk: (id, i) => ipcRenderer.invoke("player:chunk", { id, i }),
  saveSpeed: (speed) => ipcRenderer.send("player:speed", speed),
  close: () => ipcRenderer.send("player:close"),
  onStart: (cb) => ipcRenderer.on("player:start", (_e, s) => cb(s)),
  onStop: (cb) => ipcRenderer.on("player:stop", () => cb()),
  onToggle: (cb) => ipcRenderer.on("player:toggle", () => cb()),
});
