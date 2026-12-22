'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Controller } = require('../src/core/controller');
const { EnrollError } = require('../src/core/enroll');
const { createStore } = require('../src/core/store');
const { createMockDriver } = require('../src/core/drivers/mock');
const { DriverError } = require('../src/core/drivers/errors');
const { normalizeEnrollment, normalizeInfo } = require('../src/core/validate');
const { generateKeyPair, publicKeyFromPrivate } = require('../src/core/keys');
const { enrollmentBody, infoBody, serverKeys, tempDir } = require('./helpers/fixtures');

const SERVER_URL = 'https://vpn.example.com';
const A = 'https://a.example.com';
const B = 'https://b.example.com';
const C = 'https://c.example.com';
const START_TIME = Date.UTC(2026, 0, 1);

/** Let pending promise chains run (setImmediate is not mocked). */
async function flush() {
  for (let i = 0; i < 25; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
}

/** Move the fake clock forward in small steps, letting async code run in between. */
async function advance(t, ms, step = 250) {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    t.mock.timers.tick(step);
    await flush();
  }
}

/** Run the fake clock until the promise settles. */
async function until(t, promise, { step = 250, limitMs = 600000 } = {}) {
  let settled = false;
  const done = () => { settled = true; };
  promise.then(done, done);
  await flush();
  for (let elapsed = 0; !settled && elapsed < limitMs; elapsed += step) {
    t.mock.timers.tick(step);
    await flush();
  }
  assert.ok(settled, 'the operation did not finish in time');
  return promise;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** One scripted server of the fleet. The fields are knobs for the tests. */
function fakeServer(url, index) {
  const { hostname } = new URL(url);
  return {
    url,
    name: `Стрекоза ${hostname.split('.')[0]}`,
    location: 'Амстердам',
    endpoint: `${hostname}:51820`,
    publicKey: serverKeys.publicKey,
    address: `10.66.${index}.7/32`,
    /** Milliseconds until /info answers; null = never. */
    latency: 0,
    /** Thrown by /info and by /enroll. */
    infoError: null,
    enrollError: null,
    /** Extra fields of the /info body (servers, protocol, awg). */
    info: {},
    /** Does a tunnel to this server get its handshake. */
    peer: true,
    enrolls: [],
    infos: [],
    pokes: 0,
    onEnrollRequest: null,
    onEnroll: null,
  };
}

/**
 * A controller wired to the mock driver, a temp store and a scripted fleet.
 * The mock tunnel "handshakes" when the server named by the installed config
 * has `peer: true` (and the driver's own `peerResponds` knob is on).
 * `h.server` is the first server; `h.fleet(url)` any other.
 */
function harness(t, { installed = true, handshakeKnown = true, servers = [SERVER_URL], buildConfig = { serverUrls: servers }, ...controllerOptions } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_TIME });
  const dir = tempDir(t);
  const known = new Map();
  const fleet = (url) => {
    if (!known.has(url)) known.set(url, fakeServer(url, known.size));
    return known.get(url);
  };
  servers.forEach(fleet);
  const serverOf = (config) => [...known.values()].find((server) => config.includes(`Endpoint = ${server.endpoint}\n`));

  const driver = createMockDriver({
    installed,
    handshakeKnown,
    peerCheck: (config) => driver.peerResponds && (serverOf(config)?.peer ?? false),
  });
  /** Which server's config each "up" started. */
  const ups = [];
  const realUp = driver.up;
  driver.up = async (options) => {
    ups.push(serverOf(driver.config)?.url ?? null);
    return realUp(options);
  };

  const clients = [];
  const createEnrollClient = (options) => {
    clients.push(options);
    const server = fleet(options.serverUrl);
    const checkPin = (key) => {
      if (options.pinnedPublicKeys.length > 0 && !options.pinnedPublicKeys.includes(key)) throw new EnrollError('pin_mismatch');
    };
    return {
      async enroll(request) {
        server.enrolls.push({ at: Date.now(), ...request });
        server.onEnrollRequest?.();
        if (server.enrollError) throw server.enrollError;
        server.onEnroll?.();
        const enrollment = normalizeEnrollment(enrollmentBody({
          peer: { address: server.address },
          server: { endpoint: server.endpoint, name: server.name, location: server.location, publicKey: server.publicKey },
        }));
        checkPin(enrollment.server.publicKey);
        return enrollment;
      },
      async info() {
        // The controller's keep-alive poke is told apart from a probe by its timeout.
        if (options.timeoutMs === 5000) {
          server.pokes += 1;
          return {};
        }
        server.infos.push(Date.now());
        if (server.latency === null) return new Promise(() => {});
        if (server.latency > 0) await sleep(server.latency);
        if (server.infoError) throw server.infoError;
        const info = normalizeInfo(infoBody({
          name: server.name, location: server.location, endpoint: server.endpoint, publicKey: server.publicKey, ...server.info,
        }));
        checkPin(info.publicKey);
        if (info.protocol !== 'amneziawg') throw new EnrollError('unsupported_server');
        if (info.awg !== 1) throw new EnrollError(info.awg > 1 ? 'update_required' : 'unsupported_server');
        return info;
      },
    };
  };
  const make = (overrides = {}) => {
    const controller = new Controller({
      store: createStore({ dir, legacyServerUrl: buildConfig.serverUrls?.[0] ?? null }),
      driver,
      createEnrollClient,
      buildConfig,
      platform: 'linux',
      appVersion: '1.0.0',
      deviceName: 'test-pc',
      random: () => 1,
      ...controllerOptions,
      ...overrides,
    });
    const statuses = [];
    controller.onState((state) => {
      if (statuses.at(-1) !== state.status) statuses.push(state.status);
    });
    t.after(() => controller.stop());
    return { controller, statuses };
  };
  return { ...make(), driver, ups, clients, fleet, server: fleet(servers[0] ?? SERVER_URL), dir, restart: make, stored: () => createStore({ dir }).load() };
}

const count = (calls, name) => calls.filter((call) => call === name).length;
const serverStatuses = (controller) => Object.fromEntries(controller.getState().servers.map((server) => [server.url, server.status]));

test('first launch: enrolls, runs the one-time setup and connects by itself', async (t) => {
  const { controller, driver, server, statuses } = harness(t, { installed: false });
  await controller.start();

  const state = controller.getState();
  assert.deepEqual(statuses, ['connecting', 'connected']);
  // The cycle starts by making sure no old tunnel is in the way of the probes.
  assert.deepEqual(driver.calls, ['down', 'setup', 'up']);
  assert.equal(driver.autostart, true);
  assert.match(driver.config, /^\[Interface\]\nPrivateKey = /);
  assert.match(driver.config, /^Jc = 4\nJmin = 24\nJmax = 87\n/m, 'the tunnel is never configured without the obfuscation profile');
  assert.equal(server.enrolls.length, 1);
  assert.equal(server.enrolls[0].platform, 'linux');
  assert.equal(server.enrolls[0].deviceName, 'test-pc');
  // The key the server saw belongs to the private key written into the config.
  const privateKey = /PrivateKey = (\S+)/.exec(driver.config)[1];
  assert.equal(server.enrolls[0].publicKey, publicKeyFromPrivate(privateKey));

  assert.deepEqual(state, {
    status: 'connected',
    error: null,
    autoConnect: true,
    connectedSince: START_TIME,
    rxBytes: state.rxBytes,
    txBytes: state.txBytes,
    lastHandshake: START_TIME,
    server: { url: SERVER_URL, name: 'Стрекоза vpn', location: 'Амстердам', endpoint: 'vpn.example.com:51820' },
    servers: [{ url: SERVER_URL, name: 'Стрекоза vpn', location: 'Амстердам', latencyMs: 0, status: 'active' }],
    serverMode: 'auto',
    assignedIp: '10.66.0.7',
    appVersion: '1.0.0',
    platform: 'linux',
  });
  assert.ok(state.rxBytes > 0);
});

