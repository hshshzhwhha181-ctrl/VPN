'use strict';

// Round trips and the question to the sites, with real sockets on the loopback interface.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { pingServer, pingTunnel, SAMPLES } = require('../src/core/ping');
const { checkSites, RUSSIAN_SITES, FOREIGN_SITE, SITE_TIMEOUT_MS } = require('../src/core/diagnose');
const { tempDir } = require('./helpers/fixtures');

/** A TCP listener that counts the connections and whatever is sent over them. */
async function listener(t) {
  const seen = { connections: 0, bytes: 0 };
  const server = net.createServer((socket) => {
    seen.connections += 1;
    socket.on('data', (chunk) => { seen.bytes += chunk.length; });
    socket.on('error', () => {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  return { seen, server, port: server.address().port };
}

/** A port on which nobody listens. */
async function closedPort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 50); });

test('server ping: the best of three connections, over which nothing is sent', async (t) => {
  const { port, seen } = await listener(t);
  const samples = [];
  const ms = await pingServer({ url: `http://127.0.0.1:${port}`, onSample: (best) => samples.push(best) });
  assert.equal(SAMPLES, 3);
  assert.ok(Number.isInteger(ms) && ms >= 1 && ms < 1000, String(ms));
  assert.equal(samples.length, 3);
  assert.ok(samples.every((best, i) => i === 0 || best <= samples[i - 1]), 'each report is the best so far');
  assert.equal(samples.at(-1), ms);
  await settle();
  assert.deepEqual(seen, { connections: 3, bytes: 0 });
});

test('server ping: the time of the name lookup is not counted; the address that works is used', async (t) => {
  const { port, seen } = await listener(t);
  const lookups = [];
  const lookup = async (host, options) => {
    lookups.push([host, options]);
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    // The first address refuses the connection.
    return [{ address: '127.0.0.2', family: 4 }, { address: '127.0.0.1', family: 4 }];
  };
  const ms = await pingServer({ url: `http://vpn.example.com:${port}`, lookup });
  assert.ok(ms !== null && ms < 200, String(ms));
  assert.deepEqual(lookups, [['vpn.example.com', { all: true }]]);
  await settle();
  assert.equal(seen.connections, 3);
});

test('server ping: a connection that went through the tunnel does not count', async (t) => {
  const { port, seen } = await listener(t);
  const samples = [];
  const url = `http://127.0.0.1:${port}`;
  // Loopback plays the tunnel.
  assert.equal(await pingServer({ url, avoid: ['10.66.0.7', '127.0.0.1'], onSample: (best) => samples.push(best) }), null);
  assert.deepEqual(samples, []);
  await settle();
  assert.equal(seen.connections, 1, 'one is enough to know');
  assert.ok(await pingServer({ url, avoid: ['10.66.0.7', 'fd66::7'] }) >= 1);
});

test('server ping: nothing to report about a server that cannot be reached', async (t) => {
  assert.equal(await pingServer({ url: `http://127.0.0.1:${await closedPort()}` }), null);
  const nowhere = async () => { throw Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }); };
  assert.equal(await pingServer({ url: 'https://gone.example.com', lookup: nowhere }), null);
  assert.equal(await pingServer({ url: 'https://gone.example.com', lookup: async () => [] }), null);

  // Silence is waited for only so long, for all samples together.
  const connect = t.mock.method(net, 'connect', () => new net.Socket());
  const startedAt = Date.now();
  assert.equal(await pingServer({ url: 'https://[2001:db8::1]:8443', timeoutMs: 120, lookup: async () => [{ address: '2001:db8::1', family: 6 }] }), null);
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual([connect.mock.calls[0].arguments[0].host, connect.mock.calls[0].arguments[0].port], ['2001:db8::1', 8443]);
});

test('live ping: one connection to the resolver, and only through the tunnel', async (t) => {
  const { port, seen } = await listener(t);
  const ms = await pingTunnel({ target: '127.0.0.1', tunnelAddresses: ['127.0.0.1'], port });
  assert.ok(Number.isInteger(ms) && ms >= 1, String(ms));
  await settle();
  assert.deepEqual(seen, { connections: 1, bytes: 0 });
  assert.equal(await pingTunnel({ target: '127.0.0.1', tunnelAddresses: ['10.66.0.7', 'fd66::7'], port }), null, 'that was some other way');
  assert.equal(await pingTunnel({ target: '127.0.0.1', tunnelAddresses: ['127.0.0.1'], port: await closedPort() }), null);
});

/** An HTTP server standing in for one of the big sites. */
async function site(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { requests, url: `http://127.0.0.1:${server.address().port}/` };
}

test('sites: two big Russian ones and a foreign one, asked over HTTPS', () => {
  assert.deepEqual([...RUSSIAN_SITES, FOREIGN_SITE], ['https://ya.ru/', 'https://vk.com/', 'https://www.cloudflare.com/']);
  assert.equal(SITE_TIMEOUT_MS, 4000);
});

test('sites: which of them answer tells what is wrong; any HTTP answer will do', async (t) => {
  const teapot = await site(t, (_req, res) => { res.writeHead(418).end(); });
  const moved = await site(t, (_req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end(); });
  const silent = await site(t, () => {});
  const refused = `http://127.0.0.1:${await closedPort()}/`;
  const check = (russian, foreign) => checkSites({ russian, foreign, timeoutMs: 150 });
  assert.equal(await check([silent.url, teapot.url], silent.url), 'whitelist', 'one Russian site is enough');
  assert.deepEqual([teapot.requests, silent.requests], [['HEAD /'], ['HEAD /', 'HEAD /']], 'one request each');
  assert.equal(await check([moved.url, refused], refused), 'whitelist');
  assert.equal(moved.requests.length, 1, 'redirects are not followed');
  assert.equal(await check([moved.url, teapot.url], teapot.url), 'internet');
  assert.equal(await check([silent.url, refused], teapot.url), 'internet');
  assert.equal(await check([silent.url, refused], silent.url), 'offline');
});

test('sites: garbage and a stranger\'s certificate are no answer', async (t) => {
  const garbage = await listener(t);
  garbage.server.on('connection', (socket) => socket.end('this is not HTTP\r\n\r\n'));
  const refused = `http://127.0.0.1:${await closedPort()}/`;
  assert.equal(await checkSites({ russian: [`http://127.0.0.1:${garbage.port}/`], foreign: `https://127.0.0.1:${garbage.port}/` }), 'offline');

  // A login page: it answers on HTTPS, but cannot show the site's certificate.
  const dir = tempDir(t);
  const [key, cert] = ['key.pem', 'cert.pem'].map((name) => path.join(dir, name));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=login', '-keyout', key, '-out', cert]);
  if (made.status !== 0) {
    t.diagnostic('openssl is not available, the certificate case was left out');
    return;
  }
  const login = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => res.end());
  login.listen(0, '127.0.0.1');
  await once(login, 'listening');
  t.after(() => new Promise((resolve) => { login.close(resolve); }));
  assert.equal(await checkSites({ russian: [`https://127.0.0.1:${login.address().port}/`], foreign: refused }), 'offline');
});
