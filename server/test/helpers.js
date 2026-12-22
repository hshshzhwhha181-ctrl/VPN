// Shared test fixtures: temp directories, app instances on ephemeral ports,
// and a raw HTTP client that sends paths exactly as written.

import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { generatePrivateKey, publicKeyFromPrivate } from '../src/keys.js';
import { silentLogger } from '../src/log.js';

// Cleanup callbacks run in reverse order of registration (servers are closed
// before their data directories are removed).
const cleanups = new WeakMap();

function defer(t, callback) {
  if (!cleanups.has(t)) {
    const stack = [];
    cleanups.set(t, stack);
    t.after(async () => {
      while (stack.length > 0) await stack.pop()();
    });
  }
  cleanups.get(t).push(callback);
}

export async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strekoza-test-'));
  defer(t, () => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

export function newPublicKey() {
  return publicKeyFromPrivate(generatePrivateKey());
}

// Starts a server with the mock backend. `env` overrides configuration,
// `clock.now` can be reassigned to move time.
export async function startApp(t, env = {}, options = {}) {
  const dataDir = env.DATA_DIR ?? (await tempDir(t));
  const clock = { now: Date.now() };
  const config = loadConfig({
    WG_BACKEND: 'mock',
    HOST: '127.0.0.1',
    PORT: '0',
    DATA_DIR: dataDir,
    WEB_DIR: path.join(dataDir, 'no-web'),
    DOWNLOADS_DIR: path.join(dataDir, 'no-downloads'),
    RATE_LIMIT_PER_MIN: '1000',
    ...env,
  });
  const app = await createApp(config, { log: silentLogger, now: () => clock.now, ...options });
  await app.listen();
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await app.close();
    }
  };
  defer(t, close);
  const { port } = app.server.address();

  const request = (method, urlPath, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Not a JSON response.
          }
          resolve({ status: res.statusCode, headers: res.headers, buffer, text, json });
        });
      });
      req.on('error', reject);
      req.end(body);
    });

  const enroll = (publicKey, extra = {}, headers = {}) =>
    request('POST', '/api/v1/enroll', {
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ publicKey, ...extra }),
    });

  return { app, config, clock, port, request, enroll, close, dataDir };
}
