// Entry point: `node src/index.js`.

import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './log.js';
import { StateError } from './store.js';

const log = createLogger();

try {
  const app = await createApp(loadConfig(), { log });
  await app.listen();

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting_down', { signal });
    app.close().then(
      () => process.exit(0),
      (err) => {
        log.error('shutdown_failed', { error: err.message });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} catch (err) {
  // Configuration and state problems are explained to the owner in Russian.
  const expected = err instanceof ConfigError || err instanceof StateError;
  log.error(expected ? 'startup_refused' : 'startup_failed', { error: err.message });
  process.exit(1);
}