test('later launches reuse identity, enrollment and installed config', async (t) => {
  const h = harness(t, { installed: false });
  await h.controller.start();
  const firstConfig = h.driver.config;
  h.controller.stop();
  await h.driver.down();
  h.driver.calls.length = 0;

  const second = h.restart();
  await second.controller.start();
  assert.equal(second.controller.getState().status, 'connected');
  assert.deepEqual(h.driver.calls, ['down', 'up'], 'no setup, no config rewrite');
  assert.equal(h.server.enrolls.length, 1, 'no second enrollment');
  assert.equal(h.driver.config, firstConfig);
});

test('a damaged state file does not wedge the app: the enrollment is fetched again', async (t) => {
  const h = harness(t);
  await h.controller.start();
  h.controller.stop();
  await h.driver.down();

  const store = createStore({ dir: h.dir });
  store.load();
  store.update({ enrollments: { [SERVER_URL]: { peer: { address: '10.66.0.7/32\nPostUp = id' }, server: {} } } });

  const second = h.restart();
  await second.controller.start();
  assert.equal(second.controller.getState().status, 'connected');
  assert.equal(h.server.enrolls.length, 2);
  assert.doesNotMatch(h.driver.config, /PostUp/);
});

test('an enrollment stored without an obfuscation profile is not used: the device enrolls again', async (t) => {
  const h = harness(t);
  await h.controller.start();
  h.controller.stop();
  await h.driver.down();
  const before = h.driver.config;

  const store = createStore({ dir: h.dir });
  const { enrollments } = store.load();
  delete enrollments[SERVER_URL].awg;
  store.update({ enrollments });

  const second = h.restart();
  await second.controller.start();
  assert.equal(second.controller.getState().status, 'connected');
  assert.equal(h.server.enrolls.length, 2);
  assert.equal(h.server.enrolls[1].publicKey, h.server.enrolls[0].publicKey, 'same device identity');
  assert.equal(h.driver.config, before);
});

test('upgrade from the single-server release: the state file is migrated, the device key is kept', async (t) => {
  const h = harness(t);
  const { privateKey } = generateKeyPair();
  const { awg, presharedKey, ...oldEnrollment } = enrollmentBody(); // what a WireGuard-era server issued
  assert.ok(awg);
  fs.writeFileSync(path.join(h.dir, 'state.json'), JSON.stringify({
    version: 1,
    autoConnect: true,
    server: null,
    enrollment: oldEnrollment,
    installedConfig: 'fingerprint-of-the-wireguard-config',
    secrets: { scheme: 'plain', data: JSON.stringify({ privateKey, enrollKey: null, presharedKey }) },
  }));
  await h.controller.start();
  const state = h.controller.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.serverMode, 'auto');
  // The old enrollment has no obfuscation profile, so it cannot be used; the
  // device presents the same key and gets a new one.
  assert.equal(h.server.enrolls.length, 1);
  assert.equal(h.server.enrolls[0].publicKey, publicKeyFromPrivate(privateKey));
  assert.ok(h.driver.config.includes(`PrivateKey = ${privateKey}\n`));
  assert.match(h.driver.config, /^H4 = /m);
  const stored = h.stored();
  assert.deepEqual(Object.keys(stored.enrollments), [SERVER_URL]);
  assert.equal(stored.activeServer, SERVER_URL);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'state.json'), 'utf8')).version, 2);
});

test('a damaged server address in the state file falls back to the baked-in server', async (t) => {
  const h = harness(t);
  const store = createStore({ dir: h.dir });
  store.load();
  store.update({ server: { url: 'ftp://elsewhere.example' } });
  await h.controller.start();
  assert.equal(h.controller.getState().status, 'connected');
  assert.equal(h.controller.getState().server.url, SERVER_URL);
});

test('pushes fresh counters every 2 s while connected', async (t) => {
  const { controller } = harness(t);
  await controller.start();
  const seen = [];
  controller.onState((state) => seen.push(state.rxBytes));
  await advance(t, 10000);
  assert.equal(seen.length, 5);
  assert.ok(seen.every((value, i) => i === 0 || value > seen[i - 1]), 'traffic counters grow');
});

test('started hidden: never raises the OS prompt, waits in "permission"', async (t) => {
  const { controller, driver, statuses } = harness(t, { installed: false, promptOnLaunch: false });
  await controller.start();
  assert.equal(controller.getState().status, 'permission');
  assert.equal(controller.getState().error, null);
  assert.equal(count(driver.calls, 'setup'), 0);

  await advance(t, 300000);
  assert.equal(count(driver.calls, 'setup'), 0, 'no unattended retry may prompt either');

  await controller.connect();
  assert.equal(controller.getState().status, 'connected');
  assert.deepEqual(statuses, ['connecting', 'permission', 'connecting', 'connected']);
});

test('declined OS prompt: "permission" with an explanation, and no nagging', async (t) => {
  const { controller, driver } = harness(t, { installed: false });
  driver.prompt = 'deny';
  await controller.start();
  const state = controller.getState();
  assert.equal(state.status, 'permission');
  assert.equal(state.error.code, 'permission_denied');
  assert.match(state.error.message, /[А-Яа-я]/);

  await advance(t, 300000);
  assert.equal(count(driver.calls, 'setup'), 1);

  driver.prompt = 'accept';
  await controller.connect();
  assert.equal(controller.getState().status, 'connected');
});

test('no server baked in: "setup" until the user provides one', async (t) => {
  const { controller, driver, clients, statuses } = harness(t, { servers: [], buildConfig: {} });
  await controller.start();
  assert.equal(controller.getState().status, 'setup');
  assert.deepEqual(controller.getState().servers, [], 'no server list in setup');
  assert.equal(controller.getState().serverMode, 'auto');
  await controller.connect();
  await controller.refreshServers();
  assert.equal(controller.getState().status, 'setup');
  assert.deepEqual(driver.calls, []);
  assert.deepEqual(clients, []);

  await controller.setServer('http://10.0.0.5:8080', 'INVITE');
  assert.deepEqual(statuses, ['setup', 'connecting', 'connected']);
  assert.equal(controller.getState().server.url, 'http://10.0.0.5:8080');
  assert.deepEqual(controller.getState().servers.map((server) => [server.url, server.status]), [['http://10.0.0.5:8080', 'active']]);
  assert.deepEqual(
    { serverUrl: clients.at(-1).serverUrl, enrollKey: clients.at(-1).enrollKey },
    { serverUrl: 'http://10.0.0.5:8080', enrollKey: 'INVITE' },
  );
});

test('setServer rejects anything that is not an http(s) address', async (t) => {
  const { controller } = harness(t, { servers: [], buildConfig: {} });
  await controller.start();
  await assert.rejects(controller.setServer('file:///etc/passwd', null));
  await assert.rejects(controller.setServer('https://vpn.example.com', 'bad key'));
  assert.equal(controller.getState().status, 'setup');
});

