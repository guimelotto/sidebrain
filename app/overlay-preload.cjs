// Preload for the live-preview overlay (D48): receive-only.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("overlay", {
  onUpdate: (cb) => ipcRenderer.on("overlay", (_e, msg) => cb(msg)),
  onLevel: (cb) => ipcRenderer.on("overlay-level", (_e, v) => cb(v)),
});
