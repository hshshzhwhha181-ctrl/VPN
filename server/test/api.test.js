import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { paddingsOk, validateAwgProfile } from '../src/awg.js';
import { MockBackend } from '../src/wg/mock.js';
import { newPublicKey, startApp, tempDir } from './helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const ADMIN = { Authorization: 'Bearer correct-horse-battery-staple' };
const ADMIN_ENV = { ADMIN_TOKEN: 'correct-horse-battery-staple' };

test('healthz and info', async (t) => {
  const { request, app } = await startApp(t, {
    PUBLIC_ENDPOINT: 'vpn.example.com:51820',
    SERVER_LOCATION: 'Амстердам',
    RELEASES_URL: 'https://example.com/releases',
  });
  const health = await request('GET', '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.equal(health.headers['referrer-policy'], 'no-referrer');
  assert.equal(health.headers['x-frame-options'], 'DENY');
  assert.equal(health.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");

  const info = await request('GET', '/api/v1/info');
  assert.equal(info.status, 200);
  assert.deepEqual(info.json, {
    name: 'Стрекоза',
    location: 'Амстердам',
    version: '1.0.0',
    enrollKeyRequired: false,
    endpoint: 'vpn.example.com:51820',
    publicKey: app.store.server.publicKey,
    releasesUrl: 'https://example.com/releases',
    protocol: 'amneziawg',
    awg: 1,
    servers: [],
  });
  // The profile itself is handed out only to enrolled devices.
  assert.doesNotMatch(info.text, /"h1"|"s1"|"jc"/);

  const wrongMethod = await request('POST', '/api/v1/info');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json.error.code, 'method_not_allowed');
  const unknown = await request('GET', '/api/v1/nope');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, 'not_found');
});