test('entering another server re-enrolls there and replaces the config', async (t) => {
  const { controller, driver, fleet, server, ups } = harness(t);
  await controller.start();
  const other = fleet('https://other.example.com');
  other.address = '10.66.1.9/32';
  driver.calls.length = 0;
  await controller.setServer('https://other.example.com', null);
  assert.equal(controller.getState().status, 'connected');
  assert.equal(controller.getState().assignedIp, '10.66.1.9');
  assert.equal(controller.getState().server.url, 'https://other.example.com');
  assert.deepEqual(controller.getState().servers.map((entry) => entry.url), ['https://other.example.com'], 'it replaces the baked-in list');
  assert.deepEqual([server.enrolls.length, other.enrolls.length], [1, 1]);
  assert.match(driver.config, /Address = 10\.66\.1\.9\/32/);
  assert.equal(driver.calls[0], 'down', 'the old tunnel goes down before the new server is contacted');
  assert.deepEqual(ups, [SERVER_URL, 'https://other.example.com']);
});

test('the build-time key pins and enroll key: the pins apply to every server, the key to the baked-in fleet', async (t) => {
  const other = generateKeyPair().publicKey;
  const buildConfig = { serverUrls: [SERVER_URL], enrollKey: 'BAKED', serverPublicKeys: [other, serverKeys.publicKey] };
  const { controller, clients } = harness(t, { buildConfig });
  await controller.start();
  assert.equal(controller.getState().status, 'connected');
  assert.ok(clients.length > 0);
  for (const client of clients) {
    assert.deepEqual(client.pinnedPublicKeys, [other, serverKeys.publicKey]);
    assert.equal(client.enrollKey, 'BAKED');
  }

  clients.length = 0;
  await controller.setServer('https://other.example.com', null);
  assert.ok(clients.length > 0);
  for (const client of clients) {
    assert.deepEqual(client.pinnedPublicKeys, [other, serverKeys.publicKey], 'a server the user entered is held to the same pins');
    assert.equal(client.enrollKey, null, 'the baked-in invite key is not sent to it');
  }
});

test('auto-connect off: stays disconnected until asked', async (t) => {
  const h = harness(t);
  await h.controller.start();
  await h.controller.setAutoConnect(false);
  await h.controller.disconnect();
  h.controller.stop();
  h.driver.calls.length = 0;

  const second = h.restart();
  await second.controller.start();
  assert.equal(second.controller.getState().status, 'disconnected');
  assert.equal(second.controller.getState().autoConnect, false);
  await advance(t, 120000);
  assert.deepEqual(h.driver.calls, []);

  await second.controller.connect();
  assert.equal(second.controller.getState().status, 'connected');
});

test('setAutoConnect is persisted and passed to the driver', async (t) => {
  const { controller, driver } = harness(t);
  await controller.start();
  await controller.setAutoConnect(false);
  assert.equal(controller.getState().autoConnect, false);
  assert.equal(driver.autostart, false);
  await controller.setAutoConnect(true);
  assert.equal(driver.autostart, true);
  assert.equal(controller.getState().status, 'connected', 'the setting does not touch the live tunnel');
});

test('setAutoConnect: the switch goes back when the OS refuses the change', async (t) => {
  const h = harness(t);
  await h.controller.start();
  h.driver.setAutostart = async () => { throw new DriverError('permission_denied'); };
  const seen = [];
  h.controller.onState((state) => seen.push(state.autoConnect));
  await h.controller.setAutoConnect(false);
  assert.equal(h.controller.getState().autoConnect, true);
  assert.deepEqual([seen[0], seen.at(-1)], [false, true]);
  assert.equal(createStore({ dir: h.dir }).load().autoConnect, true);
});

test('a tunnel that is already up is adopted, even with auto-connect off', async (t) => {
  const h = harness(t);
  await h.controller.start();
  await h.controller.setAutoConnect(false);
  h.controller.stop();
  h.driver.calls.length = 0;

  const second = h.restart();
  await second.controller.start();
  assert.equal(second.controller.getState().status, 'connected');
  assert.deepEqual(h.driver.calls, ['up'], 'up on a running tunnel is a no-op; nothing was restarted');
  assert.equal(h.server.enrolls.length, 1);
  // The probes a normal launch starts with still happen, for the server list.
  await flush();
  assert.equal(second.controller.getState().servers[0].status, 'active');
  assert.equal(second.controller.getState().servers[0].latencyMs, 0);
  assert.deepEqual(h.driver.calls, ['up']);
});

test('outdated privileged part: a running tunnel is kept, the refresh waits for the user', async (t) => {
  const h = harness(t, { promptOnLaunch: false });
  await h.controller.start();
  h.controller.stop();
  h.driver.calls.length = 0;
  h.driver.setUp = false; // e.g. the app was updated and ships a newer helper

  const second = h.restart();
  await second.controller.start();
  assert.equal(second.controller.getState().status, 'connected');
  assert.deepEqual(h.driver.calls, ['up'], 'no prompt, no teardown');

  await second.controller.disconnect();
  await second.controller.connect();
  assert.equal(count(h.driver.calls, 'setup'), 1, 'the next user-initiated connect refreshes it');
  assert.equal(second.controller.getState().status, 'connected');
});

test('watchdog: tunnel service gone -> reconnects without re-enrolling', async (t) => {
  const { controller, driver, server, statuses } = harness(t);
  await controller.start();
  driver.calls.length = 0;
  driver.running = false;

  await advance(t, 3000);
  assert.equal(controller.getState().status, 'connected');
  assert.deepEqual(driver.calls, ['down', 'up']);
  assert.equal(server.enrolls.length, 1);
  assert.deepEqual(statuses, ['connecting', 'connected', 'connecting', 'connected']);
});

test('watchdog, one server: no handshake for over 180 s -> restart, then re-enroll, then back off', async (t) => {
  const { controller, driver, server } = harness(t);
  await controller.start();
  driver.calls.length = 0;
  driver.peerResponds = false;

  await advance(t, 170000);
  assert.equal(controller.getState().status, 'connected', 'still within the staleness threshold');
  assert.deepEqual(driver.calls, []);

  await advance(t, 15000); // 185 s
  assert.equal(controller.getState().status, 'connecting');
  assert.deepEqual(driver.calls, ['down', 'up'], 'first remedy: restart the tunnel');
  assert.equal(server.enrolls.length, 1);

  await advance(t, 16000); // 201 s: the restarted tunnel had its 12 s
  assert.equal(server.enrolls.length, 2, 'second remedy: enroll again');
  assert.equal(count(driver.calls, 'up'), 2);

  await advance(t, 8000); // 209 s: the re-enrolled tunnel had its 12 s as well
  const state = controller.getState();
  assert.equal(state.status, 'error');
  assert.deepEqual(state.error, { code: 'no_handshake', message: state.error.message, retrying: true });
  assert.match(state.error.message, /[А-Яа-я]/);
  assert.equal(driver.running, false, 'a dead full tunnel is not left up');
  assert.equal(state.connectedSince, null);
  assert.deepEqual(serverStatuses(controller), { [SERVER_URL]: 'down' });

  driver.peerResponds = true;
  await advance(t, 3000);
  assert.equal(controller.getState().status, 'connected', 'the scheduled retry brings it back');
  assert.equal(controller.getState().error, null);
  assert.deepEqual(serverStatuses(controller), { [SERVER_URL]: 'active' });
});

test('re-enrolls after the server forgot the peer and installs the new config', async (t) => {
  const { controller, driver, server } = harness(t);
  await controller.start();
  assert.equal(controller.getState().assignedIp, '10.66.0.7');
  driver.calls.length = 0;

  // The server lost its peer table: the old config no longer gets an answer,
  // a new enrollment hands out a different address and works.
  driver.peerResponds = false;
  server.address = '10.66.0.42/32';
  server.onEnroll = () => { driver.peerResponds = true; };

  await advance(t, 185000 + 16000 + 2000);
  const state = controller.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.assignedIp, '10.66.0.42');
  assert.equal(server.enrolls.length, 2);
  assert.equal(server.enrolls[0].publicKey, server.enrolls[1].publicKey, 'same device identity');
  assert.deepEqual(driver.calls, ['down', 'up', 'down', 'down', 'writeConfig', 'up']);
  assert.match(driver.config, /Address = 10\.66\.0\.42\/32/);
});

