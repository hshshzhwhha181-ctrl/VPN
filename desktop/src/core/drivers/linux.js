'use strict';

// Linux tunnel driver: the AmneziaWG engine that the app ships itself
// (amneziawg-go, awg, awg-quick - see scripts/build-awg-linux.sh), run as the
// systemd unit strekoza-awg.service. Nothing from the distribution's WireGuard
// or AmneziaWG packages is used. Everything privileged goes through the root
// helper script (resources/linux/strekoza-helper):
//
//   first-time setup   pkexec /bin/sh <private copy of the helper> install
//                      -> one administrator prompt; installs the engine, the
//                      unit and the helper to root-owned paths, plus a polkit
//                      action for the helper
//   afterwards         pkexec <installed helper> up|down|write-config|...
//                      -> no prompt for the active local user
//
// Where polkit will not authorise the installed helper silently (a remote or
// inactive session), unattended operations are refused instead of raising
// password prompts in the background; operations the user asked for go ahead
// and let polkit ask.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run: defaultRun } = require('./exec');
const { DriverError } = require('./errors');

const TUNNEL = 'strekoza';
const POLKIT_ACTION = 'app.strekoza.vpn.helper';
const INSTALLED_HELPER = '/usr/local/lib/strekoza/strekoza-helper';
const INSTALLED_ENGINE = '/usr/local/lib/strekoza/bin';
const ENGINE_FILES = ['amneziawg-go', 'awg', 'awg-quick'];
const BIN_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
// pkexec: 126 = the user dismissed the prompt, 127 = authorisation could not be obtained.
const PKEXEC_DENIED = new Set([126, 127]);
// How long a reading of the engine's own numbers is reused. Each reading costs a
// pkexec round trip (and a line in the system auth log); the controller asks for
// a fresh one at the few moments when it matters.
const ENGINE_TTL_MS = 30000;
const ENGINE_UNKNOWN = { known: false, lastHandshake: null, rx: null, tx: null };

/**
 * @param {object} options
 * @param {string} options.helperSource  path of the helper shipped with the app
 * @param {string} options.engineSource  directory with the engine files shipped with the app
 * @param {string} [options.root]        filesystem prefix (tests)
 * @param {Function} [options.run]       process runner (tests)
 */