test('info lists the servers of the fleet from SERVER_LIST', async (t) => {
  const { request } = await startApp(t, {
    SERVER_LIST: 'https://vpn1.example.com, https://vpn2.example.com/,https://vpn1.example.com,http://203.0.113.10',
  });
  const info = await request('GET', '/api/v1/info');
  assert.equal(info.status, 200);
  assert.deepEqual(info.json.servers, ['https://vpn1.example.com', 'https://vpn2.example.com', 'http://203.0.113.10']);
  assert.equal(info.json.protocol, 'amneziawg');
  assert.equal(info.json.awg, 1);
  const head = await request('HEAD', '/api/v1/info');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('endpoint falls back to the Host header when PUBLIC_ENDPOINT is missing', async (t) => {
  const { request, enroll } = await startApp(t, { WG_PORT: '51999' });
  const info = await request('GET', '/api/v1/info', { headers: { Host: 'vpn.example.org:8443' } });
  assert.equal(info.json.endpoint, 'vpn.example.org:51999');
  assert.equal(info.json.releasesUrl, null);
  const enrolled = await enroll(newPublicKey(), {}, { Host: '198.51.100.7' });
  assert.equal(enrolled.json.server.endpoint, '198.51.100.7:51999');
  const bogus = await request('GET', '/api/v1/info', { headers: { Host: 'bad host"<x>' } });
  assert.equal(bogus.status, 400);
});

test('enroll: happy path, contract shape and idempotency', async (t) => {
  const { enroll, app, clock } = await startApp(t, { PUBLIC_ENDPOINT: '203.0.113.10:51820', SERVER_LOCATION: 'Хельсинки' });
  const publicKey = newPublicKey();

  const first = await enroll(publicKey, { deviceName: 'Pixel 8', platform: 'android' });
  assert.equal(first.status, 200);
  assert.match(first.headers['content-type'], /^application\/json/);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.deepEqual(first.json, {
    peer: { address: '10.66.0.2/32', address6: 'fd66:6666:6666::2/128', dns: ['1.1.1.1', '1.0.0.1'], mtu: 1280 },
    server: {
      publicKey: app.store.server.publicKey,
      endpoint: '203.0.113.10:51820',
      allowedIPs: ['0.0.0.0/0', '::/0'],
      persistentKeepalive: 25,
      name: 'Стрекоза',
      location: 'Хельсинки',
    },
    presharedKey: first.json.presharedKey,
    awg: first.json.awg,
  });
  assert.equal(Buffer.from(first.json.presharedKey, 'base64').length, 32);

  // The `awg` object: exactly the twelve documented keys, integers as JSON
  // numbers and headers as JSON strings, valid under the shared rules for
  // this peer's MTU, equal to the server's stored profile.
  const { awg } = first.json;
  assert.deepEqual(Object.keys(awg), ['v', 'jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4', 'h1', 'h2', 'h3', 'h4']);
  assert.equal(awg.v, 1);
  for (const key of ['jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4']) assert.ok(Number.isInteger(awg[key]), key);
  for (const key of ['h1', 'h2', 'h3', 'h4']) assert.equal(typeof awg[key], 'string', key);
  assert.match(first.text, /"awg":\{"v":1,"jc":\d+,"jmin":\d+,"jmax":\d+,"s1":\d+,"s2":\d+,"s3":\d+,"s4":\d+,"h1":"\d+-\d+","h2":"\d+-\d+","h3":"\d+-\d+","h4":"\d+-\d+"\}/);
  assert.deepEqual({ ...validateAwgProfile(awg, { mtu: first.json.peer.mtu }) }, awg);
  assert.ok(paddingsOk(awg));
  assert.deepEqual(awg, { ...app.store.awg });
  // The (mock) backend was configured with the same profile.
  assert.deepEqual({ ...app.backend.awg }, awg);
  assert.deepEqual(app.backend.peers.get(publicKey), {
    publicKey,
    presharedKey: first.json.presharedKey,
    allowedIps: ['10.66.0.2/32', 'fd66:6666:6666::2/128'],
  });

  const createdAt = app.store.peers.get(publicKey).lastSeenAt;
  clock.now += 5000;
  const second = await enroll(publicKey, { deviceName: 'Pixel 8 Pro', platform: 'android' });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, first.json);
  assert.equal(app.peers.count, 1);
  assert.equal(app.store.peers.get(publicKey).lastSeenAt, createdAt + 5000);
  assert.equal(app.store.peers.get(publicKey).createdAt, createdAt);
  assert.equal(app.store.peers.get(publicKey).deviceName, 'Pixel 8 Pro');

  const other = await enroll(newPublicKey());
  assert.equal(other.json.peer.address, '10.66.0.3/32');
  assert.notEqual(other.json.presharedKey, first.json.presharedKey);
  // One profile per server: every device gets the same one.
  assert.deepEqual(other.json.awg, awg);
});

test('enroll: operator signature packets are added to the profile for clients only', async (t) => {
  const i1 = '<r 2><b 0x858000010001000000000669636c6f756403636f6d0000010001>';
  const i2 = '<b 0x0102><t><rc 8><rd 4><r 16>';
  const { enroll, app } = await startApp(t, { AWG_I1: i1, AWG_I2: i2 });
  const { json } = await enroll(newPublicKey());
  assert.deepEqual(Object.keys(json.awg), ['v', 'jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4', 'h1', 'h2', 'h3', 'h4', 'i1', 'i2']);
  assert.equal(json.awg.i1, i1);
  assert.equal(json.awg.i2, i2);
  assert.deepEqual({ ...validateAwgProfile(json.awg, { mtu: json.peer.mtu }) }, json.awg);
  // Neither the state file nor the server interface carries them.
  assert.equal(app.store.awg.i1, undefined);
  assert.equal(app.backend.awg.i1, undefined);
  const { i1: _1, i2: _2, ...base } = json.awg;
  assert.deepEqual(base, { ...app.store.awg });
});

test('enroll without IPv6 and without preshared keys', async (t) => {
  const { enroll, app } = await startApp(t, { WG_SUBNET6: '', USE_PSK: 'false', DNS: '9.9.9.9', MTU: '1380' });
  const publicKey = newPublicKey();
  const { json } = await enroll(publicKey);
  assert.equal(json.peer.address6, null);
  assert.equal(json.presharedKey, null);
  assert.deepEqual(json.peer.dns, ['9.9.9.9']);
  assert.equal(json.peer.mtu, 1380);
  assert.deepEqual(json.server.allowedIPs, ['0.0.0.0/0', '::/0']);
  assert.deepEqual(app.backend.peers.get(publicKey).allowedIps, ['10.66.0.2/32']);
});

test('enroll rejects invalid public keys', async (t) => {
  const { enroll, app } = await startApp(t);
  const good = newPublicKey();
  const invalid = [
    'not-a-key',
    good.slice(0, 40),
    Buffer.alloc(31, 7).toString('base64'),
    Buffer.alloc(33, 7).toString('base64'),
    `${good.slice(0, 43)}*`,
    good.replaceAll('+', '-').replaceAll('/', '_').replace('=', ''),
    `${good.slice(0, 42)}B=`,
    Buffer.alloc(32).toString('base64'),
    app.store.server.publicKey,
    `${good}\nAllowedIPs = 0.0.0.0/0`,
  ];
  for (const publicKey of invalid) {
    const res = await enroll(publicKey);
    assert.equal(res.status, 400, publicKey);
    assert.equal(res.json.error.code, 'invalid_public_key', publicKey);
    assert.equal(typeof res.json.error.message, 'string');
  }
  assert.equal(app.peers.count, 0);
});

test('enroll rejects malformed requests with bad_request', async (t) => {
  const { request, enroll } = await startApp(t);
  const json = { 'Content-Type': 'application/json' };
  const cases = [
    { headers: json, body: '{not json' },
    { headers: json, body: '[]' },
    { headers: json, body: 'null' },
    { headers: json, body: '{}' },
    { headers: json, body: JSON.stringify({ publicKey: 42 }) },
    { headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ publicKey: newPublicKey() }) },
    { headers: {}, body: JSON.stringify({ publicKey: newPublicKey() }) },
    { headers: json, body: JSON.stringify({ publicKey: newPublicKey(), deviceName: { a: 1 } }) },
    { headers: json, body: JSON.stringify({ publicKey: newPublicKey(), platform: 7 }) },
  ];
  for (const options of cases) {
    const res = await request('POST', '/api/v1/enroll', options);
    assert.equal(res.status, 400, options.body);
    assert.equal(res.json.error.code, 'bad_request', options.body);
  }
  assert.equal((await request('GET', '/api/v1/enroll')).status, 405);
  // charset parameter is fine
  const ok = await enroll(newPublicKey(), {}, { 'Content-Type': 'application/json; charset=utf-8' });
  assert.equal(ok.status, 200);
});