test('backoff, one server: its own error is shown; retries double from 5 s and are capped at 60 s', async (t) => {
  const { controller, server } = harness(t);
  server.enrollError = new EnrollError('network');
  await controller.start();
  assert.equal(controller.getState().status, 'error');
  assert.deepEqual(controller.getState().error, { code: 'network', message: server.enrollError.message, retrying: true });

  await advance(t, 400000);
  const gaps = server.enrolls.slice(1, 9).map((call, i) => call.at - server.enrolls[i].at);
  assert.deepEqual(gaps, [5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000]);

  server.enrollError = null;
  await advance(t, 60000);
  assert.equal(controller.getState().status, 'connected');
  assert.equal(controller.getState().error, null);
});

test('backoff: honours a longer Retry-After from the server', async (t) => {
  const { controller, server } = harness(t);
  server.enrollError = new EnrollError('rate_limited', { retryAfterMs: 90000, status: 429 });
  await controller.start();
  assert.equal(controller.getState().error.code, 'rate_limited');
  await advance(t, 89000);
  assert.equal(server.enrolls.length, 1);
  await advance(t, 2000);
  assert.equal(server.enrolls.length, 2);
});

test('errors that need the user are not retried', async (t) => {
  for (const code of ['enroll_key_invalid', 'enroll_key_required', 'pin_mismatch', 'update_required']) {
    const { controller, server } = harness(t);
    server.enrollError = new EnrollError(code);
    await controller.start();
    assert.deepEqual(controller.getState().error, { code, message: server.enrollError.message, retrying: false });
    await advance(t, 300000);
    assert.equal(server.enrolls.length, 1, code);
    controller.stop();
    t.mock.timers.reset();
  }
});

test('disconnect: stops the tunnel and nothing reconnects until the user connects again', async (t) => {
  const { controller, driver, statuses } = harness(t);
  await controller.start();
  await controller.disconnect();
  assert.deepEqual(statuses, ['connecting', 'connected', 'disconnecting', 'disconnected']);
  assert.equal(driver.running, false);
  const state = controller.getState();
  assert.deepEqual([state.connectedSince, state.rxBytes, state.txBytes, state.lastHandshake, state.assignedIp], [null, 0, 0, null, null]);
  assert.equal(state.autoConnect, true, 'disconnecting does not change the setting');

  driver.calls.length = 0;
  controller.kick();
  await advance(t, 600000);
  assert.deepEqual(driver.calls, []);
  assert.equal(controller.getState().status, 'disconnected');

  await controller.connect();
  assert.equal(controller.getState().status, 'connected');
});

test('disconnect cancels a pending retry', async (t) => {
  const { controller, server } = harness(t);
  server.enrollError = new EnrollError('network');
  await controller.start();
  assert.equal(controller.getState().error.retrying, true);
  await controller.disconnect();
  await advance(t, 300000);
  assert.equal(server.enrolls.length, 1);
  assert.equal(controller.getState().status, 'disconnected');
});

test('disconnect wins over a connection attempt in flight', async (t) => {
  const { controller, driver } = harness(t);
  driver.peerResponds = false;
  const starting = controller.start();
  await advance(t, 3000);
  assert.equal(controller.getState().status, 'connecting');

  await controller.disconnect();
  driver.peerResponds = true;
  await advance(t, 120000);
  await starting;
  assert.equal(controller.getState().status, 'disconnected');
  assert.equal(driver.running, false);
});

test('network change during backoff retries at once', async (t) => {
  const { controller, server } = harness(t);
  server.enrollError = new EnrollError('network');
  await controller.start();
  await advance(t, 5000 + 10000 + 500);
  assert.equal(server.enrolls.length, 3);

  server.enrollError = null;
  controller.kick();
  await flush();
  assert.equal(controller.getState().status, 'connected', 'did not wait out the 20 s backoff');
});

test('without handshake data: liveness comes from received bytes, idle links are probed', async (t) => {
  const { controller, driver, server } = harness(t, { handshakeKnown: false });
  await controller.start();
  assert.equal(controller.getState().status, 'connected');
  assert.equal(controller.getState().lastHandshake, null);

  await advance(t, 300000);
  assert.equal(controller.getState().status, 'connected', 'traffic keeps it alive');
  assert.equal(server.pokes, 0, 'no pokes while bytes arrive');
  assert.equal(server.infos.length, 1, 'and no probes after the one at launch');

  driver.calls.length = 0;
  driver.peerResponds = false;
  await advance(t, 100000);
  assert.ok(server.pokes >= 1, 'a quiet link is poked');
  assert.equal(controller.getState().status, 'connected');

  await advance(t, 85000);
  assert.deepEqual(driver.calls.slice(0, 2), ['down', 'up'], 'silence past the threshold means reconnect');
});

test('unexpected driver failures surface as a generic, retried error', async (t) => {
  const { controller, driver } = harness(t);
  const realUp = driver.up;
  driver.up = async () => { throw new Error('boom'); };
  await controller.start();
  assert.equal(controller.getState().error.code, 'internal');
  assert.equal(controller.getState().error.retrying, true);
  assert.match(controller.getState().error.message, /[А-Яа-я]/);

  driver.up = realUp;
  await advance(t, 5500);
  assert.equal(controller.getState().status, 'connected');
});

// ---- several servers ------------------------------------------------------------

test('auto: probes every server at once and connects to the fastest', async (t) => {
  const h = harness(t, { servers: [A, B, C] });
  h.fleet(A).latency = 300;
  h.fleet(B).latency = 50;
  h.fleet(C).latency = 120;
  await until(t, h.controller.start(), { step: 10 });

  const state = h.controller.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.serverMode, 'auto');
  assert.deepEqual(state.server, { url: B, name: 'Стрекоза b', location: 'Амстердам', endpoint: 'b.example.com:51820' });
  assert.equal(state.assignedIp, '10.66.1.7');
  assert.deepEqual(state.servers, [
    { url: A, name: 'Стрекоза a', location: 'Амстердам', latencyMs: 300, status: 'available' },
    { url: B, name: 'Стрекоза b', location: 'Амстердам', latencyMs: 50, status: 'active' },
    { url: C, name: 'Стрекоза c', location: 'Амстердам', latencyMs: 120, status: 'available' },
  ]);
  assert.deepEqual(h.ups, [B]);
  assert.deepEqual([A, B, C].map((url) => h.fleet(url).enrolls.length), [0, 1, 0], 'only the chosen server is enrolled with');
  // All three were asked at the same moment, not one after another.
  assert.deepEqual([A, B, C].map((url) => h.fleet(url).infos), [[START_TIME], [START_TIME], [START_TIME]]);
  assert.ok(h.driver.config.includes('Endpoint = b.example.com:51820\n'));
});

test('auto: servers that answer equally fast are taken in the order of the list', async (t) => {
  const h = harness(t, { servers: [C, A, B] });
  await h.controller.start();
  assert.equal(h.controller.getState().server.url, C);
});

