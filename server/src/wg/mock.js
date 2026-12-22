// In-memory WireGuard backend for tests and demos: same interface as the
// kernel backend, no system calls.

export class MockBackend {
  peers = new Map();
  privateKey = null;
  listenPort = null;
  #stats = new Map();

  async sync({ privateKey, listenPort, peers }) {
    this.privateKey = privateKey;
    this.listenPort = listenPort;
    this.peers = new Map(peers.map((peer) => [peer.publicKey, peer]));
  }

  async addPeer(peer) {
    this.peers.set(peer.publicKey, peer);
  }

  async removePeer(publicKey) {
    this.peers.delete(publicKey);
    this.#stats.delete(publicKey);
  }

  async stats() {
    return new Map(this.#stats);
  }

  // Test hook: pretend the peer has traffic counters and a handshake.
  setStats(publicKey, stats) {
    this.#stats.set(publicKey, { latestHandshake: null, rxBytes: 0, txBytes: 0, endpoint: null, ...stats });
  }
}