test('device name is sanitised and unknown platforms become "other"', async (t) => {
  const { enroll, app } = await startApp(t);
  const a = newPublicKey();
  await enroll(a, { deviceName: '  Мой\u0000 ноут\r\n\u202Eбук\t\u001b[31m  ', platform: 'plan9' });
  assert.equal(app.store.peers.get(a).deviceName, 'Мой ноут бук [31m');
  assert.equal(app.store.peers.get(a).platform, 'other');

  const b = newPublicKey();
  await enroll(b, { deviceName: '😀'.repeat(100), platform: 'ios' });
  assert.equal(Array.from(app.store.peers.get(b).deviceName).length, 64);
  assert.equal(app.store.peers.get(b).platform, 'ios');

  const c = newPublicKey();
  await enroll(c, { deviceName: ' \u0007\n ' });
  assert.equal(app.store.peers.get(c).deviceName, null);
});

test('enroll key: required, invalid, valid', async (t) => {
  const { enroll, request, app } = await startApp(t, { ENROLL_KEY: 's3cret-invite' });
  assert.equal((await request('GET', '/api/v1/info')).json.enrollKeyRequired, true);

  const missing = await enroll(newPublicKey());
  assert.equal(missing.status, 401);
  assert.equal(missing.json.error.code, 'enroll_key_required');

  for (const wrong of ['nope', 's3cret-invite-', 'S3CRET-INVITE', 's3cret-invit']) {
    const res = await enroll(newPublicKey(), {}, { 'X-Enroll-Key': wrong });
    assert.equal(res.status, 401, wrong);
    assert.equal(res.json.error.code, 'enroll_key_invalid', wrong);
  }
  assert.equal(app.peers.count, 0);

  const ok = await enroll(newPublicKey(), {}, { 'X-Enroll-Key': 's3cret-invite' });
  assert.equal(ok.status, 200);
});