test('auto: a server that does not complete the handshake in 12 s is put aside and the next fastest is tried', async (t) => {
  const h = harness(t, { servers: [A, B, C] });
  h.fleet(A).latency = 50;
  h.fleet(B).latency = 120;
  h.fleet(C).latency = 300;
  h.fleet(A).peer = false; // HTTPS answers, the tunnel does not
  const starting = h.controller.start();

  await advance(t, 11000);
  assert.equal(h.controller.getState().status, 'connecting');
  assert.equal(h.controller.getState().server.url, A, 'the fastest one first');
  assert.deepEqual(h.ups, [A]);

  await until(t, starting);
  const state = h.controller.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.server.url, B);
  assert.equal(state.error, null);
  const took = Date.now() - START_TIME;
  assert.ok(took >= 12300 && took <= 13000, `300 ms of probing and 12 s on the first server, not ${took} ms`);
  assert.deepEqual(h.ups, [A, B]);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'active', [C]: 'available' });
  // Old tunnel down before the new one comes up: the config is only replaced while the tunnel is down.
  assert.deepEqual(h.driver.calls, ['down', 'down', 'writeConfig', 'up', 'down', 'down', 'writeConfig', 'up']);
  assert.equal(h.fleet(C).enrolls.length, 0);
});

test('auto: servers that fail the probe are skipped - silent, broken, foreign protocol, newer generation', async (t) => {
  const urls = [A, B, C, 'https://d.example.com', 'https://e.example.com', 'https://f.example.com'];
  const h = harness(t, { servers: urls });
  h.fleet(urls[0]).latency = null; // never answers: the 4 s probe deadline
  h.fleet(urls[1]).infoError = new EnrollError('network');
  h.fleet(urls[2]).info = { protocol: undefined, awg: undefined }; // a WireGuard-only server
  h.fleet(urls[3]).info = { awg: 2 }; // a profile generation this client does not know
  h.fleet(urls[4]).info = { protocol: 'wireguard' };
  h.fleet(urls[5]).latency = 900;
  await until(t, h.controller.start(), { step: 100 });

  const state = h.controller.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.server.url, urls[5]);
  assert.equal(Date.now() - START_TIME, 4000, 'waited for the probe deadline, no longer');
  assert.deepEqual(state.servers.map((server) => server.status), ['down', 'down', 'down', 'down', 'down', 'active']);
  assert.deepEqual(state.servers.map((server) => server.latencyMs), [null, null, null, null, null, 900]);
  assert.deepEqual(urls.map((url) => h.fleet(url).enrolls.length), [0, 0, 0, 0, 0, 1], 'never enrolled with a server it cannot use');
  assert.deepEqual(h.ups, [urls[5]]);
});

test('a server without AmneziaWG is never connected to: no enrollment, no tunnel', async (t) => {
  const h = harness(t);
  h.server.info = { protocol: undefined, awg: undefined };
  await h.controller.start();
  const state = h.controller.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.error.code, 'unsupported_server');
  assert.equal(state.error.retrying, false);
  assert.equal(h.server.enrolls.length, 0);
  assert.equal(count(h.driver.calls, 'up'), 0);
});

test('a newer profile generation: "update the app", whether the probe or the enrollment reports it', async (t) => {
  const probe = harness(t, { servers: [A, B] });
  probe.fleet(A).info = { awg: 2 };
  probe.fleet(B).info = { awg: 3 };
  await probe.controller.start();
  let { error } = probe.controller.getState();
  assert.deepEqual([error.code, error.retrying], ['update_required', false]);
  assert.match(error.message, /Обновите приложение/);
  assert.equal(count(probe.driver.calls, 'up'), 0);
  probe.controller.stop();
  t.mock.timers.reset();

  const enroll = harness(t, { servers: [A, B] });
  enroll.fleet(A).enrollError = new EnrollError('update_required');
  enroll.fleet(B).enrollError = new EnrollError('update_required');
  await enroll.controller.start();
  ({ error } = enroll.controller.getState());
  assert.deepEqual([error.code, error.retrying], ['update_required', false]);
  assert.equal(count(enroll.driver.calls, 'up'), 0, 'never connects without the profile');
  await advance(t, 300000);
  assert.deepEqual([enroll.fleet(A).enrolls.length, enroll.fleet(B).enrolls.length], [1, 1], 'not retried');
  enroll.controller.stop();
  t.mock.timers.reset();

  // One outdated answer among usable servers is no reason to stop.
  const mixed = harness(t, { servers: [A, B] });
  mixed.fleet(A).info = { awg: 2 };
  await mixed.controller.start();
  assert.equal(mixed.controller.getState().status, 'connected');
  assert.equal(mixed.controller.getState().server.url, B);
});

test('cooldown: a failed server is left alone for 2 min, twice as long after each further failure, and forgiven on success', async (t) => {
  const h = harness(t, { servers: [A, B] });
  const a = h.fleet(A);
  a.peer = false;
  /** Reconnect by hand and report whether A was tried. */
  const reconnect = async () => {
    await h.controller.disconnect();
    const before = h.ups.length;
    await until(t, h.controller.connect());
    assert.equal(h.controller.getState().status, 'connected');
    return h.ups.slice(before).includes(A);
  };

  await until(t, h.controller.start()); // A fails at 12 s -> 2 min of cooldown
  assert.equal(h.controller.getState().server.url, B);
  const failedAt = Date.now();
  assert.equal(serverStatuses(h.controller)[A], 'down');

  await advance(t, 100000);
  assert.equal(await reconnect(), false, '1 min 52 s after the failure: still put aside');
  // It answered the probe of this reconnect, so the list says so; the cooldown,
  // not the label, is what keeps the automatic choice away from it.
  assert.equal(serverStatuses(h.controller)[A], 'available');
  await advance(t, failedAt + 120000 - Date.now() + 250);
  assert.equal(await reconnect(), true, 'after 2 min it gets another chance (and fails again)');
  const failedAgainAt = Date.now();

  await advance(t, 230000);
  assert.equal(await reconnect(), false, 'second failure in a row: 4 min');
  await advance(t, failedAgainAt + 240000 - Date.now() + 250);
  a.peer = true;
  assert.equal(await reconnect(), true);
  assert.equal(h.controller.getState().server.url, A, 'it works again');
  assert.equal(serverStatuses(h.controller)[A], 'active');

  // The success wiped the record: the next failure costs 2 min again, not 8.
  a.peer = false;
  await h.controller.disconnect();
  await until(t, h.controller.connect());
  assert.equal(h.controller.getState().server.url, B);
  const thirdAt = Date.now();
  await advance(t, 110000);
  assert.equal(await reconnect(), false);
  await advance(t, thirdAt + 120000 - Date.now() + 250);
  assert.equal(await reconnect(), true);
});

test('when every server is in cooldown the cooldowns are ignored', async (t) => {
  const h = harness(t, { servers: [A, B] });
  const [a, b] = [h.fleet(A), h.fleet(B)];
  a.enrollError = new EnrollError('internal');
  b.enrollError = new EnrollError('internal');
  await h.controller.start();
  assert.equal(h.controller.getState().error.code, 'all_servers_down');
  assert.deepEqual([a.enrolls.length, b.enrolls.length], [1, 1]);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'down' });

  // 5 s later, far inside both cooldowns, the whole list is tried again.
  await advance(t, 5000);
  assert.deepEqual([a.enrolls.length, b.enrolls.length], [2, 2]);

  // With one server rested, only that one is tried.
  h.controller.stop();
  t.mock.timers.reset();
  const one = harness(t, { servers: [A, B] });
  one.fleet(A).enrollError = new EnrollError('internal');
  await one.controller.start();
  assert.equal(one.controller.getState().server.url, B);
  await one.controller.disconnect();
  await one.controller.connect();
  assert.equal(one.fleet(A).enrolls.length, 1, 'A is cooling down and B is available');
});

