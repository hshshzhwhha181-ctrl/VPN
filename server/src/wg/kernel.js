// Backend driving a real AmneziaWG interface (kernel module or amneziawg-go)
// through the `awg` and `ip` tools. Commands are always run with argument
// arrays, never through a shell. Secrets never appear in argv: `awg` reads
// them from a short-lived 0600 file inside the (0700) data directory, next to
// the state file that holds the same keys anyway.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { awgInterfaceLines, validateAwgProfile } from '../awg.js';
import { isValidKey } from '../keys.js';

const SECRET_DIR_PREFIX = 'wg-secret-';

const COMMAND_TIMEOUT_MS = 10000;
const ALLOWED_IP_RE = /^(\d{1,3}(\.\d{1,3}){3}\/32|[0-9a-f:]{2,39}\/128)$/;

export class WgError extends Error {}

export class KernelBackend {
  #iface;
  #secretsDir;
  #awg;
  #ip;

  constructor({ iface, secretsDir, awgBin = 'awg', ipBin = 'ip' }) {
    this.#iface = iface;
    this.#secretsDir = secretsDir;
    this.#awg = awgBin;
    this.#ip = ipBin;
  }

  // Makes the interface match the given key, port, obfuscation profile and
  // peer list exactly: missing peers are added, unknown ones removed, changed
  // ones updated. Signature packets (I1..I5) are a client-side setting and
  // are not applied to the server interface.
  async sync({ privateKey, listenPort, awg, peers }) {
    try {
      await run(this.#ip, ['-o', 'link', 'show', 'dev', this.#iface]);
    } catch (err) {
      throw new WgError(`AmneziaWG interface ${this.#iface} is not available: ${err.message}`);
    }
    assertKey(privateKey);
    const lines = [
      '[Interface]',
      `PrivateKey = ${privateKey}`,
      `ListenPort = ${Number(listenPort)}`,
      ...awgInterfaceLines(assertProfile(awg)),
    ];
    for (const peer of peers) {
      assertPeer(peer);
      lines.push('', '[Peer]', `PublicKey = ${peer.publicKey}`);
      if (peer.presharedKey) lines.push(`PresharedKey = ${peer.presharedKey}`);
      lines.push(`AllowedIPs = ${peer.allowedIps.join(', ')}`);
    }
    await this.#removeStaleSecrets();
    await this.#withSecretFile(`${lines.join('\n')}\n`, (file) => run(this.#awg, ['syncconf', this.#iface, file]));
  }

  async addPeer(peer) {
    assertPeer(peer);
    const allowedIps = ['allowed-ips', peer.allowedIps.join(',')];
    const base = ['set', this.#iface, 'peer', peer.publicKey];
    if (!peer.presharedKey) {
      await run(this.#awg, [...base, ...allowedIps]);
      return;
    }
    await this.#withSecretFile(`${peer.presharedKey}\n`, (file) =>
      run(this.#awg, [...base, 'preshared-key', file, ...allowedIps]),
    );
  }

  async removePeer(publicKey) {
    assertKey(publicKey);
    await run(this.#awg, ['set', this.#iface, 'peer', publicKey, 'remove']);
  }

  // Map<publicKey, { latestHandshake: epoch ms | null, rxBytes, txBytes, endpoint }>
  async stats() {
    const dump = await run(this.#awg, ['show', this.#iface, 'dump']);
    const stats = new Map();
    // The first line describes the interface itself (and holds its private key).
    for (const line of dump.split('\n').slice(1)) {
      const [publicKey, , endpoint, , handshake, rx, tx] = line.split('\t');
      if (!isValidKey(publicKey)) continue;
      stats.set(publicKey, {
        latestHandshake: Number(handshake) > 0 ? Number(handshake) * 1000 : null,
        rxBytes: Number(rx) || 0,
        txBytes: Number(tx) || 0,
        endpoint: endpoint && endpoint !== '(none)' ? endpoint : null,
      });
    }
    return stats;
  }

  async #withSecretFile(content, use) {
    const dir = await fs.mkdtemp(path.join(this.#secretsDir, SECRET_DIR_PREFIX));
    try {
      const file = path.join(dir, 'conf');
      await fs.writeFile(file, content, { mode: 0o600, flag: 'wx' });
      return await use(file);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  // Left behind only if the process was killed in the middle of a command.
  async #removeStaleSecrets() {
    for (const name of await fs.readdir(this.#secretsDir)) {
      if (name.startsWith(SECRET_DIR_PREFIX)) {
        await fs.rm(path.join(this.#secretsDir, name), { recursive: true, force: true });
      }
    }
  }
}

function assertKey(key) {
  if (!isValidKey(key)) throw new WgError('refusing to pass an invalid key to awg');
}

// Nothing that is not a validated profile may reach the config file: its
// string values are written there verbatim.
function assertProfile(awg) {
  try {
    return validateAwgProfile(awg);
  } catch {
    throw new WgError('refusing to pass an invalid AmneziaWG profile to awg');
  }
}

function assertPeer(peer) {
  assertKey(peer.publicKey);
  if (peer.presharedKey !== null) assertKey(peer.presharedKey);
  if (peer.allowedIps.length === 0 || !peer.allowedIps.every((ip) => ALLOWED_IP_RE.test(ip))) {
    throw new WgError('refusing to pass an invalid address to awg');
  }
}

// stdout may hold keys (`awg show dump`), so errors carry stderr only, and
// anything key-shaped in it (awg quotes offending config lines) is masked.
function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve(stdout);
        return;
      }
      const reason = (stderr.trim() || String(err.code)).replace(/[A-Za-z0-9+/]{43}=/g, '<key>');
      reject(new WgError(`${path.basename(file)} failed: ${reason}`));
    });
  });
}
