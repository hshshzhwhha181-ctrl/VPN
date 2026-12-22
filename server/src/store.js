// Persistent state: server keypair, AmneziaWG profile and enrolled peers in
// DATA_DIR/state.json. Writes are atomic (tmp + rename), mode 0600, and
// serialized through a queue.

import fs from 'node:fs/promises';
import path from 'node:path';
import { generateAwgProfile, SIGNATURE_KEYS, validateAwgProfile } from './awg.js';
import { generatePrivateKey, isUsablePublicKey, isValidKey, publicKeyFromPrivate } from './keys.js';

// Version 1 (plain WireGuard) had no `awg` profile; it is migrated on open.
const STATE_VERSION = 2;
const V1_BACKUP = 'state.v1.json';
const PLATFORMS = new Set(['android', 'windows', 'linux', 'macos', 'ios', 'other']);

export class StateError extends Error {}

export class Store {
  #file;
  #writing = null;
  #queued = null;

  // server: { privateKey, publicKey }; awg: obfuscation profile (see awg.js);
  // peers: Map<publicKey, peer record>.
  constructor(file, server, awg, peers) {
    this.#file = file;
    this.server = server;
    this.awg = awg;
    this.peers = peers;
    // Set when the file was upgraded from an older format during open().
    this.migratedFrom = null;
  }

  static async open(dataDir) {
    const file = path.join(dataDir, 'state.json');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });

    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const privateKey = generatePrivateKey();
      const server = { privateKey, publicKey: publicKeyFromPrivate(privateKey) };
      const store = new Store(file, server, validateAwgProfile(generateAwgProfile()), new Map());
      await store.save();
      return store;
    }

    // A damaged file is never replaced silently: that would drop every peer
    // and change the server key and the obfuscation profile all clients hold.
    let state;
    try {
      state = parseState(raw);
    } catch (err) {
      throw new StateError(
        `Файл состояния ${file} повреждён (${err.message}). Сервер не запущен, чтобы не потерять ключ и список устройств. ` +
          'Восстановите файл из резервной копии или удалите его, если хотите начать с чистого листа.',
      );
    }
    if (state.version === STATE_VERSION) return new Store(file, state.server, state.awg, state.peers);

    // Upgrade from the WireGuard-only format: the profile is generated here,
    // exactly once, and the old file is kept next to the new one so that a
    // rollback to the previous server version stays possible.
    const store = new Store(file, state.server, validateAwgProfile(generateAwgProfile()), state.peers);
    store.migratedFrom = state.version;
    await fs.writeFile(path.join(dataDir, V1_BACKUP), raw, { mode: 0o600, flag: 'wx' }).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
    });
    await store.save();
    return store;
  }

  // Resolves once a write that includes the current in-memory state has landed.
  save() {
    if (!this.#writing) {
      this.#writing = this.#write().finally(() => {
        this.#writing = null;
      });
      return this.#writing;
    }
    // A write is in flight: coalesce all waiters into a single follow-up write.
    this.#queued ??= this.#writing
      .catch(() => {})
      .then(() => {
        this.#queued = null;
        return this.save();
      });
    return this.#queued;
  }

  async #write() {
    const payload = JSON.stringify(
      { version: STATE_VERSION, server: this.server, awg: this.awg, peers: [...this.peers.values()] },
      null,
      1,
    );
    const tmp = `${this.#file}.tmp`;
    const handle = await fs.open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(payload);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, this.#file);
  }
}

function parseState(raw) {
  const data = JSON.parse(raw);
  if (data === null || typeof data !== 'object' || (data.version !== STATE_VERSION && data.version !== 1)) {
    throw new Error('неизвестный формат');
  }
  const { server } = data;
  if (!server || !isValidKey(server.privateKey) || publicKeyFromPrivate(server.privateKey) !== server.publicKey) {
    throw new Error('некорректный ключ сервера');
  }
  if (!Array.isArray(data.peers)) throw new Error('нет списка устройств');

  const peers = new Map();
  for (const peer of data.peers) {
    const valid =
      peer !== null &&
      typeof peer === 'object' &&
      isUsablePublicKey(peer.publicKey) &&
      !peers.has(peer.publicKey) &&
      typeof peer.address === 'string' &&
      (peer.presharedKey === null || isValidKey(peer.presharedKey)) &&
      (peer.deviceName === null || typeof peer.deviceName === 'string') &&
      PLATFORMS.has(peer.platform) &&
      Number.isFinite(peer.createdAt) &&
      Number.isFinite(peer.lastSeenAt);
    if (!valid) throw new Error('некорректная запись устройства');
    peers.set(peer.publicKey, {
      publicKey: peer.publicKey,
      address: peer.address,
      presharedKey: peer.presharedKey,
      deviceName: peer.deviceName,
      platform: peer.platform,
      createdAt: peer.createdAt,
      lastSeenAt: peer.lastSeenAt,
    });
  }
  return {
    version: data.version,
    server: { privateKey: server.privateKey, publicKey: server.publicKey },
    awg: data.version === 1 ? null : parseProfile(data.awg),
    peers,
  };
}

// The stored profile holds the parameters both ends must agree on; signature
// packets (I1..I5) are an operator setting and live in the environment.
function parseProfile(awg) {
  try {
    const profile = validateAwgProfile(awg);
    const extra = SIGNATURE_KEYS.find((key) => Object.hasOwn(profile, key));
    if (extra) throw new Error(`${extra} задаётся переменной окружения AWG_${extra.toUpperCase()}, а не в файле состояния`);
    return profile;
  } catch (err) {
    throw new Error(`параметры AmneziaWG: ${err.message}`);
  }
}