test('all servers down: one error for the whole fleet, the cycle repeats after 5 s doubling to 60 s, then recovers', async (t) => {
  const h = harness(t, { servers: [A, B, C] });
  for (const url of [A, B, C]) h.fleet(url).infoError = new EnrollError('network');
  await h.controller.start();

  const state = h.controller.getState();
  assert.equal(state.status, 'error');
  assert.deepEqual(state.error, { code: 'all_servers_down', message: state.error.message, retrying: true });
  assert.match(state.error.message, /[А-Яа-я]/);
  assert.deepEqual(state.servers.map((server) => server.status), ['down', 'down', 'down']);
  assert.equal(h.driver.running, false);

  await advance(t, 400000);
  const cycles = h.fleet(A).infos;
  assert.deepEqual(cycles.slice(1, 9).map((at, i) => at - cycles[i]), [5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000]);
  assert.deepEqual(h.fleet(B).infos, cycles, 'every cycle asks all servers again');
  assert.equal(h.controller.getState().error.code, 'all_servers_down');

  h.fleet(B).infoError = null;
  await advance(t, 60000);
  assert.equal(h.controller.getState().status, 'connected');
  assert.equal(h.controller.getState().server.url, B);
  assert.equal(h.controller.getState().error, null);
});

test('all servers down for different reasons is still "all servers down"; one shared reason that needs the user is shown as it is', async (t) => {
  const mixed = harness(t, { servers: [A, B] });
  mixed.fleet(A).enrollError = new EnrollError('enroll_key_invalid', { status: 401 });
  mixed.fleet(B).peer = false;
  await until(t, mixed.controller.start());
  assert.deepEqual([mixed.controller.getState().error.code, mixed.controller.getState().error.retrying], ['all_servers_down', true]);
  mixed.controller.stop();
  t.mock.timers.reset();

  const same = harness(t, { servers: [A, B] });
  same.fleet(A).enrollError = new EnrollError('enroll_key_invalid', { status: 401 });
  same.fleet(B).enrollError = new EnrollError('enroll_key_invalid', { status: 401 });
  await same.controller.start();
  assert.deepEqual([same.controller.getState().error.code, same.controller.getState().error.retrying], ['enroll_key_invalid', false]);
  await advance(t, 300000);
  assert.equal(same.fleet(A).enrolls.length, 1);
});

test('a server known only from its cached enrollment is still tried when its HTTPS side is blocked', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.start();
  assert.equal(h.controller.getState().server.url, A);
  await h.controller.disconnect();

  // The API ports of both servers are filtered now; A's tunnel still works.
  h.fleet(A).infoError = new EnrollError('timeout');
  h.fleet(B).infoError = new EnrollError('timeout');
  await h.controller.connect();
  assert.equal(h.controller.getState().status, 'connected');
  assert.equal(h.controller.getState().server.url, A);
  assert.equal(h.fleet(A).enrolls.length, 1, 'through the enrollment it already had');
  assert.equal(h.fleet(B).enrolls.length, 0);
  assert.equal(serverStatuses(h.controller)[A], 'active');
});

test('watchdog, several servers: restart -> re-enroll -> cooldown and fail over; a healthy server is never left', async (t) => {
  const h = harness(t, { servers: [A, B] });
  const [a, b] = [h.fleet(A), h.fleet(B)];
  await h.controller.start();
  assert.equal(h.controller.getState().server.url, A);
  h.driver.calls.length = 0;
  a.peer = false;

  await advance(t, 170000);
  assert.equal(h.controller.getState().status, 'connected', 'still within the staleness threshold');
  assert.deepEqual(h.driver.calls, []);
  assert.deepEqual([a.infos.length, b.infos.length], [1, 1], 'no probing while the connection is fine');

  await advance(t, 15000); // 185 s
  assert.equal(h.controller.getState().status, 'connecting');
  assert.equal(h.controller.getState().server.url, A);
  assert.deepEqual(h.driver.calls, ['down', 'up'], 'first remedy: restart the tunnel on the same server');
  assert.equal(a.enrolls.length, 1);

  await advance(t, 16000); // 201 s
  assert.equal(a.enrolls.length, 2, 'second remedy: enroll with the same server again');
  assert.deepEqual(h.ups, [A, A, A]);
  assert.equal(b.enrolls.length, 0, 'the other server is not touched yet');

  await advance(t, 8000); // 209 s
  const state = h.controller.getState();
  assert.equal(state.status, 'connected', 'third remedy: the next server');
  assert.equal(state.server.url, B);
  assert.equal(state.error, null);
  assert.equal(state.assignedIp, '10.66.1.7');
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'active' });
  assert.deepEqual(h.ups, [A, A, A, B]);
  assert.deepEqual([a.infos.length, b.infos.length], [2, 2], 'probed once more, when the switch was needed');
  // down (restart) up | down, re-enroll, up | down (give up on A) | down, writeConfig, up (B)
  assert.deepEqual(h.driver.calls, ['down', 'up', 'down', 'up', 'down', 'down', 'writeConfig', 'up']);
  assert.deepEqual(h.statuses, ['connecting', 'connected', 'connecting', 'connected']);

  // A comes back and is even faster; the client stays where it works.
  a.peer = true;
  b.latency = 400;
  h.driver.calls.length = 0;
  await advance(t, 30 * 60000);
  assert.equal(h.controller.getState().status, 'connected');
  assert.equal(h.controller.getState().server.url, B);
  assert.deepEqual(h.driver.calls, []);
  assert.deepEqual([a.infos.length, b.infos.length], [2, 2], 'and does not even measure the alternatives');
  assert.equal(h.stored().activeServer, B);
});

test('watchdog: a tunnel that vanished is restarted on the same server, without probing or enrolling', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.start();
  h.driver.calls.length = 0;
  h.driver.running = false;
  await advance(t, 3000);
  assert.equal(h.controller.getState().status, 'connected');
  assert.equal(h.controller.getState().server.url, A);
  assert.deepEqual(h.driver.calls, ['down', 'up']);
  assert.deepEqual([h.fleet(A).infos.length, h.fleet(A).enrolls.length, h.fleet(B).enrolls.length], [1, 1, 0]);
});

test('manual: connects to the chosen server, keeps retrying it and never switches', async (t) => {
  const h = harness(t, { servers: [A, B, C] });
  const [a, b, c] = [h.fleet(A), h.fleet(B), h.fleet(C)];
  await h.controller.start();
  assert.equal(h.controller.getState().server.url, A);
  h.driver.calls.length = 0;

  await h.controller.selectServer(B);
  let state = h.controller.getState();
  assert.deepEqual([state.status, state.serverMode, state.server.url], ['connected', 'manual', B]);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'available', [B]: 'active', [C]: 'available' });
  assert.deepEqual(h.driver.calls.slice(0, 1), ['down'], 'the old tunnel goes down first');
  assert.equal(h.driver.calls.indexOf('writeConfig') < h.driver.calls.indexOf('up'), true);
  assert.deepEqual(h.stored().serverMode, 'manual');
  assert.deepEqual(h.stored().selectedServer, B);
  const probesBefore = [a.infos.length, c.infos.length];

  // The chosen server dies. Ten minutes later the client is still on it.
  b.peer = false;
  const upsBefore = h.ups.length;
  await advance(t, 209000);
  state = h.controller.getState();
  assert.equal(state.status, 'error');
  assert.deepEqual([state.error.code, state.error.retrying], ['no_handshake', true]);
  assert.equal(state.server.url, B);
  await advance(t, 600000);
  state = h.controller.getState();
  assert.ok(['error', 'connecting'].includes(state.status), state.status);
  assert.deepEqual([state.serverMode, state.server.url], ['manual', B]);
  assert.ok(h.ups.length > upsBefore + 6, 'it kept trying');
  assert.deepEqual([...new Set(h.ups.slice(upsBefore))], [B], 'only ever the chosen server');
  assert.deepEqual([a.enrolls.length, c.enrolls.length], [1, 0]);
  assert.deepEqual([a.infos.length, c.infos.length], probesBefore, 'the others are not even probed');

  // It comes back: the next retry connects.
  b.peer = true;
  await advance(t, 90000);
  state = h.controller.getState();
  assert.deepEqual([state.status, state.server.url, state.error], ['connected', B, null]);
});

