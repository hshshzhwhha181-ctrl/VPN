// Peer registry: enroll, revoke, expiry. Every mutation runs under one mutex,
// so address allocation, the tunnel interface and the state file never
// disagree and two concurrent enrolls can never receive the same address.

import { generatePresharedKey } from './keys.js';
import { StateError } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export class PoolExhaustedError extends Error {}

export class PeerService {
  #config;
  #store;
  #backend;
  #now;
  #offsets = new Map();
  #used = new Set();
  #tail = Promise.resolve();

  constructor({ config, store, backend, now = Date.now }) {
    this.#config = config;
    this.#store = store;
    this.#backend = backend;
    this.#now = now;
  }

  get count() {
    return this.#store.peers.size;
  }

  // Validates stored addresses against the configured pool and makes the
  // tunnel interface match the state file.
  async init() {
    for (const peer of this.#store.peers.values()) {
      const offset = this.#config.pool.offsetOf(peer.address);
      if (offset === null || this.#used.has(offset)) {
        throw new StateError(
          `Адрес ${peer.address} из файла состояния не подходит к подсети ${this.#config.pool.subnet4}. ` +
            'Верните прежнее значение WG_SUBNET4 или удалите файл состояния, чтобы устройства зарегистрировались заново.',
        );
      }
      this.#offsets.set(peer.publicKey, offset);
      this.#used.add(offset);
    }
    await this.#backend.sync({
      privateKey: this.#store.server.privateKey,
      listenPort: this.#config.wgPort,
      awg: this.#store.awg,
      peers: [...this.#store.peers.values()].map((peer) => this.#wgPeer(peer)),
    });
  }

  // Idempotent: a known public key gets its existing address and preshared key.
  enroll({ publicKey, deviceName, platform }) {
    return this.#exclusive(async () => {
      const now = this.#now();
      const existing = this.#store.peers.get(publicKey);
      if (existing) {
        Object.assign(existing, { deviceName, platform, lastSeenAt: now });
        await this.#store.save();
        return this.#view(existing);
      }

      if (this.#store.peers.size >= this.#config.maxPeers) throw new PoolExhaustedError();
      const offset = this.#config.pool.allocate(this.#used);
      if (offset === null) throw new PoolExhaustedError();

      const peer = {
        publicKey,
        address: this.#config.pool.peerAddress4(offset),
        presharedKey: this.#config.usePsk ? generatePresharedKey() : null,
        deviceName,
        platform,
        createdAt: now,
        lastSeenAt: now,
      };
      this.#store.peers.set(publicKey, peer);
      this.#offsets.set(publicKey, offset);
      this.#used.add(offset);
      try {
        await this.#backend.addPeer(this.#wgPeer(peer));
        await this.#store.save();
      } catch (err) {
        this.#forget(publicKey);
        await this.#backend.removePeer(publicKey).catch(() => {});
        throw err;
      }
      return this.#view(peer);
    });
  }

  // Returns false when the peer is unknown.
  revoke(publicKey) {
    return this.#exclusive(async () => {
      if (!this.#store.peers.has(publicKey)) return false;
      await this.#remove([publicKey]);
      return true;
    });
  }

  async list() {
    const stats = await this.#backend.stats();
    return [...this.#store.peers.values()].map((peer) => ({
      publicKey: peer.publicKey,
      address: peer.address,
      address6: this.#address6(peer),
      deviceName: peer.deviceName,
      platform: peer.platform,
      createdAt: peer.createdAt,
      lastSeenAt: peer.lastSeenAt,
      latestHandshake: null,
      rxBytes: 0,
      txBytes: 0,
      endpoint: null,
      ...stats.get(peer.publicKey),
    }));
  }

  // Removes peers with neither a handshake nor an enroll refresh within the
  // TTL. Returns the number of removed peers.
  sweep() {
    return this.#exclusive(async () => {
      if (this.#config.peerTtlDays === 0) return 0;
      const deadline = this.#now() - this.#config.peerTtlDays * DAY_MS;
      const stats = await this.#backend.stats();
      // The engine forgets handshake times when the interface is recreated, so
      // they are folded into lastSeenAt: a restart must not make devices that
      // were in use look silent.
      let refreshed = false;
      const expired = [];
      for (const peer of this.#store.peers.values()) {
        const handshake = stats.get(peer.publicKey)?.latestHandshake ?? 0;
        if (handshake > peer.lastSeenAt) {
          peer.lastSeenAt = handshake;
          refreshed = true;
        }
        if (peer.lastSeenAt < deadline) expired.push(peer.publicKey);
      }
      if (expired.length > 0) await this.#remove(expired);
      else if (refreshed) await this.#store.save();
      return expired.length;
    });
  }

  async #remove(publicKeys) {
    for (const publicKey of publicKeys) {
      await this.#backend.removePeer(publicKey);
      this.#forget(publicKey);
    }
    await this.#store.save();
  }

  #forget(publicKey) {
    this.#store.peers.delete(publicKey);
    this.#used.delete(this.#offsets.get(publicKey));
    this.#offsets.delete(publicKey);
  }

  #address6(peer) {
    return this.#config.pool.peerAddress6(this.#offsets.get(peer.publicKey));
  }

  #wgPeer(peer) {
    const address6 = this.#address6(peer);
    return {
      publicKey: peer.publicKey,
      presharedKey: peer.presharedKey,
      allowedIps: address6 ? [peer.address, address6] : [peer.address],
    };
  }

  #view(peer) {
    return { address: peer.address, address6: this.#address6(peer), presharedKey: peer.presharedKey };
  }

  #exclusive(task) {
    const run = this.#tail.then(task);
    this.#tail = run.catch(() => {});
    return run;
  }
}
