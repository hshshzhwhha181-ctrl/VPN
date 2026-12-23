'use strict';

// The renderer's whole view of the native side: one object, three members,
// exactly as described by the UI <-> native bridge contract.
//
// Methods of invoke() (each is validated again in shell/ipc.js):
//   getState, connect, disconnect, setAutoConnect {enabled}, setAdblock {enabled},
//   setServer {url, enrollKey}, selectServer {url: string|null}, testServers,
//   refreshServers (the former name of testServers), openExternal {url}

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('strekozaNative', {
  platform: 'desktop',
  invoke: (method, payload) => ipcRenderer.invoke('strekoza:invoke', method, payload),
  onState: (callback) => {
    ipcRenderer.on('strekoza:state', (_event, state) => callback(state));
  },
});
