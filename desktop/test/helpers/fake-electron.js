'use strict';

// Runs src/main.js in plain Node: a stand-in for the 'electron' module that has
// just enough of it to start the app and to count its windows. With --hidden
// among the arguments the app starts as it does at login.
//
//   node fake-electron.js <user data dir> [--hidden]
//
// Prints { atStart, opened }: the windows (true = to be shown) right after the
// launch and after a click on the tray icon; `opened` is null when there is no
// tray (FAKE_NO_TRAY=1).

const Module = require('node:module');
const { EventEmitter } = require('node:events');

const windows = [];
let tray = null;

class BrowserWindow extends EventEmitter {
  constructor() {
    super();
    this.visible = false;
    this.webContents = { send() {} };
    windows.push(this);
  }

  async loadFile() { this.emit('ready-to-show'); }
  show() { this.visible = true; }
  focus() {}
  isVisible() { return this.visible; }
  isMinimized() { return false; }
}

class Tray extends EventEmitter {
  constructor() {
    super();
    if (process.env.FAKE_NO_TRAY) throw new Error('no tray here');
    tray = this;
  }

  setImage() {}
  setToolTip() {}
  setContextMenu() {}
}

const app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  commandLine: { hasSwitch: () => false },
  requestSingleInstanceLock: () => true,
  setAppUserModelId() {},
  enableSandbox() {},
  whenReady: async () => {},
  getPath: () => process.argv[2],
  getVersion: () => '0.0.0',
  exit: (code) => process.exit(code),
});

const electron = {
  app,
  BrowserWindow,
  Tray,
  Menu: { setApplicationMenu() {}, buildFromTemplate: (items) => items },
  nativeImage: { createFromPath: (file) => file },
  ipcMain: { handle() {} },
  powerMonitor: new EventEmitter(),
  safeStorage: { isEncryptionAvailable: () => false },
  session: {
    defaultSession: { webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
  },
};

const load = Module._load;
Module._load = (request, ...rest) => (request === 'electron' ? electron : load(request, ...rest));

require('../../src/main');

const look = () => windows.map((win) => win.visible);
setImmediate(() => {
  const atStart = look();
  tray?.emit('click');
  console.log(JSON.stringify({ atStart, opened: tray && look() }));
  process.exit();
});
