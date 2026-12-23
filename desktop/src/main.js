'use strict';

// Electron main process: window, tray, IPC and OS integration around the
// controller in core/. The renderer only ever loads the shared app screen from
// local files and talks to this process through one validated IPC channel.

const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, Menu, dialog, ipcMain, powerMonitor, safeStorage, session, shell } = require('electron');

const { Controller } = require('./core/controller');
const { createEnrollClient } = require('./core/enroll');
const { createStore } = require('./core/store');
const { createDriver } = require('./core/drivers');
const { TUNNEL_INTERFACE } = require('./core/network');
const { parseInvite } = require('./core/invite');
const { resolvePaths, isFileUrlInside } = require('./shell/paths');
const { loadBuildConfig } = require('./shell/build-config');
const { parseRequest, externalUrl, IpcError } = require('./shell/ipc');
const { watchNetwork } = require('./shell/netwatch');
const { setStartAtLogin, HIDDEN_FLAG } = require('./shell/autostart');
const { createTray } = require('./shell/tray');

const PROTOCOL = 'strekoza';
const ASSETS_DIR = path.join(__dirname, 'assets');
// Statuses in which closing the window keeps the app in the tray.
const KEEP_IN_TRAY = new Set(['connecting', 'connected', 'disconnecting', 'error']);

const startHidden = process.argv.includes(HIDDEN_FLAG);
let paths = null;
let controller = null;
let win = null;
let tray = null;
let quitting = false;

function log(message, err) {
  console.error(`[strekoza] ${message}`, err?.detail ?? err?.message ?? err ?? '');
}

// ---- security ---------------------------------------------------------------

function isAppUrl(url) {
  return isFileUrlInside(paths.uiRoot, url);
}

/** Nothing but the app's own files may load: no remote content, no permissions. */
function lockDownSession(ses) {
  const inline = ['data:', 'blob:', 'devtools:'];
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAppUrl(details.url) && !inline.some((scheme) => details.url.startsWith(scheme)) });
  });
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
}

function openExternal(url) {
  return shell.openExternal(externalUrl(url));
}

function lockDownContents(contents) {
  contents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    openExternal(url).catch((err) => log('refused to open a link', err));
    return { action: 'deny' };
  });
}

// ---- window -------------------------------------------------------------------

/** The live ping runs only while somebody can see it. */
function reportVisibility() {
  controller.setVisible(win !== null && win.isVisible() && !win.isMinimized());
}

