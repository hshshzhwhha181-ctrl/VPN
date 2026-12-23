'use strict';

// Development-only smoke hook. With STREKOZA_SMOKE_OUT=<path prefix> an
// unpackaged run drives the real UI through the bridge and then quits:
//
//   wait for "connected" -> VPN.disconnect() -> VPN.connect() -> "connected"
//   -> measure the servers -> switch ad blocking on -> "connected"
//
// It saves <prefix>.png (the window) and <prefix>.json (native state, what the
// page saw and shows, and proof that remote content and unknown IPC methods are
// refused). Exit code 0 only if every step held.

const fs = require('node:fs');

const STEP_TIMEOUT_MS = 30000;
const SETTLE_MS = 2500;

// Runs inside the page, i.e. with exactly the rights the UI has.
const PAGE_SCRIPT = `(async () => {
  const seen = [];
  const reached = (status) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for ' + status + ', saw ' + seen.join(','))), ${STEP_TIMEOUT_MS});
    const check = (state) => {
      if (seen.at(-1) !== state.status) seen.push(state.status);
      if (state.status === status) { clearTimeout(timer); unsubscribe(); resolve(); }
    };
    const unsubscribe = window.VPN.subscribe(check);
    window.VPN.getState().then(check);
  });
  const native = window.strekozaNative;
  const refused = (promise) => promise.then(() => false, () => true);
  const result = { bridgePlatform: window.VPN.platform, steps: [] };
  try {
    await reached('connected');
    result.steps.push('connected at launch');
    await window.VPN.disconnect();
    await reached('disconnected');
    result.steps.push('disconnected on request');
    await window.VPN.connect();
    await reached('connected');
    result.steps.push('reconnected on request');
    await native.invoke('testServers');
    const tested = await native.invoke('getState');
    if (tested.testing || tested.servers.some((server) => server.status === 'unknown')) throw new Error('the servers were not tested');
    result.steps.push('servers tested');
    await native.invoke('setAdblock', { enabled: true });
    await reached('connected');
    if ((await native.invoke('getState')).adblock !== true) throw new Error('ad blocking is not on');
    result.steps.push('connected again with ad blocking');
  } catch (err) {
    result.failure = String(err);
  }
  result.remoteFetchRefused = await refused(fetch('https://example.com/'));
  result.unknownMethodRefused = await refused(native.invoke('remove'));
  result.badOpenExternalRefused = await refused(native.invoke('openExternal', { url: 'file:///etc/passwd' }));
  result.nodeUnreachable = typeof require === 'undefined' && typeof process === 'undefined';
  result.statusesSeen = seen;
  await new Promise((resolve) => setTimeout(resolve, ${SETTLE_MS}));
  result.uiState = await window.VPN.getState();
  result.text = document.body.innerText;
  return result;
})()`;

function runSmoke({ app, win, controller, outPrefix }) {
  win.webContents.once('did-finish-load', async () => {
    let page;
    try {
      page = await win.webContents.executeJavaScript(PAGE_SCRIPT);
    } catch (err) {
      page = { failure: String(err) };
    }
    fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({ native: controller.getState(), page }, null, 2));
    fs.writeFileSync(`${outPrefix}.png`, (await win.webContents.capturePage()).toPNG());
    const ok = !page.failure && page.steps.length === 5 && page.remoteFetchRefused && page.unknownMethodRefused
      && page.badOpenExternalRefused && page.nodeUnreachable && controller.getState().status === 'connected';
    app.exit(ok ? 0 : 1);
  });
}

/**
 * Development-only: with STREKOZA_STATE_LOG=<file> every change of status,
 * server or server list is appended to that file as one JSON line, so a script
 * can follow server selection and failover from outside.
 */
function logStates({ controller, file }) {
  let last = null;
  const write = (state) => {
    const line = JSON.stringify({
      status: state.status,
      error: state.error,
      server: state.server.url,
      serverMode: state.serverMode,
      servers: state.servers,
    });
    if (line === last) return;
    last = line;
    fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...JSON.parse(line) })}\n`);
  };
  controller.onState(write);
  write(controller.getState());
}

module.exports = { runSmoke, logStates };
