// Preload for the Fix window (D47): a tiny, explicit bridge — no Node in the page.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("fix", {
  init: () => ipcRenderer.invoke("fix:init"),
  save: (payload) => ipcRenderer.invoke("fix:save", payload),
  addDict: (fixes) => ipcRenderer.invoke("fix:addDict", { fixes }),
  close: () => ipcRenderer.send("fix:close"),
  onReload: (cb) => ipcRenderer.on("fix:reload", () => cb()),
});