test('rate limit: 429 with Retry-After, then recovery', async (t) => {
  const { enroll, clock } = await startApp(t, { RATE_LIMIT_PER_MIN: '3' });
  for (let i = 0; i < 3; i += 1) assert.equal((await enroll(newPublicKey())).status, 200);
  const limited = await enroll(newPublicKey());
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, 'rate_limited');
  assert.equal(limited.headers['retry-after'], '20');
  clock.now += 20000;
  assert.equal((await enroll(newPublicKey())).status, 200);
  assert.equal((await enroll(newPublicKey())).status, 429);
});

test('rate limit counts failed attempts and honours X-Forwarded-For only behind a trusted proxy', async (t) => {
  const direct = await startApp(t, { RATE_LIMIT_PER_MIN: '2', ENROLL_KEY: 'k' });
  // Guessing the invite key is throttled too, and spoofed headers do not help.
  assert.equal((await direct.enroll(newPublicKey(), {}, { 'X-Enroll-Key': 'a', 'X-Forwarded-For': '1.1.1.1' })).status, 401);
  assert.equal((await direct.enroll(newPublicKey(), {}, { 'X-Enroll-Key': 'b', 'X-Forwarded-For': '2.2.2.2' })).status, 401);
  assert.equal((await direct.enroll(newPublicKey(), {}, { 'X-Enroll-Key': 'k', 'X-Forwarded-For': '3.3.3.3' })).status, 429);

  const proxied = await startApp(t, { RATE_LIMIT_PER_MIN: '1', TRUST_PROXY: 'true' });
  assert.equal((await proxied.enroll(newPublicKey(), {}, { 'X-Forwarded-For': '198.51.100.1' })).status, 200);
  assert.equal((await proxied.enroll(newPublicKey(), {}, { 'X-Forwarded-For': '198.51.100.2' })).status, 200);
  // Only the right-most entry (added by our proxy) counts.
  assert.equal((await proxied.enroll(newPublicKey(), {}, { 'X-Forwarded-For': '10.0.0.1, 198.51.100.2' })).status, 429);

  // A tunnel client reaches the port directly, not through the proxy, so its
  // header is ignored. The loopback test client plays that role here.
  const tunnel = await startApp(t, { RATE_LIMIT_PER_MIN: '1', TRUST_PROXY: 'true', WG_SUBNET4: '127.0.0.0/24' });
  assert.equal((await tunnel.enroll(newPublicKey(), {}, { 'X-Forwarded-For': '198.51.100.1' })).status, 200);
  assert.equal((await tunnel.enroll(newPublicKey(), {}, { 'X-Forwarded-For': '198.51.100.2' })).status, 429);
});

test('pool exhaustion returns 503 pool_exhausted', async (t) => {
  const { enroll } = await startApp(t, { WG_SUBNET4: '10.99.0.0/29' });
  const addresses = [];
  const first = newPublicKey();
  for (let i = 0; i < 5; i += 1) addresses.push((await enroll(i === 0 ? first : newPublicKey())).json.peer.address);
  assert.deepEqual(addresses, ['10.99.0.2/32', '10.99.0.3/32', '10.99.0.4/32', '10.99.0.5/32', '10.99.0.6/32']);
  const full = await enroll(newPublicKey());
  assert.equal(full.status, 503);
  assert.equal(full.json.error.code, 'pool_exhausted');
  // Known peers can still refresh when the pool is full.
  assert.equal((await enroll(first)).status, 200);
});

test('MAX_PEERS caps the number of peers below the pool size', async (t) => {
  const { enroll } = await startApp(t, { MAX_PEERS: '2' });
  assert.equal((await enroll(newPublicKey())).status, 200);
  assert.equal((await enroll(newPublicKey())).status, 200);
  assert.equal((await enroll(newPublicKey())).json.error.code, 'pool_exhausted');
});

