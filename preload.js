// Sandboxed preload (sandbox: true): only contextBridge, ipcRenderer and webUtils are used, so it works without Node.
const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('uc', {
  call: (ch, ...a) => ipcRenderer.invoke(ch, ...a).then(r => { if (!r.ok) throw new Error(r.error); return r.data; }),
  send: (ch, ...a) => ipcRenderer.send(ch, ...a),
  on: (fn) => ipcRenderer.on('ev', (_e, d) => fn(d)),
  clip: { read: () => ipcRenderer.invoke('clip:read'), write: t => ipcRenderer.invoke('clip:write', String(t)) },
  pathFor: (file) => webUtils.getPathForFile(file),
});
