'use strict';

// Windows tunnel driver: the AmneziaWG for Windows engine (amneziawg.exe with
// its userspace tunnel on Wintun), run as the tunnel service
// AmneziaWGTunnel$strekoza. The engine comes from the vendor's MSI bundled
// with the app; its manager service and its updater are never installed.
//
// First-time setup is one elevated run of resources/windows/strekoza-setup.ps1
// (one UAC prompt). It leaves behind:
//   - the service, start type "demand", with a DACL entry that lets the
//     installing user start, stop and query it;
//   - %ProgramData%\Strekoza VPN\strekoza.conf, owned by and writable for that
//     user, in a directory only SYSTEM and administrators can change.
// From then on connect, disconnect and config refreshes run unelevated.
//
// The user is not given the right to reconfigure the service (that right is
// equivalent to SYSTEM), so the start type never changes: start at login is the
// application's job (login item + auto-connect), and setAutostart() has nothing
// to do here.
//
// Releases before AmneziaWG ran the tunnel as WireGuardTunnel$strekoza. Setup
// deletes that service; until setup has run, this driver at least stops it (the
// old setup gave the user that right), because a WireGuard tunnel to a server
// that no longer speaks WireGuard would swallow all traffic of the machine.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run: defaultRun } = require('./exec');
const { DriverError } = require('./errors');

const TUNNEL = 'strekoza';
const SERVICE = `AmneziaWGTunnel$${TUNNEL}`;
const LEGACY_SERVICE = `WireGuardTunnel$${TUNNEL}`;
const SERVICE_STOPPED = 1;
const SERVICE_RUNNING = 4;
// Win32 error codes reported by sc.exe as its exit status.
const ERROR_ACCESS_DENIED = 5;
const ERROR_SERVICE_ALREADY_RUNNING = 1056;
const ERROR_SERVICE_DOES_NOT_EXIST = 1060;
const ERROR_SERVICE_NOT_ACTIVE = 1062;
const ERROR_CANCELLED = 1223;

/**
 * Parse "awg show <tunnel> dump": line 1 is the interface, line 2 the single
 * peer. The peer line has the same eight columns as stock WireGuard's.
 */
function parseWgDump(stdout) {
  const peer = stdout.split(/\r?\n/)[1]?.split('\t');
  if (!peer || peer.length < 8 || ![peer[4], peer[5], peer[6]].every((field) => /^[0-9]+$/.test(field))) return null;
  return {
    lastHandshake: peer[4] === '0' ? null : Number(peer[4]) * 1000,
    rx: Number(peer[5]),
    tx: Number(peer[6]),
  };
}

/**
 * Parse "netsh interface ipv4 show subinterfaces". Data rows are
 * "<MTU> <MediaSenseState> <Bytes In> <Bytes Out> <Interface name>"; the header
 * is localised, the rows are not.
 */
function parseSubinterfaces(stdout, name) {
  for (const line of stdout.split(/\r?\n/)) {
    const row = /^\s*[0-9]+\s+[0-9]+\s+([0-9]+)\s+([0-9]+)\s+(.+?)\s*$/.exec(line);
    if (row && row[3] === name) return { rx: Number(row[1]), tx: Number(row[2]) };
  }
  return null;
}

/**
 * @param {object} options
 * @param {string} options.resourcesDir  directory holding windows/strekoza-setup.ps1 and vendor/*.msi
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {Function} [options.run]       process runner (tests)
 */
