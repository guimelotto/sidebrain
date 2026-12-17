// Preload for the "Read aloud" text box (D57).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("reader", {
  init: () => ipcRenderer.invoke("reader:init"),
  read: (text) => ipcRenderer.send("reader:read", text),
  close: () => ipcRenderer.send("reader:close"),
  onReload: (cb) => ipcRenderer.on("reader:reload", () => cb()),
});