test('concurrent enrolls never share an address', async (t) => {
  // A backend that finishes operations in scrambled order.
  class SlowBackend extends MockBackend {
    async addPeer(peer) {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
      return super.addPeer(peer);
    }
  }
  const { enroll, app } = await startApp(t, {}, { backend: new SlowBackend() });
  const keys = Array.from({ length: 60 }, newPublicKey);
  // Every key is sent twice, all 120 requests at once.
  const responses = await Promise.all([...keys, ...keys].map((key) => enroll(key)));
  assert.ok(responses.every((res) => res.status === 200));

  const byKey = new Map();
  responses.forEach((res, index) => {
    const key = keys[index % keys.length];
    const seen = byKey.get(key);
    if (seen) assert.deepEqual(res.json, seen, 'same key must get the same answer');
    else byKey.set(key, res.json);
  });
  const addresses = [...byKey.values()].map((json) => json.peer.address);
  assert.equal(new Set(addresses).size, 60);
  assert.equal(new Set([...byKey.values()].map((json) => json.peer.address6)).size, 60);
  // Lowest-free allocation: exactly hosts .2 to .61.
  const hosts = addresses.map((address) => Number(address.split('/')[0].split('.')[3])).sort((a, b) => a - b);
  assert.deepEqual(hosts, Array.from({ length: 60 }, (_, i) => i + 2));
  assert.equal(app.peers.count, 60);
  assert.equal(app.backend.peers.size, 60);
});

test('a failing backend does not leak addresses', async (t) => {
  class FlakyBackend extends MockBackend {
    fail = true;
    async addPeer(peer) {
      if (this.fail) throw new Error('wg is down');
      return super.addPeer(peer);
    }
  }
  const backend = new FlakyBackend();
  const { enroll, app } = await startApp(t, {}, { backend });
  const failed = await enroll(newPublicKey());
  assert.equal(failed.status, 500);
  assert.equal(failed.json.error.code, 'internal');
  assert.doesNotMatch(failed.text, /wg is down/);
  assert.equal(app.peers.count, 0);
  backend.fail = false;
  assert.equal((await enroll(newPublicKey())).json.peer.address, '10.66.0.2/32');
});

test('admin API is absent without ADMIN_TOKEN', async (t) => {
  const { request } = await startApp(t);
  for (const [method, path] of [['GET', '/api/v1/admin/peers'], ['DELETE', `/api/v1/admin/peers/${encodeURIComponent(newPublicKey())}`]]) {
    const res = await request(method, path, { headers: { Authorization: 'Bearer anything' } });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, 'not_found');
  }
});

test('admin API requires the bearer token', async (t) => {
  const { request } = await startApp(t, ADMIN_ENV);
  const attempts = [{}, { Authorization: 'Bearer wrong' }, { Authorization: 'correct-horse-battery-staple' }, { Authorization: 'Basic Y29ycmVjdA==' }, { Authorization: 'Bearer correct-horse-battery-stapl' }];
  for (const headers of attempts) {
    const res = await request('GET', '/api/v1/admin/peers', { headers });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, 'unauthorized');
    assert.equal(res.headers['www-authenticate'], 'Bearer');
  }
  assert.equal((await request('GET', '/api/v1/admin/peers', { headers: ADMIN })).status, 200);
});

test('admin token guessing is throttled', async (t) => {
  const { request } = await startApp(t, ADMIN_ENV);
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await request('GET', '/api/v1/admin/peers', { headers: { Authorization: `Bearer guess-${i}` } })).status, 401);
  }
  const limited = await request('GET', '/api/v1/admin/peers', { headers: { Authorization: 'Bearer guess-10' } });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  // The legitimate owner is not locked out.
  assert.equal((await request('GET', '/api/v1/admin/peers', { headers: ADMIN })).status, 200);
});