function createWindowsDriver({ resourcesDir, env = process.env, run = defaultRun }) {
  const win = path.win32;
  // System tools are addressed by full path so that PATH cannot substitute them.
  const system32 = win.join(env.SystemRoot || 'C:\\Windows', 'System32');
  const sc = win.join(system32, 'sc.exe');
  const netsh = win.join(system32, 'netsh.exe');
  const whoami = win.join(system32, 'whoami.exe');
  const powershell = win.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const engineDir = win.join(env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files', 'AmneziaWG');
  const configPath = win.join(env.ProgramData || 'C:\\ProgramData', 'Strekoza VPN', `${TUNNEL}.conf`);
  const setupScript = win.join(resourcesDir, 'windows', 'strekoza-setup.ps1');
  // Set once "awg show" turned out to be refused; cleared on every start.
  let awgRefused = false;
  // Set when the service refused this user (its DACL entry is gone): setup is due again.
  let accessLost = false;
  // The pre-AmneziaWG service is looked for once per run.
  let legacyRetired = false;

  async function serviceState(name = SERVICE) {
    const result = await run(sc, ['query', name], { timeoutMs: 10000 });
    if (result.code !== 0) return null;
    const state = /STATE\s*:\s*([0-9]+)/.exec(result.stdout);
    return state ? Number(state[1]) : null;
  }

  /** Stop a tunnel service left running by a WireGuard-based release. Best effort. */
  async function retireLegacy() {
    if (legacyRetired) return;
    legacyRetired = true;
    const state = await serviceState(LEGACY_SERVICE);
    if (state !== null && state !== SERVICE_STOPPED) await run(sc, ['stop', LEGACY_SERVICE], { timeoutMs: 30000 });
  }

  async function waitForState(wanted, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await serviceState();
      if (state === wanted) return true;
      // A service that fell back to "stopped" while starting has failed.
      if (wanted === SERVICE_RUNNING && state === SERVICE_STOPPED) return false;
      if (state === null || Date.now() >= deadline) return false;
      await new Promise((resolve) => { setTimeout(resolve, 300); });
    }
  }

  function canWriteConfig() {
    try {
      fs.closeSync(fs.openSync(configPath, 'r+'));
      return true;
    } catch {
      return false;
    }
  }

  async function currentUserSid() {
    const result = await run(whoami, ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 10000 });
    const sid = /"(S-1-[0-9-]+)"\s*$/.exec(result.stdout);
    if (result.code !== 0 || !sid) throw new DriverError('setup_failed', { detail: 'cannot determine the user SID' });
    return sid[1];
  }

  function bundledMsi() {
    const dir = win.join(resourcesDir, 'vendor');
    try {
      const name = fs.readdirSync(dir).find((entry) => /^amneziawg-amd64-[0-9.]+\.msi$/.test(entry));
      return name ? win.join(dir, name) : null;
    } catch {
      return null;
    }
  }

  /** Run the setup script; it elevates itself, which is the one UAC prompt. */
  async function elevated(action, extraArgs) {
    const result = await run(powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', setupScript, '-Action', action, ...extraArgs,
    ], { timeoutMs: 15 * 60000 });
    if (result.code === 0) return;
    if (result.code === ERROR_CANCELLED) throw new DriverError('permission_denied');
    if (result.code === 10 || result.code === 11) throw new DriverError('engine_missing');
    throw new DriverError('setup_failed', { detail: `setup script exit code ${result.code}` });
  }

  return {
    async isEngineInstalled() {
      return fs.existsSync(win.join(engineDir, 'amneziawg.exe'));
    },

    /** Setup is needed until the service exists and this user may rewrite its config. */
    async needsFirstTimeSetup() {
      return accessLost || (await serviceState()) === null || !canWriteConfig();
    },

    async setup(configText) {
      const sid = await currentUserSid();
      // %TEMP% is private to the user; the config holds the device key.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strekoza-'));
      const stagedConfig = path.join(dir, `${TUNNEL}.conf`);
      try {
        fs.writeFileSync(stagedConfig, configText, { mode: 0o600 });
        const msi = bundledMsi();
        await elevated('install', ['-ConfigPath', stagedConfig, '-UserSid', sid, ...(msi ? ['-MsiPath', msi] : [])]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      awgRefused = false;
      accessLost = false;
      // The setup script deleted the old service.
      legacyRetired = true;
    },

    /** Rewrite the installed config in place; the caller restarts the tunnel. */
    async writeConfig(configText) {
      let fd;
      try {
        // "r+" never creates or replaces the file, it only needs write access to it.
        fd = fs.openSync(configPath, 'r+');
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, configText, 0);
      } catch (cause) {
        throw new DriverError('setup_failed', { cause });
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },

    async setAutostart() {
      // Nothing to do: see the note at the top of this file.
    },

    async up() {
      awgRefused = false;
      await retireLegacy();
      const result = await run(sc, ['start', SERVICE], { timeoutMs: 30000 });
      if (result.code === ERROR_ACCESS_DENIED) {
        accessLost = true;
        throw new DriverError('permission_required');
      }
      const accepted = result.code === 0 || result.code === ERROR_SERVICE_ALREADY_RUNNING;
      if (!accepted || !(await waitForState(SERVICE_RUNNING, 20000))) {
        throw new DriverError('tunnel_failed', { detail: `sc start exit code ${result.code}` });
      }
    },

    async down() {
      await retireLegacy();
      const result = await run(sc, ['stop', SERVICE], { timeoutMs: 30000 });
      if (result.code === ERROR_SERVICE_NOT_ACTIVE || result.code === ERROR_SERVICE_DOES_NOT_EXIST) return;
      if (result.code !== 0 || !(await waitForState(SERVICE_STOPPED, 15000))) {
        throw new DriverError('tunnel_failed', { detail: `sc stop exit code ${result.code}` });
      }
    },

    /**
     * Preferred path: "awg.exe show strekoza dump". AmneziaWG for Windows, like
     * WireGuard for Windows, allows it for administrators and for the owner of
     * the tunnel's .conf file, and setup makes the user that owner, so this is
     * expected to work unelevated. If it is refused anyway, fall back to what
     * any user may read: the adapter's byte counters from netsh. Those see
     * user traffic only, and there is no handshake information (handshakeKnown
     * false, peerRx and peerTx null).
     */
    async status() {
      const down = { running: false, handshakeKnown: false, lastHandshake: null, rx: 0, tx: 0, peerRx: null, peerTx: null };
      if ((await serviceState()) !== SERVICE_RUNNING) {
        // The first look at the system also clears away an old WireGuard tunnel.
        await retireLegacy();
        return down;
      }
      if (!awgRefused) {
        const dump = await run(win.join(engineDir, 'awg.exe'), ['show', TUNNEL, 'dump'], { timeoutMs: 10000 });
        const peer = dump.code === 0 ? parseWgDump(dump.stdout) : null;
        if (peer) return { running: true, handshakeKnown: true, ...peer, peerRx: peer.rx, peerTx: peer.tx };
        awgRefused = true;
      }
      const table = await run(netsh, ['interface', 'ipv4', 'show', 'subinterfaces'], { timeoutMs: 10000 });
      const counters = (table.code === 0 && parseSubinterfaces(table.stdout, TUNNEL)) || { rx: 0, tx: 0 };
      return { running: true, handshakeKnown: false, lastHandshake: null, ...counters, peerRx: null, peerTx: null };
    },

    async remove() {
      await elevated('uninstall', []);
    },
  };
}

module.exports = { createWindowsDriver, parseWgDump, parseSubinterfaces };