test('manual: the choice survives a restart of the app', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.start();
  await h.controller.selectServer(B);
  h.controller.stop();
  await h.driver.down();

  const second = h.restart();
  await second.controller.start();
  const state = second.controller.getState();
  assert.deepEqual([state.status, state.serverMode, state.server.url], ['connected', 'manual', B]);
  assert.equal(h.fleet(B).enrolls.length, 1, 'with the enrollment it already had');
});

test('selecting "auto" while connected only clears the pin; while failing it starts a full cycle at once', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.start();
  await h.controller.selectServer(B);
  h.driver.calls.length = 0;
  const probes = h.fleet(A).infos.length;

  await h.controller.selectServer(null);
  let state = h.controller.getState();
  assert.deepEqual([state.status, state.serverMode, state.server.url], ['connected', 'auto', B]);
  assert.deepEqual(h.driver.calls, [], 'no reconnect');
  assert.equal(h.fleet(A).infos.length, probes, 'no probing either');
  assert.equal(h.stored().serverMode, 'auto');
  assert.equal(h.stored().selectedServer, null);

  // Pinned to a dead server and stuck in "error": giving the choice back helps immediately.
  await h.controller.selectServer(B);
  h.fleet(B).peer = false;
  await advance(t, 209000);
  assert.equal(h.controller.getState().status, 'error');
  await h.controller.selectServer(null);
  state = h.controller.getState();
  assert.deepEqual([state.status, state.serverMode, state.server.url], ['connected', 'auto', A]);
});

test('selectServer: an unknown address is refused at once; choosing while disconnected does not connect', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.start();
  assert.throws(() => h.controller.selectServer('https://elsewhere.example.com'), /[А-Яа-я]/);
  assert.throws(() => h.controller.selectServer('auto'));
  assert.equal(h.controller.getState().serverMode, 'auto');

  await h.controller.disconnect();
  h.driver.calls.length = 0;
  await h.controller.selectServer(B);
  let state = h.controller.getState();
  assert.deepEqual([state.status, state.serverMode, state.server.url], ['disconnected', 'manual', B]);
  assert.deepEqual(h.driver.calls, []);
  await h.controller.connect();
  state = h.controller.getState();
  assert.deepEqual([state.status, state.server.url], ['connected', B]);
});

test('selecting the server already in use changes the mode and nothing else', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.start();
  h.driver.calls.length = 0;
  await h.controller.selectServer(A);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().serverMode], ['connected', 'manual']);
  assert.deepEqual(h.driver.calls, []);
});

test('enroll 429 with Retry-After: the server is put aside for exactly that long and the next one is used', async (t) => {
  const h = harness(t, { servers: [A, B] });
  const a = h.fleet(A);
  a.enrollError = new EnrollError('rate_limited', { retryAfterMs: 300000, status: 429 });
  await h.controller.start();
  assert.equal(h.controller.getState().status, 'connected');
  assert.equal(h.controller.getState().server.url, B, 'moved on at once');
  assert.equal(Date.now(), START_TIME);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'active' });

  const reconnect = async () => {
    await h.controller.disconnect();
    await h.controller.connect();
    return a.enrolls.length;
  };
  await advance(t, 290000);
  assert.equal(await reconnect(), 1, 'after 4 min 50 s (well past the usual 2 min) it is still left alone');
  await advance(t, 11000);
  assert.equal(await reconnect(), 2, 'after the 5 min it asked for, it is tried again');
});

test('enroll 401 while an enrollment is cached: the cached config stays in use', async (t) => {
  const h = harness(t);
  await h.controller.start();
  const config = h.driver.config;
  // The invite key was revoked. The tunnel goes quiet; a new enrollment is refused.
  h.server.enrollError = new EnrollError('enroll_key_invalid', { status: 401 });
  h.driver.peerResponds = false;

  await advance(t, 209000);
  let state = h.controller.getState();
  assert.equal(h.server.enrolls.length, 2, 'it did ask');
  assert.equal(state.status, 'error');
  assert.deepEqual([state.error.code, state.error.retrying], ['no_handshake', true], 'a connection problem, not "your key is wrong"');
  assert.deepEqual(Object.keys(h.stored().enrollments), [SERVER_URL], 'the enrollment is kept');
  assert.equal(h.driver.config, config);

  // The peer the server issued earlier is still valid: once it answers, the old config works.
  h.driver.peerResponds = true;
  await advance(t, 6000);
  state = h.controller.getState();
  assert.deepEqual([state.status, state.error, state.assignedIp], ['connected', null, '10.66.0.7']);
  assert.equal(h.driver.config, config);
});

test('enroll 401 without a cached enrollment needs the user', async (t) => {
  const h = harness(t);
  h.server.enrollError = new EnrollError('enroll_key_invalid', { status: 401 });
  await h.controller.start();
  assert.deepEqual([h.controller.getState().error.code, h.controller.getState().error.retrying], ['enroll_key_invalid', false]);
  assert.equal(count(h.driver.calls, 'up'), 0);
});

test('key pins: a server presenting another key is refused; with all of them refused nothing is retried', async (t) => {
  const pinned = { serverUrls: [A, B], serverPublicKeys: [serverKeys.publicKey] };
  const one = harness(t, { servers: [A, B], buildConfig: pinned });
  one.fleet(A).publicKey = generateKeyPair().publicKey;
  await one.controller.start();
  assert.equal(one.controller.getState().server.url, B);
  assert.equal(one.fleet(A).enrolls.length, 0, 'the mismatch shows in the probe already');
  assert.equal(serverStatuses(one.controller)[A], 'down');
  one.controller.stop();
  t.mock.timers.reset();

  const all = harness(t, { servers: [A, B], buildConfig: pinned });
  all.fleet(A).publicKey = generateKeyPair().publicKey;
  all.fleet(B).publicKey = generateKeyPair().publicKey;
  await all.controller.start();
  assert.deepEqual([all.controller.getState().error.code, all.controller.getState().error.retrying], ['pin_mismatch', false]);
  assert.equal(count(all.driver.calls, 'up'), 0);
  await advance(t, 300000);
  assert.equal(all.fleet(A).infos.length, 1);
});

test('key pins: an enrollment stored for a key that is no longer pinned is dropped', async (t) => {
  const h = harness(t, { servers: [A] });
  await h.controller.start();
  h.controller.stop();
  await h.driver.down();
  h.driver.calls.length = 0;
  // The next build pins another key.
  const second = h.restart({ buildConfig: { serverUrls: [A], serverPublicKeys: [generateKeyPair().publicKey] } });
  await second.controller.start();
  assert.equal(second.controller.getState().error.code, 'pin_mismatch');
  assert.deepEqual(h.stored().enrollments, {});
  assert.equal(count(h.driver.calls, 'up'), 0);
});