test('admin panel does not exist on plain HTTP behind the proxy', async (t) => {
  const webDir = await tempDir(t);
  await fs.mkdir(path.join(webDir, 'admin'));
  await fs.writeFile(path.join(webDir, 'admin', 'index.html'), 'panel');
  const env = { ...ADMIN_ENV, TRUST_PROXY: 'true', WEB_DIR: webDir };
  const via = (proto) => ({ ...ADMIN, 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Proto': proto });

  const { request } = await startApp(t, env);
  for (const url of ['/api/v1/admin/peers', '/admin/', '/admin', '/admin/index.html', '//admin/', '/%61dmin/', '/admin%2findex.html', '/x/../admin/']) {
    assert.equal((await request('GET', url, { headers: via('http') })).status, 404, url);
  }
  const removal = `/api/v1/admin/peers/${encodeURIComponent(newPublicKey())}`;
  assert.equal((await request('DELETE', removal, { headers: via('http') })).json.error.code, 'not_found');
  // The right token and a wrong one look the same, so nothing can be guessed.
  const wrong = await request('GET', '/api/v1/admin/peers', { headers: { ...via('http'), Authorization: 'Bearer x' } });
  assert.equal(wrong.status, 404);

  // With a certificate, and for the command line inside the container, it is there.
  assert.equal((await request('GET', '/api/v1/admin/peers', { headers: via('https') })).status, 200);
  assert.equal((await request('GET', '/admin/', { headers: via('https') })).status, 200);
  assert.equal((await request('GET', '/api/v1/admin/peers', { headers: ADMIN })).status, 200);

  // Through the tunnel the connection is encrypted, whatever the headers say.
  const tunnel = await startApp(t, { ...env, WG_SUBNET4: '127.0.0.0/24' });
  assert.equal((await tunnel.request('GET', '/api/v1/admin/peers', { headers: via('http') })).status, 200);
  assert.equal((await tunnel.request('GET', '/admin/', { headers: via('http') })).status, 200);
});

test('admin: list with stats, delete, address reuse', async (t) => {
  const { request, enroll, app, clock } = await startApp(t, ADMIN_ENV);
  const [a, b, c] = [newPublicKey(), newPublicKey(), newPublicKey()];
  await enroll(a, { deviceName: 'A', platform: 'windows' });
  await enroll(b, { deviceName: 'B', platform: 'linux' });
  await enroll(c);
  app.backend.setStats(b, { latestHandshake: clock.now - 1000, rxBytes: 1234, txBytes: 5678, endpoint: '198.51.100.9:40000' });

  const list = await request('GET', '/api/v1/admin/peers', { headers: ADMIN });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.limits, { maxPeers: 1021, used: 3 });
  assert.deepEqual(list.json.peers.map((peer) => peer.address), ['10.66.0.2/32', '10.66.0.3/32', '10.66.0.4/32']);
  assert.deepEqual(list.json.peers[0], {
    publicKey: a,
    address: '10.66.0.2/32',
    address6: 'fd66:6666:6666::2/128',
    deviceName: 'A',
    platform: 'windows',
    createdAt: clock.now,
    lastSeenAt: clock.now,
    latestHandshake: null,
    rxBytes: 0,
    txBytes: 0,
    endpoint: null,
  });
  assert.deepEqual(
    { ...list.json.peers[1] },
    { ...list.json.peers[1], latestHandshake: clock.now - 1000, rxBytes: 1234, txBytes: 5678, endpoint: '198.51.100.9:40000' },
  );
  // Secrets never appear in the admin listing.
  assert.doesNotMatch(list.text, /presharedKey|privateKey/);

  const removed = await request('DELETE', `/api/v1/admin/peers/${encodeURIComponent(b)}`, { headers: ADMIN });
  assert.equal(removed.status, 204);
  assert.equal(removed.text, '');
  assert.equal(app.backend.peers.has(b), false);
  assert.equal((await request('DELETE', `/api/v1/admin/peers/${encodeURIComponent(b)}`, { headers: ADMIN })).status, 404);
  assert.equal((await request('DELETE', `/api/v1/admin/peers/${encodeURIComponent(newPublicKey())}`, { headers: ADMIN })).status, 404);
  const bad = await request('DELETE', '/api/v1/admin/peers/not-a-key', { headers: ADMIN });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'invalid_public_key');
  assert.equal((await request('DELETE', `/api/v1/admin/peers/${encodeURIComponent(a)}`)).status, 401);

  // The freed address is the lowest free one and goes to the next new peer.
  const d = newPublicKey();
  assert.equal((await enroll(d)).json.peer.address, '10.66.0.3/32');
  // A revoked key that comes back is a new peer with a new preshared key.
  assert.equal((await enroll(b)).json.peer.address, '10.66.0.5/32');
  const after = await request('GET', '/api/v1/admin/peers', { headers: ADMIN });
  assert.equal(after.json.limits.used, 4);
});