function showWindow() {
  if (win === null) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * Create the window and show it as soon as it is painted. A window nobody is to
 * see must not be created at all: until its first show() Electron tells the page
 * it is visible, and the page would play its video to nobody.
 */
function createWindow() {
  win = new BrowserWindow({
    width: 400,
    height: 720,
    minWidth: 360,
    minHeight: 600,
    maxWidth: 560,
    maxHeight: 1000,
    show: false,
    // Painted before the page is, so the window never flashes white.
    backgroundColor: '#000000',
    title: 'Стрекоза VPN',
    icon: path.join(ASSETS_DIR, 'icon.png'),
    autoHideMenuBar: true,
    maximizable: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('close', (event) => {
    if (!quitting && KEEP_IN_TRAY.has(controller.getState().status)) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    win = null;
    reportVisibility();
  });
  for (const change of ['show', 'hide', 'minimize', 'restore']) win.on(change, reportVisibility);
  win.loadFile(paths.uiIndex).catch((err) => log('cannot load the UI', err));
}

// ---- IPC ----------------------------------------------------------------------

function isAppFrame(event) {
  return win !== null && event.sender === win.webContents && isAppUrl(event.senderFrame?.url ?? '');
}

/** Long-running actions are started, not awaited: the UI follows them through state pushes. */
function background(promise, what) {
  promise.catch((err) => log(`${what} failed`, err));
}

function registerIpc() {
  ipcMain.handle('strekoza:invoke', async (event, method, payload) => {
    if (!isAppFrame(event)) throw new IpcError('Запрос отклонён.');
    const request = parseRequest(method, payload);
    switch (request.method) {
      case 'getState':
        return controller.getState();
      case 'connect':
        background(controller.connect(), 'connect');
        return undefined;
      case 'disconnect':
        background(controller.disconnect(), 'disconnect');
        return undefined;
      case 'setAutoConnect':
        await controller.setAutoConnect(...request.args);
        return undefined;
      case 'setAdblock':
        // Restarts a tunnel in use, which takes a moment.
        background(controller.setAdblock(...request.args), 'setAdblock');
        return undefined;
      case 'setServer':
        background(controller.setServer(...request.args), 'setServer');
        return undefined;
      case 'selectServer':
        // An unknown server is refused right here (selectServer throws); the
        // switch itself is followed through state pushes like any connect.
        background(controller.selectServer(...request.args), 'selectServer');
        return undefined;
      case 'testServers':
      case 'refreshServers':
        await controller.testServers();
        return undefined;
      case 'openExternal':
        await shell.openExternal(...request.args);
        return undefined;
      default:
        throw new IpcError('Неизвестная команда.');
    }
  });
}

// ---- deep links -----------------------------------------------------------------

/** strekoza://connect?... switches the VPN server, so it always asks first. */
async function handleDeepLink(argv) {
  const link = argv.find((arg) => arg.toLowerCase().startsWith(`${PROTOCOL}:`));
  if (!link) return;
  let target;
  try {
    target = parseInvite(link);
  } catch {
    return;
  }
  showWindow();
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    title: 'Стрекоза VPN',
    message: `Подключиться к серверу ${new URL(target.url).host}?`,
    detail: 'Весь интернет-трафик этого компьютера пойдёт через этот сервер. Соглашайтесь, только если доверяете тому, кто прислал ссылку.',
    buttons: ['Подключиться', 'Отмена'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response === 0) background(controller.setServer(target.url, target.enrollKey), 'setServer');
}

// ---- lifecycle ------------------------------------------------------------------

async function quitFromTray() {
  quitting = true;
  // Leaving the VPN up with no visible indicator would be a surprise: "Выход" disconnects.
  await Promise.race([
    controller.disconnect(),
    new Promise((resolve) => { setTimeout(resolve, 8000); }),
  ]).catch((err) => log('disconnect on quit failed', err));
  app.quit();
}

function createController() {
  // OS-backed encryption of the stored secrets is used on Windows (DPAPI).
  // On Linux the keyring may be locked or absent when the app starts at login,
  // which would make the device identity unreadable; the state file there is
  // protected by its 0600 mode instead.
  const encryption = process.platform === 'win32' && safeStorage.isEncryptionAvailable()
    ? { encrypt: (text) => safeStorage.encryptString(text), decrypt: (data) => safeStorage.decryptString(data) }
    : {};
  // Development runs may take the baked-in servers from another file.
  const buildConfig = loadBuildConfig((!app.isPackaged && process.env.STREKOZA_BUILD_CONFIG) || undefined);
  return new Controller({
    store: createStore({ dir: app.getPath('userData'), legacyServerUrl: buildConfig.serverUrls?.[0] ?? null, ...encryption }),
    driver: createDriver({
      platform: process.platform,
      resourcesDir: paths.driverResources,
      override: app.isPackaged ? undefined : process.env.STREKOZA_DRIVER,
    }),
    createEnrollClient,
    buildConfig,
    platform: process.platform === 'win32' ? 'windows' : 'linux',
    appVersion: app.getVersion(),
    deviceName: os.hostname(),
    // Started hidden at login, the app must not throw an OS prompt at the user.
    promptOnLaunch: !startHidden,
    log,
  });
}

async function main() {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.setAppUserModelId('app.strekoza.vpn');
  // Every renderer is sandboxed. The exception is an explicit --no-sandbox,
  // which Chromium insists on when it is run as root (containers, CI).
  if (!app.commandLine.hasSwitch('no-sandbox')) app.enableSandbox();
  Menu.setApplicationMenu(null);
  app.on('web-contents-created', (_event, contents) => lockDownContents(contents));
  app.on('second-instance', (_event, argv) => {
    if (controller === null) return;
    showWindow();
    void handleDeepLink(argv);
  });
  app.on('before-quit', () => {
    quitting = true;
    controller?.stop();
  });
  // Closing the window while idle ends the app; while the tunnel is in use the window only hides.
  app.on('window-all-closed', () => app.quit());

  await app.whenReady();
  paths = resolvePaths({ packaged: app.isPackaged, resourcesPath: process.resourcesPath });
  lockDownSession(session.defaultSession);
  if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL);

  controller = createController();
  registerIpc();
  try {
    tray = createTray({
      assetsDir: ASSETS_DIR,
      actions: {
        connect: () => background(controller.connect(), 'connect'),
        disconnect: () => background(controller.disconnect(), 'disconnect'),
        setAutoConnect: (enabled) => background(controller.setAutoConnect(enabled), 'setAutoConnect'),
        selectServer: (url) => {
          try {
            background(controller.selectServer(url), 'selectServer');
          } catch (err) {
            log('server choice refused', err);
          }
        },
        open: showWindow,
        quit: () => void quitFromTray(),
      },
    });
  } catch (err) {
    log('tray is unavailable', err);
  }

  let loginItem = null;
  const reflect = (state) => {
    if (win !== null) win.webContents.send('strekoza:state', state);
    tray?.update(state);
    if (state.autoConnect !== loginItem) {
      loginItem = state.autoConnect;
      try {
        setStartAtLogin({ app, enabled: loginItem });
      } catch (err) {
        log('cannot update start at login', err);
      }
    }
  };
  controller.onState(reflect);
  // The bridge contract promises the UI a fresh state at least every 2 s while a
  // connection is being made; the controller reports only changes in that phase
  // (once connected, its statistics poll keeps the pushes coming).
  setInterval(() => {
    const state = controller.getState();
    if (state.status === 'connecting') reflect(state);
  }, 2000).unref();

  // Started hidden, the app lives in the tray and the window waits for the first
  // showWindow(). Without a tray the window is the only sign that the VPN runs.
  if (!startHidden || tray === null) createWindow();
  powerMonitor.on('resume', () => controller.kick());
  watchNetwork({ onChange: () => controller.kick(), ignore: TUNNEL_INTERFACE });

  if (!app.isPackaged && process.env.STREKOZA_STATE_LOG) {
    require('./shell/smoke').logStates({ controller, file: process.env.STREKOZA_STATE_LOG });
  }
  if (!app.isPackaged && process.env.STREKOZA_SMOKE_OUT) {
    // It drives the page, so it needs the window even with --hidden.
    if (win === null) createWindow();
    require('./shell/smoke').runSmoke({ app, win, controller, outPrefix: process.env.STREKOZA_SMOKE_OUT });
  }

  // Not awaited: the first connection may sit in an OS prompt for a while.
  background(controller.start(), 'start');
  await handleDeepLink(process.argv);
}

main().catch((err) => {
  log('fatal', err);
  app.exit(1);
});