// ---- learned servers --------------------------------------------------------------

test('learned servers: advertised by a known server over HTTPS, kept across restarts, used for fail-over', async (t) => {
  const h = harness(t, { servers: [A] });
  h.fleet(A).info = { servers: [B, 'http://plain.example.com', A, 'https://b.example.com/', 'not a url'] };
  await h.controller.start();
  let state = h.controller.getState();
  assert.equal(state.server.url, A);
  assert.deepEqual(state.servers.map((server) => [server.url, server.status]), [[A, 'active'], [B, 'available']], 'https only, each once');
  assert.deepEqual(h.stored().learnedServers, [B]);
  assert.equal(h.fleet(B).infos.length, 1, 'a newly learned server is measured in the same round');
  assert.equal('http://plain.example.com' in serverStatuses(h.controller), false);

  // Next launch: the baked-in server is gone; the learned one carries the client.
  h.controller.stop();
  await h.driver.down();
  h.fleet(A).infoError = new EnrollError('network');
  h.fleet(A).peer = false;
  const second = h.restart();
  await until(t, second.controller.start());
  state = second.controller.getState();
  assert.deepEqual([state.status, state.server.url], ['connected', B]);
  assert.deepEqual(serverStatuses(second.controller), { [A]: 'down', [B]: 'active' });
  assert.deepEqual(h.stored().learnedServers, [B], 'a list that could not be refreshed stays as it was');
});

test('learned servers: what a server reached over plain http advertises is ignored', async (t) => {
  const h = harness(t, { servers: [], buildConfig: {} });
  await h.controller.start();
  h.fleet('http://10.0.0.5:8080').info = { servers: [B, C] };
  await h.controller.setServer('http://10.0.0.5:8080', null);
  assert.equal(h.controller.getState().status, 'connected');
  assert.deepEqual(h.controller.getState().servers.map((server) => server.url), ['http://10.0.0.5:8080']);
  assert.deepEqual(h.stored().learnedServers, []);
});

test('learned servers: a server the user entered over https may bring its fleet along', async (t) => {
  const h = harness(t, { servers: [], buildConfig: {} });
  await h.controller.start();
  h.fleet(A).info = { servers: [B] };
  await h.controller.setServer(A, 'INVITE');
  assert.deepEqual(h.controller.getState().servers.map((server) => server.url), [A, B]);
  assert.equal(h.clients.filter((client) => client.serverUrl === B).every((client) => client.enrollKey === 'INVITE'), true, 'same fleet, same invite key');
});

test('learned servers: the client never knows more than 16 servers', async (t) => {
  const h = harness(t, { servers: [A, B] });
  h.fleet(A).info = { servers: Array.from({ length: 30 }, (_, i) => `https://s${i}.example.com`) };
  h.fleet(B).info = { servers: Array.from({ length: 30 }, (_, i) => `https://z${i}.example.com`) };
  await h.controller.start();
  const urls = h.controller.getState().servers.map((server) => server.url);
  assert.equal(urls.length, 16);
  assert.deepEqual(urls.slice(0, 3), [A, B, 'https://s0.example.com']);
  assert.equal(h.stored().learnedServers.length, 14);
});

test('learned servers: held to the same key pins as the baked-in ones', async (t) => {
  const h = harness(t, { servers: [A], buildConfig: { serverUrls: [A], serverPublicKeys: [serverKeys.publicKey] } });
  h.fleet(A).info = { servers: [B] };
  h.fleet(A).peer = false;
  h.fleet(B).publicKey = generateKeyPair().publicKey; // somebody else's server
  await until(t, h.controller.start());
  const state = h.controller.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.error.code, 'all_servers_down');
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'down' });
  assert.equal(h.fleet(B).enrolls.length, 0);
  assert.deepEqual(h.ups, [A], 'no tunnel was ever started towards it');
});

test('learned servers: one that is no longer advertised is forgotten, unless it is the one in use', async (t) => {
  const h = harness(t, { servers: [A] });
  h.fleet(A).info = { servers: [B, C] };
  await h.controller.start();
  assert.deepEqual(h.controller.getState().servers.map((server) => server.url), [A, B, C]);

  // B is merely not named any more, but still answers: no reason to drop it.
  h.fleet(A).info = { servers: [C] };
  await h.controller.refreshServers();
  assert.deepEqual(h.controller.getState().servers.map((server) => server.url), [A, B, C]);
  // Retired: silent, and nobody names it.
  h.fleet(B).infoError = new EnrollError('network');
  await h.controller.refreshServers();
  assert.deepEqual(h.controller.getState().servers.map((server) => server.url), [A, C]);
  assert.deepEqual(h.stored().learnedServers, [C]);

  // Connected through C when it stops being advertised: it stays until the client moves on.
  await h.controller.selectServer(C);
  assert.equal(h.controller.getState().server.url, C);
  h.fleet(A).info = { servers: [] };
  h.fleet(C).infoError = new EnrollError('network'); // its API is gone, its tunnel still carries us
  await h.controller.refreshServers();
  assert.deepEqual(h.controller.getState().servers.map((server) => server.url), [A, C]);
  assert.equal(h.controller.getState().status, 'connected');
  assert.equal(h.controller.getState().server.url, C);
});

test('refreshServers: measures every server again for the list and never switches', async (t) => {
  const h = harness(t, { servers: [A, B, C] });
  h.fleet(B).latency = 80;
  h.fleet(C).infoError = new EnrollError('network');
  await until(t, h.controller.start(), { step: 10 });
  assert.equal(h.controller.getState().server.url, A);
  assert.deepEqual(h.controller.getState().servers.map((server) => [server.latencyMs, server.status]), [[0, 'active'], [80, 'available'], [null, 'down']]);
  h.driver.calls.length = 0;

  h.fleet(A).latency = 200;
  h.fleet(B).latency = 20;
  h.fleet(C).infoError = null;
  h.fleet(C).latency = 40;
  const seen = [];
  h.controller.onState((state) => seen.push(state.servers.map((server) => server.latencyMs)));
  await until(t, h.controller.refreshServers(), { step: 10 });
  const state = h.controller.getState();
  assert.deepEqual(state.servers.map((server) => server.latencyMs), [200, 20, 40]);
  assert.deepEqual(seen.at(-1), [200, 20, 40], 'the new list is pushed to the UI');
  assert.deepEqual([state.status, state.server.url], ['connected', A], 'a faster server is no reason to leave a working one');
  assert.deepEqual(h.driver.calls, []);
  // C failed moments ago and has answered since: the list shows what the new check found.
  assert.deepEqual(state.servers.map((server) => server.status), ['active', 'available', 'available']);
});

test('a user-initiated disconnect sticks through everything that would otherwise reconnect', async (t) => {
  const h = harness(t, { servers: [A, B] });
  h.fleet(A).peer = false;
  h.fleet(B).peer = false;
  const starting = h.controller.start();
  await advance(t, 15000); // in the middle of failing over from A to B
  assert.equal(h.controller.getState().status, 'connecting');
  await h.controller.disconnect();
  await until(t, starting);
  h.fleet(A).peer = true;
  h.fleet(B).peer = true;
  h.driver.calls.length = 0;
  h.controller.kick();
  await h.controller.refreshServers();
  await h.controller.selectServer(B);
  await h.controller.selectServer(null);
  await advance(t, 600000);
  assert.equal(h.controller.getState().status, 'disconnected');
  assert.deepEqual(h.driver.calls, []);
  assert.equal(h.driver.running, false);
});