function createLinuxDriver({ helperSource, engineSource, root = '', run = defaultRun, now = () => Date.now() }) {
  const installedHelper = root + INSTALLED_HELPER;
  const installedEngine = root + INSTALLED_ENGINE;
  const netDir = `${root}/sys/class/net/${TUNNEL}`;
  let engine = { at: -Infinity, ...ENGINE_UNKNOWN };

  function findBinary(name) {
    return BIN_DIRS.map((dir) => path.join(root + dir, name)).find((candidate) => fs.existsSync(candidate)) ?? null;
  }

  function readFile(file) {
    try {
      return fs.readFileSync(file);
    } catch {
      return null;
    }
  }

  function readCounter(name) {
    const text = readFile(`${netDir}/statistics/${name}`);
    return text === null ? 0 : Number.parseInt(text.toString(), 10) || 0;
  }

  /** Would polkit let this process run the installed helper without asking? */
  async function silent() {
    const result = await run('pkcheck', ['--action-id', POLKIT_ACTION, '--process', String(process.pid)], { timeoutMs: 5000 });
    return result.code === 0;
  }

  async function helper(args, { interactive, input, failure, timeoutMs = 60000 }) {
    if (!interactive && !(await silent())) throw new DriverError('permission_required');
    const result = await run('pkexec', [INSTALLED_HELPER, ...args], { input, timeoutMs });
    if (PKEXEC_DENIED.has(result.code)) throw new DriverError('permission_denied');
    if (result.code !== 0) throw new DriverError(failure, { detail: result.stderr.trim() });
    return result.stdout;
  }

  /** "<latest handshake, seconds> <bytes received> <bytes sent>" as the engine reports them. */
  async function readEngine() {
    try {
      const fields = (await helper(['stats'], { interactive: false, failure: 'tunnel_failed', timeoutMs: 5000 })).trim().split(/\s+/);
      if (fields.length !== 3 || !fields.every((field) => /^[0-9]+$/.test(field))) return ENGINE_UNKNOWN;
      const [seconds, rx, tx] = fields.map(Number);
      return { known: true, lastHandshake: seconds === 0 ? null : seconds * 1000, rx, tx };
    } catch {
      return ENGINE_UNKNOWN;
    }
  }

  return {
    /** The engine counts as installed once all of its files sit in the root-owned directory. */
    async isEngineInstalled() {
      return ENGINE_FILES.every((name) => fs.existsSync(path.join(installedEngine, name)));
    },

    /**
     * True until the installed helper and engine are byte-identical to what
     * this app version ships: an update that brings a new helper or a new
     * engine asks for the administrator once more.
     */
    async needsFirstTimeSetup() {
      const installed = readFile(installedHelper);
      if (installed === null || !installed.equals(fs.readFileSync(helperSource))) return true;
      return ENGINE_FILES.some((name) => {
        const shipped = readFile(path.join(engineSource, name));
        // A run without the built engine (development) keeps whatever is installed.
        if (shipped === null) return false;
        const current = readFile(path.join(installedEngine, name));
        return current === null || !current.equals(shipped);
      });
    },

    /** Privileged first-time setup: exactly one administrator prompt. */
    async setup(configText, { autostart }) {
      if (!fs.existsSync(`${root}/run/systemd/system`)) throw new DriverError('unsupported');
      if (findBinary('pkexec') === null) throw new DriverError('no_polkit');
      if (!ENGINE_FILES.every((name) => fs.existsSync(path.join(engineSource, name)))) {
        throw new DriverError('engine_missing', { detail: `the engine is not bundled (${engineSource})` });
      }
      // The app's files may sit on a mount that root cannot read (an AppImage
      // is a per-user FUSE mount), so the helper and the engine are handed over
      // as a private copy: <dir>/strekoza-helper and <dir>/bin/*.
      const dir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'strekoza-'));
      const copy = path.join(dir, 'strekoza-helper');
      try {
        fs.copyFileSync(helperSource, copy);
        fs.chmodSync(copy, 0o700);
        fs.mkdirSync(path.join(dir, 'bin'), { mode: 0o700 });
        for (const name of ENGINE_FILES) {
          fs.copyFileSync(path.join(engineSource, name), path.join(dir, 'bin', name));
          fs.chmodSync(path.join(dir, 'bin', name), 0o700);
        }
        // The config travels on stdin: argv is visible to every local user.
        const result = await run('pkexec', ['/bin/sh', copy, 'install', autostart ? 'on' : 'off'], {
          input: configText,
          timeoutMs: 10 * 60000,
        });
        if (result.code === 0) return;
        const detail = result.stderr.trim();
        if (PKEXEC_DENIED.has(result.code)) throw new DriverError('permission_denied');
        if (result.code === 20) throw new DriverError('tools_missing', { detail });
        if (result.code === 24) throw new DriverError('engine_missing', { detail });
        if (result.code === 21) throw new DriverError('dns_unavailable', { detail });
        if (result.code === 22) throw new DriverError('unsupported');
        if (result.code === 23) throw new DriverError('tunnel_failed', { detail });
        throw new DriverError('setup_failed', { detail });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },

    async writeConfig(configText, { interactive }) {
      await helper(['write-config'], { interactive, input: configText, failure: 'setup_failed' });
    },

    /**
     * Only ever called because the user flipped the switch, so polkit may ask
     * where it will not authorise silently: a tunnel that still starts at boot
     * after the user turned that off would be up with nothing on screen to show it.
     */
    async setAutostart(enabled) {
      // Before first-time setup there is nothing to change; setup() applies the choice.
      if (!fs.existsSync(installedHelper)) return;
      await helper(['autostart', enabled ? 'on' : 'off'], { interactive: true, failure: 'setup_failed' });
    },

    async up({ interactive }) {
      // The helper restarts the unit (it stays "active" even if its interface
      // was removed behind its back), so skip it when the tunnel is up.
      if (fs.existsSync(netDir)) return;
      engine = { at: -Infinity, ...ENGINE_UNKNOWN };
      await helper(['up'], { interactive, failure: 'tunnel_failed' });
    },

    async down({ interactive }) {
      if (!fs.existsSync(netDir)) return;
      await helper(['down'], { interactive, failure: 'tunnel_failed' });
    },

    /**
     * Byte counters come from sysfs (world-readable; the userspace engine's TUN
     * device shows up there like any interface). That device sees user traffic
     * only: handshakes and keepalives are in the engine's own counters, which
     * like the latest handshake need root ("awg show"), so they are read through
     * the helper and cached. When polkit would have to ask, handshakeKnown is
     * false, peerRx and peerTx are null, and the controller is left with the
     * device counters.
     */
    async status({ fresh }) {
      if (!fs.existsSync(netDir)) {
        return { running: false, handshakeKnown: false, lastHandshake: null, rx: 0, tx: 0, peerRx: null, peerTx: null };
      }
      if (fresh || now() - engine.at > ENGINE_TTL_MS) engine = { at: now(), ...(await readEngine()) };
      return {
        running: true,
        handshakeKnown: engine.known,
        lastHandshake: engine.lastHandshake,
        rx: readCounter('rx_bytes'),
        tx: readCounter('tx_bytes'),
        peerRx: engine.rx,
        peerTx: engine.tx,
      };
    },

    async remove() {
      await helper(['remove'], { interactive: true, failure: 'setup_failed' });
    },
  };
}

module.exports = { createLinuxDriver };
