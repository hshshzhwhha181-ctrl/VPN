'use strict';

// The renderer's whole view of the native side: one object, three members,
// exactly as described by the UI <-> native bridge contract.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('strekozaNative', {
  platform: 'desktop',
  invoke: (method, payload) => ipcRenderer.invoke('strekoza:invoke', method, payload),
  onState: (callback) => {
    ipcRenderer.on('strekoza:state', (_event, state) => callback(state));
  },
});