test('expiry sweep removes only peers that are silent for longer than the TTL', async (t) => {
  const { enroll, app, clock } = await startApp(t, { PEER_TTL_DAYS: '30' });
  const [silent, refreshed, active, fresh] = [newPublicKey(), newPublicKey(), newPublicKey(), newPublicKey()];
  await enroll(silent);
  await enroll(refreshed);
  await enroll(active);

  clock.now += 29 * DAY_MS;
  await app.sweep();
  assert.equal(app.peers.count, 3);

  await enroll(refreshed); // enroll refresh
  app.backend.setStats(active, { latestHandshake: clock.now }); // recent handshake
  clock.now += 2 * DAY_MS;
  await enroll(fresh);
  await app.sweep();

  assert.deepEqual([...app.store.peers.keys()].sort(), [refreshed, active, fresh].sort());
  assert.equal(app.backend.peers.has(silent), false);
  // The expired peer's address is available again.
  assert.equal((await enroll(newPublicKey())).json.peer.address, '10.66.0.2/32');
});

test('a handshake seen before a restart still counts after it', async (t) => {
  const dataDir = await tempDir(t);
  const first = await startApp(t, { DATA_DIR: dataDir, PEER_TTL_DAYS: '30' });
  const [used, unused] = [newPublicKey(), newPublicKey()];
  await first.enroll(used);
  await first.enroll(unused);
  const enrolledAt = first.clock.now;

  first.clock.now += 29 * DAY_MS;
  first.app.backend.setStats(used, { latestHandshake: first.clock.now });
  await first.app.sweep();
  assert.equal(first.app.store.peers.get(used).lastSeenAt, first.clock.now);
  assert.equal(first.app.store.peers.get(unused).lastSeenAt, enrolledAt);
  await first.close();

  // The new interface knows nothing about earlier handshakes.
  const second = await startApp(t, { DATA_DIR: dataDir, PEER_TTL_DAYS: '30' });
  second.clock.now = first.clock.now + 2 * DAY_MS;
  await second.app.sweep();
  assert.deepEqual([...second.app.store.peers.keys()], [used]);
});

test('PEER_TTL_DAYS=0 disables expiry', async (t) => {
  const { enroll, app, clock } = await startApp(t, { PEER_TTL_DAYS: '0' });
  await enroll(newPublicKey());
  clock.now += 5000 * DAY_MS;
  await app.sweep();
  assert.equal(app.peers.count, 1);
});

test('request body is capped at 8 KiB', async (t) => {
  const { request, enroll, app } = await startApp(t);
  const publicKey = newPublicKey();
  const big = JSON.stringify({ publicKey, deviceName: 'x'.repeat(9000) });

  const declared = await request('POST', '/api/v1/enroll', {
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(big) },
    body: big,
  });
  assert.equal(declared.status, 413);
  assert.equal(declared.json.error.code, 'payload_too_large');

  // No Content-Length (chunked): the limit is enforced while reading.
  const chunked = await request('POST', '/api/v1/enroll', {
    headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
    body: big,
  });
  assert.equal(chunked.status, 413);
  assert.equal(app.peers.count, 0);

  const justUnder = await enroll(publicKey, { deviceName: 'x'.repeat(8000) });
  assert.equal(justUnder.status, 200);
  assert.equal(app.store.peers.get(publicKey).deviceName.length, 64);
});
