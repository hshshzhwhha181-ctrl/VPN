// Prints the network parameters derived from the configuration as KEY=VALUE
// lines for entrypoint.sh, so subnet arithmetic lives in one place only.

import { ConfigError, loadConfig } from './config.js';

try {
  const { pool, wgInterface, wgPort, mtu, wgBackend } = loadConfig();
  const values = {
    BACKEND: wgBackend,
    IFACE: wgInterface,
    PORT: wgPort,
    MTU: mtu,
    SUBNET4: pool.subnet4,
    ADDR4: pool.serverAddress4,
    SUBNET6: pool.subnet6 ?? '',
    ADDR6: pool.serverAddress6 ?? '',
  };
  for (const [key, value] of Object.entries(values)) process.stdout.write(`${key}=${value}\n`);
} catch (err) {
  process.stderr.write(`${err instanceof ConfigError ? err.message : err.stack}\n`);
  process.exit(1);
}
