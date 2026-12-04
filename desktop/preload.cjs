const { contextBridge, ipcRenderer } = require("electron");
function subscribe(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
contextBridge.exposeInMainWorld("alyp", {
  request: (command, args = {}) => ipcRenderer.invoke("alyp", command, args),
  onClosing: (callback) => subscribe("alyp:closing", callback),
  onMinimized: (callback) => subscribe("alyp:minimized", callback),
  onWorkspaceError: (callback) => subscribe("alyp:workspace-error", callback),
});
