// Persistent state: server keypair and enrolled peers in DATA_DIR/state.json.
// Writes are atomic (tmp + rename), mode 0600, and serialized through a queue.

import fs from 'node:fs/promises';
import path from 'node:path';
import { generatePrivateKey, isUsablePublicKey, isValidKey, publicKeyFromPrivate } from './keys.js';

const STATE_VERSION = 1;
const PLATFORMS = new Set(['android', 'windows', 'linux', 'macos', 'ios', 'other']);

export class StateError extends Error {}

export class Store {
  #file;
  #writing = null;
  #queued = null;

  // server: { privateKey, publicKey }; peers: Map<publicKey, peer record>.
  constructor(file, server, peers) {
    this.#file = file;
    this.server = server;
    this.peers = peers;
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
      const store = new Store(file, { privateKey, publicKey: publicKeyFromPrivate(privateKey) }, new Map());
      await store.save();
      return store;
    }

    // A damaged file is never replaced silently: that would drop every peer
    // and change the server key all clients are pinned to.
    try {
      const { server, peers } = parseState(raw);
      return new Store(file, server, peers);
    } catch (err) {
      throw new StateError(
        `Файл состояния ${file} повреждён (${err.message}). Сервер не запущен, чтобы не потерять ключ и список устройств. ` +
          'Восстановите файл из резервной копии или удалите его, если хотите начать с чистого листа.',
      );
    }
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
      { version: STATE_VERSION, server: this.server, peers: [...this.peers.values()] },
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
  if (data === null || typeof data !== 'object' || data.version !== STATE_VERSION) {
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
  return { server: { privateKey: server.privateKey, publicKey: server.publicKey }, peers };
}
