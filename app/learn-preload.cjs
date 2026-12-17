// Preload for the suggestions window (D51).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("learn", {
  list: () => ipcRenderer.invoke("learn:list"),
  decide: (d) => ipcRenderer.invoke("learn:decide", d),
  close: () => ipcRenderer.send("learn:close"),
});
