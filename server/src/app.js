// Wires configuration, state, the WireGuard backend and the HTTP server together.

import fs from 'node:fs/promises';
import { createHttpServer } from './http/app.js';
import { PeerService } from './peers.js';
import { Store } from './store.js';
import { createBackend } from './wg/index.js';

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SHUTDOWN_GRACE_MS = 10000;

export async function createApp(config, { log, now = Date.now, backend = createBackend(config) }) {
  const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const store = await Store.open(config.dataDir);
  const peers = new PeerService({ config, store, backend, now });
  await peers.init();

  const server = createHttpServer({ config, store, peers, log, version, now });
  let sweepTimer = null;

  async function sweep() {
    try {
      const removed = await peers.sweep();
      if (removed > 0) log.info('peers_expired', { removed });
    } catch (err) {
      log.error('sweep_failed', { error: err.message });
    }
  }

  return {
    server,
    peers,
    store,
    backend,
    sweep,

    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, resolve);
      });
      sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
      sweepTimer.unref();
      if (config.publicEndpoint === null) log.warn('public_endpoint_missing', { hint: 'set PUBLIC_ENDPOINT=host:port' });
      if (config.adminToken !== null && config.adminToken.length < 16) log.warn('admin_token_too_short');
      log.info('listening', {
        host: config.host,
        port: server.address().port,
        backend: config.wgBackend,
        interface: config.wgInterface,
        peers: peers.count,
        ipv6: config.pool.subnet6 !== null,
      });
    },

    // Stops accepting connections, lets in-flight requests finish, flushes state.
    async close() {
      clearInterval(sweepTimer);
      const force = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections();
      });
      clearTimeout(force);
      await store.save();
    },
  };
}
