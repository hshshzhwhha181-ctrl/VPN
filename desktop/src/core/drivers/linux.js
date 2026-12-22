'use strict';

// Linux tunnel driver: the official WireGuard tools, run as wg-quick@strekoza
// under systemd. Everything privileged goes through the root helper script
// (resources/linux/strekoza-helper):
//
//   first-time setup   pkexec /bin/sh <private copy of the helper> install
//                      -> one administrator prompt; installs the helper to a
//                      root-owned path plus a polkit action for it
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
const BIN_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
// pkexec: 126 = the user dismissed the prompt, 127 = authorisation could not be obtained.
const PKEXEC_DENIED = new Set([126, 127]);
// How long a handshake reading is reused. Each reading costs a pkexec round
// trip (and a line in the system auth log), while liveness only needs a
// resolution well below the three-minute staleness threshold.
const HANDSHAKE_TTL_MS = 30000;

/**
 * @param {object} options
 * @param {string} options.helperSource  path of the helper shipped with the app
 * @param {string} [options.root]        filesystem prefix (tests)
 * @param {Function} [options.run]       process runner (tests)
 */
function createLinuxDriver({ helperSource, root = '', run = defaultRun, now = () => Date.now() }) {
  const installedHelper = root + INSTALLED_HELPER;
  const netDir = `${root}/sys/class/net/${TUNNEL}`;
  let handshake = { at: -Infinity, known: false, value: null };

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

  async function readHandshake() {
    try {
      const [seconds] = (await helper(['stats'], { interactive: false, failure: 'tunnel_failed', timeoutMs: 5000 })).trim().split(/\s+/);
      if (!/^[0-9]+$/.test(seconds)) return { known: false, value: null };
      return { known: true, value: seconds === '0' ? null : Number(seconds) * 1000 };
    } catch {
      return { known: false, value: null };
    }
  }

  return {
    async isEngineInstalled() {
      return findBinary('wg-quick') !== null;
    },

    /** True until the installed helper is byte-identical to the one this app version ships. */
    async needsFirstTimeSetup() {
      const installed = readFile(installedHelper);
      return installed === null || !installed.equals(fs.readFileSync(helperSource));
    },

    /** Privileged first-time setup: exactly one administrator prompt. */
    async setup(configText, { autostart }) {
      if (!fs.existsSync(`${root}/run/systemd/system`)) throw new DriverError('unsupported');
      if (findBinary('pkexec') === null) throw new DriverError('no_polkit');
      // The app's files may sit on a mount that root cannot read (an AppImage
      // is a per-user FUSE mount), so the helper is handed over as a private copy.
      const dir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'strekoza-'));
      const copy = path.join(dir, 'strekoza-helper');
      try {
        fs.copyFileSync(helperSource, copy);
        fs.chmodSync(copy, 0o700);
        // The config travels on stdin: argv is visible to every local user.
        const result = await run('pkexec', ['/bin/sh', copy, 'install', autostart ? 'on' : 'off'], {
          input: configText,
          timeoutMs: 10 * 60000,
        });
        if (result.code === 0) return;
        const detail = result.stderr.trim();
        if (PKEXEC_DENIED.has(result.code)) throw new DriverError('permission_denied');
        if (result.code === 20) throw new DriverError('engine_missing', { detail });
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
      // The helper restarts the unit (a wg-quick unit stays "active" even if its
      // interface was removed behind its back), so skip it when the tunnel is up.
      if (fs.existsSync(netDir)) return;
      handshake = { at: -Infinity, known: false, value: null };
      await helper(['up'], { interactive, failure: 'tunnel_failed' });
    },

    async down({ interactive }) {
      if (!fs.existsSync(netDir)) return;
      await helper(['down'], { interactive, failure: 'tunnel_failed' });
    },

    /**
     * Byte counters come from sysfs (world-readable). The latest handshake needs
     * root ("wg show"), so it is read through the helper and cached; when polkit
     * would have to ask, handshakeKnown is false and the controller falls back
     * to judging liveness by received bytes.
     */
    async status({ fresh }) {
      if (!fs.existsSync(netDir)) return { running: false, handshakeKnown: false, lastHandshake: null, rx: 0, tx: 0 };
      if (fresh || now() - handshake.at > HANDSHAKE_TTL_MS) {
        handshake = { at: now(), ...(await readHandshake()) };
      }
      return {
        running: true,
        handshakeKnown: handshake.known,
        lastHandshake: handshake.value,
        rx: readCounter('rx_bytes'),
        tx: readCounter('tx_bytes'),
      };
    },

    async remove() {
      await helper(['remove'], { interactive: true, failure: 'setup_failed' });
    },
  };
}

module.exports = { createLinuxDriver };
