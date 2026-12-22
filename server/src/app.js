// Wires configuration, state, the tunnel backend and the HTTP server together.

import fs from 'node:fs/promises';
import { AwgProfileError, maxMtuFor, paddingsOk, validateAwgProfile } from './awg.js';
import { ConfigError } from './config.js';
import { createHttpServer } from './http/app.js';
import { PeerService } from './peers.js';
import { Store } from './store.js';
import { createBackend } from './wg/index.js';

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SHUTDOWN_GRACE_MS = 10000;

export async function createApp(config, { log, now = Date.now, backend = createBackend(config) }) {
  const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const store = await Store.open(config.dataDir);
  if (store.migratedFrom !== null) log.info('state_migrated', { from: store.migratedFrom, awg: store.awg.v });
  const awg = clientProfile(config, store);
  // A hand-edited profile may be valid and still lose packets (see awg.js).
  if (!paddingsOk(awg)) log.warn('awg_profile_weak', { hint: 'padding sizes can make data packets look like handshakes' });
  const peers = new PeerService({ config, store, backend, now });
  await peers.init();

  const server = createHttpServer({ config, store, peers, awg, log, version, now });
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
    awg,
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
        protocol: 'amneziawg',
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

// The profile handed to clients: the stored parameters plus the operator's
// optional signature packets, checked as a whole against the tunnel MTU.
function clientProfile(config, store) {
  if (config.mtu > maxMtuFor(store.awg)) {
    throw new ConfigError(
      `MTU: при параметрах AmneziaWG этого сервера (S4 = ${store.awg.s4}) допустимо не больше ${maxMtuFor(store.awg)}, ` +
        `задано ${config.mtu}. Уменьшите MTU или уберите его, чтобы взять значение по умолчанию.`,
    );
  }
  try {
    return validateAwgProfile({ ...store.awg, ...config.awgSignatures }, { mtu: config.mtu });
  } catch (err) {
    if (!(err instanceof AwgProfileError)) throw err;
    throw new ConfigError(`Параметры AmneziaWG не прошли проверку: ${err.message}.`);
  }
}
