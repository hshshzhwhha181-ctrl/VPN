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
    /** When a DNS poke was sent into the tunnel to this server, and how often its API was asked through it. */
    pokes: [],
    asks: 0,
    onEnrollRequest: null,
    onEnroll: null,
  };
}

/**
 * A controller wired to the mock driver, a temp store and a scripted fleet.
 * The mock tunnel "handshakes" when the server named by the installed config
 * has `peer: true` (and the driver's own `peerResponds` knob is on).
 * `h.server` is the first server; `h.fleet(url)` any other.
 *
 * `h.net` is the machine's own network:
 *   up          is there an interface with an address
 *   reach       does anything beyond it answer (false: the line is dead, or a login page is in the way)
 *   dnsAnswers  does the DNS server the poke is addressed to answer
 *   pokeSent    is the poke routed into the tunnel
 *   apiInside   can the server's API be reached through its own tunnel
 *   sites       what the sites say that are asked when no server answers
 *   type        what kind of network it is
 *   roundTrip   of the live ping, through the tunnel; null = no answer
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
  const net = {
    up: true,
    reach: true,
    dnsAnswers: true,
    pokeSent: true,
    apiInside: true,
    sites: 'internet',
    siteChecks: [],
    type: null,
    roundTrip: 7,
    pings: [],
    get works() { return net.up && net.reach; },
    /** The cable is pulled / the Wi-Fi is gone (or back). */
    plug(up) {
      net.up = up;
      driver.canSend = up;
    },
  };
  const serverOf = (config) => [...known.values()].find((server) => config.includes(`Endpoint = ${server.endpoint}\n`));

  const driver = createMockDriver({
    installed,
    handshakeKnown,
    peerCheck: (config) => net.works && driver.peerResponds && (serverOf(config)?.peer ?? false),
  });
  const responds = () => driver.running && net.works && driver.peerResponds && (serverOf(driver.config)?.peer ?? false);
  /** Bytes on the tunnel device, plus what the engine makes of them on the wire. */
  const transfer = (direction, inner, outer) => {
    const { counters } = driver;
    counters[direction] += inner;
    if (direction === 'rx') counters.peerRx += outer;
    else if (driver.canSend) counters.peerTx += outer;
  };
  const pokeTunnel = async ({ targets, tunnelAddresses, onAnswer }) => {
    const server = serverOf(driver.config);
    assert.deepEqual([...targets].sort(), dnsOf(driver.config).sort());
    assert.deepEqual(tunnelAddresses, [server.address.split('/')[0], 'fd66:6666:6666::7']);
    if (!net.pokeSent || !driver.running) return false;
    server.pokes.push(Date.now());
    transfer('tx', 45, 92);
    if (net.dnsAnswers && responds()) {
      transfer('rx', 120, 172);
      onAnswer();
    }
    // With no DNS answer, a living server acknowledges the data after 10 s with a keepalive.
    else setTimeout(() => { if (responds()) transfer('rx', 0, 44); }, 10000);
    return true;
  };
  /** The direct way to a server; the tunnel takes all traffic, so it is closed while that is up. */
  const pingServer = async ({ url, avoid, onSample }) => {
    assert.ok(Array.isArray(avoid));
    const { latency } = fleet(url);
    if (driver.running || !net.works || latency === null) return null;
    onSample(latency);
    return latency;
  };
  const pingTunnel = async ({ target, tunnelAddresses }) => {
    assert.equal(target, dnsOf(driver.config)[0]);
    assert.deepEqual(tunnelAddresses, [serverOf(driver.config).address.split('/')[0], 'fd66:6666:6666::7']);
    net.pings.push(Date.now());
    transfer('tx', 60, 108);
    if (!responds()) await sleep(3000);
    if (!responds() || net.roundTrip === null) return null;
    transfer('rx', 60, 108);
    return net.roundTrip;
  };
  const checkSites = async () => {
    net.siteChecks.push(Date.now());
    assert.equal(driver.running, false, 'outside the tunnel');
    return net.works ? net.sites : 'offline';
  };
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
        if (!net.works) throw new EnrollError('network');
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
        // A request through the tunnel is told apart from a probe by its timeout.
        if (options.timeoutMs === 5000) {
          assert.deepEqual(options.from, [server.address.split('/')[0], 'fd66:6666:6666::7']);
          server.asks += 1;
          transfer('tx', 600, 900);
          if (!responds() || !net.apiInside) throw new EnrollError('timeout');
          transfer('rx', 3000, 3300);
          return {};
        }
        server.infos.push(Date.now());
        if (!net.works) throw net.up ? new EnrollError('timeout') : new EnrollError('network');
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
      hasNetwork: () => net.up,
      networkType: () => net.type,
      pokeTunnel,
      pingServer,
      pingTunnel,
      checkSites,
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
  return { ...make(), driver, net, ups, clients, fleet, server: fleet(servers[0] ?? SERVER_URL), dir, restart: make, stored: () => createStore({ dir }).load() };
}

/** The resolvers in a rendered config. */
const dnsOf = (config) => /^DNS = (.*)$/m.exec(config)[1].split(', ');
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
    pingMs: null,
    pingAt: null,
    testing: false,
    server: { url: SERVER_URL, name: 'Стрекоза vpn', location: 'Амстердам', endpoint: 'vpn.example.com:51820' },
    servers: [{ url: SERVER_URL, name: 'Стрекоза vpn', location: 'Амстердам', latencyMs: 0, status: 'active', latencyAt: START_TIME }],
    serverMode: 'auto',
    step: null,
    assignedIp: '10.66.0.7',
    networkType: null,
    features: ['adblock'],
    adblock: false,
    bypassApps: null,
    bypassRoute: false,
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
  assert.equal(second.controller.getState().servers[0].latencyMs, 7, 'by the way through its tunnel');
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

test('watchdog, one server: answers stop -> one poke, restart after half a minute, re-enroll, then back off', async (t) => {
  const { controller, driver, server } = harness(t);
  await controller.start();
  assert.equal(server.pokes.length, 1, 'does the DNS server answer? good to know for later');
  await advance(t, 2000);
  driver.calls.length = 0;
  server.pokes.length = 0;
  driver.peerResponds = false;

  await advance(t, 9750);
  assert.deepEqual(server.pokes, [], 'ten seconds of silence are nothing special');
  await advance(t, 20250); // 30 s
  assert.equal(server.pokes.length, 1, 'one packet for proof');
  assert.equal(controller.getState().status, 'connected', 'and time for the answer');
  assert.deepEqual(driver.calls, []);

  await advance(t, 1500); // 31.5 s: 10 s of silence and the 21 s trial are over
  assert.equal(controller.getState().status, 'connecting');
  assert.deepEqual(driver.calls, ['down', 'up'], 'its API answers, so the first remedy is to restart the tunnel');
  assert.equal(server.infos.length, 2, 'which was asked while the tunnel was down');
  assert.equal(server.enrolls.length, 1);

  await advance(t, 6000); // 37.5 s: the restarted tunnel had its 6 s
  assert.equal(server.enrolls.length, 2, 'second remedy: enroll again');
  assert.equal(count(driver.calls, 'up'), 2);

  await advance(t, 6000); // 43.5 s: the re-enrolled tunnel had its 6 s as well
  const state = controller.getState();
  assert.equal(state.status, 'error');
  assert.deepEqual(state.error, { code: 'no_handshake', message: state.error.message, retrying: true });
  assert.match(state.error.message, /[А-Яа-я]/);
  assert.equal(driver.running, false, 'a dead full tunnel is not left up');
  assert.equal(state.connectedSince, null);
  assert.deepEqual(serverStatuses(controller), { [SERVER_URL]: 'down' });

  driver.peerResponds = true;
  await advance(t, 5000);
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
  await advance(t, 2000);
  driver.peerResponds = false;
  server.address = '10.66.0.42/32';
  server.onEnroll = () => { driver.peerResponds = true; };

  await advance(t, 38000);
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

test('without the engine\'s own numbers: an idle link is judged by answers from inside the tunnel', async (t) => {
  const { controller, driver, server, net } = harness(t, { handshakeKnown: false });
  await controller.start();
  assert.equal(controller.getState().status, 'connected');
  assert.equal(controller.getState().lastHandshake, null);

  server.pokes.length = 0;
  await advance(t, 300000);
  assert.equal(controller.getState().status, 'connected', 'traffic keeps it alive');
  assert.deepEqual([server.pokes.length, server.asks], [0, 0], 'no pokes while bytes arrive');
  assert.equal(server.infos.length, 1, 'and no probes after the one at launch');

  // Idle, and the DNS server does not answer. The keepalives of the living
  // server cannot be seen here, so its API is asked through the tunnel too.
  driver.traffic = false;
  net.dnsAnswers = false;
  driver.calls.length = 0;
  await advance(t, 300000);
  assert.equal(controller.getState().status, 'connected');
  assert.deepEqual(driver.calls, []);
  assert.ok(server.pokes.length >= 4 && server.pokes.length <= 6, `about once a minute, not ${server.pokes.length} times in 5 min`);
  assert.equal(server.asks, server.pokes.length);

  driver.peerResponds = false;
  await advance(t, 60000 + 22000);
  assert.deepEqual(driver.calls.slice(0, 2), ['down', 'up'], 'neither answers: reconnect');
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
    { url: A, name: 'Стрекоза a', location: 'Амстердам', latencyMs: 300, status: 'available', latencyAt: START_TIME + 300 },
    { url: B, name: 'Стрекоза b', location: 'Амстердам', latencyMs: 50, status: 'active', latencyAt: START_TIME + 50 },
    { url: C, name: 'Стрекоза c', location: 'Амстердам', latencyMs: 120, status: 'available', latencyAt: START_TIME + 120 },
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

test('watchdog, several servers, only the tunnel is dead: restart -> re-enroll -> cooldown and fail over; a healthy server is never left', async (t) => {
  const h = harness(t, { servers: [A, B] });
  const [a, b] = [h.fleet(A), h.fleet(B)];
  await h.controller.start();
  assert.equal(h.controller.getState().server.url, A);
  await advance(t, 2000);
  h.driver.calls.length = 0;
  a.peer = false; // e.g. its UDP port is filtered; its API answers

  await advance(t, 30000);
  assert.equal(h.controller.getState().status, 'connected');
  assert.deepEqual(h.driver.calls, []);
  assert.deepEqual([a.infos.length, b.infos.length], [1, 1], 'no probing before the verdict');

  await advance(t, 2000); // 32 s
  assert.equal(h.controller.getState().status, 'connecting');
  assert.equal(h.controller.getState().server.url, A);
  assert.deepEqual(h.driver.calls, ['down', 'up'], 'first remedy: restart the tunnel on the same server');
  assert.deepEqual([a.infos.length, b.infos.length], [2, 2], 'after asking all of them once');
  assert.equal(a.enrolls.length, 1);

  await advance(t, 6000); // 38 s
  assert.equal(a.enrolls.length, 2, 'second remedy: enroll with the same server again');
  assert.deepEqual(h.ups, [A, A, A]);
  assert.equal(b.enrolls.length, 0, 'the other server is not touched yet');

  await advance(t, 6000); // 44 s
  const state = h.controller.getState();
  assert.equal(state.status, 'connected', 'third remedy: the next server');
  assert.equal(state.server.url, B);
  assert.equal(state.error, null);
  assert.equal(state.assignedIp, '10.66.1.7');
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'active' });
  assert.deepEqual(h.ups, [A, A, A, B]);
  assert.deepEqual([a.infos.length, b.infos.length], [2, 2], 'measured once for the whole recovery');
  // down, probe, up | down, re-enroll, up | down (give up on A) | down, writeConfig, up (B)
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
  await advance(t, 46000);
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
  await advance(t, 46000);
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

  await advance(t, 40000);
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

test('places: known from the build before a server answers, then in its own words', async (t) => {
  const h = harness(t, { servers: [A], buildConfig: { serverUrls: [A], serverLocations: { [A]: 'Рига' } } });
  const place = () => [h.controller.getState().server.location, h.controller.getState().servers[0]?.location];
  assert.deepEqual(place(), ['Рига', 'Рига']);
  await h.controller.start();
  assert.deepEqual(place(), ['Амстердам', 'Амстердам']);
});

test('places: a server that does not say where it is keeps the one from the build', async (t) => {
  const h = harness(t, { servers: [A], buildConfig: { serverUrls: [A], serverLocations: { [A]: 'Рига' } } });
  h.server.location = '';
  await h.controller.start();
  const { status, server, servers } = h.controller.getState();
  assert.deepEqual([status, server.location, servers[0].location], ['connected', 'Рига', 'Рига']);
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

// ---- quick detection of a dead path ------------------------------------------------

/** The machine is suspended: the clock moves on, timers do not run. */
function sleepFor(t, ms) {
  t.mock.timers.setTime(Date.now() + ms);
}

/** Two servers, connected through the first one two seconds ago, with the records of the launch wiped. */
async function connectedPair(t, options = {}) {
  const h = harness(t, { servers: [A, B], ...options });
  await h.controller.start();
  assert.equal(h.controller.getState().server.url, A);
  await advance(t, 2000);
  h.driver.calls.length = 0;
  h.ups.length = 0;
  h.statuses.splice(0, h.statuses.length - 1); // leaves ['connected']
  h.fleet(A).pokes.length = 0;
  return { ...h, a: h.fleet(A), b: h.fleet(B) };
}

/** Everything about this server is gone: tunnel, API. */
function kill(server) {
  server.peer = false;
  server.latency = null; // connections to it hang until they time out
  server.enrollError = new EnrollError('timeout');
}

const assertUntouched = (h) => {
  assert.deepEqual(h.driver.calls, [], 'the tunnel was neither restarted nor reconfigured');
  assert.deepEqual(h.statuses, ['connected'], 'and the status never changed');
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A]);
};

test('dead server, another one alive: moves on at once, without a restart or an enrollment on the dead one', async (t) => {
  const h = await connectedPair(t);
  kill(h.a);
  await advance(t, 31000);
  assert.equal(h.controller.getState().status, 'connecting', 'found dead after 31 s');
  await advance(t, 4250); // the unanswered probe
  const state = h.controller.getState();
  assert.deepEqual([state.status, state.server.url], ['connected', B], 'on the next server 35 s after the last answer');
  assert.deepEqual(h.ups, [B], 'no second try on the dead one');
  assert.equal(h.a.enrolls.length, 1);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'active' });
});

test('only the way to the server is cut: its own handshake attempts are not taken for answers', async (t) => {
  const h = await connectedPair(t);
  h.a.peer = false;
  // The server keeps knocking every 5 s for 90 s, as its engine does.
  for (let i = 0; i < 18; i += 1) setTimeout(() => { h.driver.counters.peerRx += 148; }, 15000 + i * 5000);
  await advance(t, 31500);
  assert.equal(h.controller.getState().status, 'connecting');
  await advance(t, 6500);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
  assert.deepEqual(h.ups, [A, B], 'one restart');
  assert.equal(h.a.enrolls.length, 1, 'no second enrollment: a server that still sends has not forgotten the peer');
});

/** Data that the server passes on; `ms` from now each. */
function dataArrives(h, times) {
  for (const ms of times) {
    setTimeout(() => {
      h.driver.counters.rx += 1380;
      h.driver.counters.peerRx += 1412;
    }, ms);
  }
}

test('only the way to the server is cut while downloads run: data that keeps coming in is not proof', async (t) => {
  const h = await connectedPair(t);
  h.a.peer = false;
  // Hosts on the internet repeat what was not acknowledged, less and less often.
  dataArrives(h, [200, 600, 1400, 3000, 6200, 12600, 25400, 51000, 102000]);
  for (let i = 0; i < 18; i += 1) setTimeout(() => { h.driver.counters.peerRx += 148; }, 15000 + i * 5000);
  await advance(t, 40000);
  assert.equal(h.controller.getState().status, 'connected');
  assert.ok(h.a.pokes.length > 5, 'asks more often when the usual answer does not come');
  assert.ok(h.a.asks > 0, 'and asks the API through the tunnel');
  await advance(t, 14000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
});

test('the DNS server stops answering while data still comes in now and then: the API is the witness', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  h.net.dnsAnswers = false;
  dataArrives(h, Array.from({ length: 60 }, (_, i) => 13000 * (i + 1)));
  await advance(t, 13 * 60000, 500);
  assertUntouched(h);
  assert.ok(h.a.asks > 0);
});

test('no witness at all any more, but the server lives: one restart at the most', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  h.net.dnsAnswers = false;
  h.net.apiInside = false;
  dataArrives(h, Array.from({ length: 60 }, (_, i) => 13000 * (i + 1)));
  await advance(t, 20 * 60000, 500);
  assert.deepEqual(h.ups, [A], 'on the new tunnel the DNS server is known to be silent');
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A]);
});

test('the user starts using an idle tunnel whose server is dead: noticed from that traffic, not at the next idle check', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  await advance(t, 70000);
  assert.equal(h.a.pokes.length, 1, 'the idle check a minute after connecting');
  kill(h.a);
  await advance(t, 15000);
  assert.equal(h.a.pokes.length, 1);
  h.driver.traffic = true;
  await advance(t, 2250);
  assert.equal(h.a.pokes.length, 2, 'data leaves and nothing has come back for long: checked at once');
  await advance(t, 25000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
});

test('an idle tunnel to a dead server is found out by the idle check alone', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  await advance(t, 62000);
  kill(h.a);
  await advance(t, 60000 + 21000 + 6000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
});

for (const dnsAnswers of [true, false]) {
  test(`a healthy idle tunnel is left alone for an hour (${dnsAnswers ? 'the DNS server answers' : 'the DNS server never answers'})`, async (t) => {
    const h = await connectedPair(t);
    h.driver.traffic = false;
    h.net.dnsAnswers = dnsAnswers;
    await advance(t, 60 * 60000, 500);
    assertUntouched(h);
    assert.deepEqual([h.a.infos.length, h.b.infos.length], [1, 1], 'nobody is probed');
    const gaps = h.a.pokes.slice(1).map((at, i) => at - h.a.pokes[i]);
    assert.ok(gaps.every((gap) => gap >= 60000), `at most one packet a minute, got gaps of ${Math.min(...gaps)} ms`);
    assert.ok(gaps.every((gap) => gap <= 63000), 'and no less, or a dead server would go unnoticed');
  });
}

test('traffic that nobody answers (one-way, silent DNS server) is no reason to leave a living server', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  h.net.dnsAnswers = false;
  for (let i = 0; i < 300; i += 1) {
    h.driver.counters.tx += 1200;
    h.driver.counters.peerTx += 1300;
    await advance(t, 2000, 500);
  }
  assertUntouched(h);
});

test('a poke that would leave outside the tunnel proves nothing', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  h.net.pokeSent = false;
  await advance(t, 10 * 60000, 500);
  assertUntouched(h);
  assert.deepEqual(h.a.pokes, []);
});

test('no network at all: waits on the same server, however long it takes, and goes on when it is back', async (t) => {
  const h = await connectedPair(t);
  h.net.plug(false);
  await advance(t, 9000);
  assert.deepEqual(h.statuses, ['connected'], 'a short gap goes unnoticed');
  await advance(t, 5000);
  assert.deepEqual(h.statuses, ['connected', 'connecting'], 'then the state says what is the case');
  assert.equal(h.controller.getState().server.url, A);
  await advance(t, 60 * 60000, 1000);
  assert.deepEqual(h.driver.calls, [], 'the tunnel stays as it is');
  assert.equal(h.controller.getState().status, 'connecting');
  assert.deepEqual([h.a.infos.length, h.b.infos.length], [1, 1]);

  h.b.latency = 0;
  h.a.latency = 300; // the other one looks better now, which is no reason to change
  h.net.plug(true);
  await advance(t, 4000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A]);
  assert.deepEqual(h.driver.calls, []);
  assert.deepEqual(h.statuses, ['connected', 'connecting', 'connected']);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'active', [B]: 'available' }, 'nobody was put aside');
});

test('no network: the user can disconnect or choose another server meanwhile', async (t) => {
  const h = await connectedPair(t);
  h.net.plug(false);
  await advance(t, 15000);
  assert.equal(h.controller.getState().status, 'connecting');
  await h.controller.disconnect();
  h.net.plug(true);
  await advance(t, 60000);
  assert.equal(h.controller.getState().status, 'disconnected');

  await h.controller.connect();
  h.net.plug(false);
  await advance(t, 15000);
  h.net.plug(true);
  await h.controller.selectServer(B);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
});

test('nobody can be reached although there is an interface: nobody is blamed, the client returns to the same server', async (t) => {
  const h = await connectedPair(t);
  h.net.reach = false; // e.g. the router lost its line
  await advance(t, 31000 + 7000);
  let state = h.controller.getState();
  assert.equal(state.status, 'error');
  assert.deepEqual([state.error.code, state.error.retrying], ['offline', true]);
  assert.equal(h.driver.running, false, 'not left up: this may also be a login page the user has to get to');
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'down', [B]: 'down' });

  await advance(t, 60000);
  assert.deepEqual([...new Set(h.ups)], [A], 'only the server that was in use is tried');

  h.a.latency = 300;
  h.net.reach = true;
  await advance(t, 61000);
  state = h.controller.getState();
  assert.deepEqual([state.status, state.server.url], ['connected', A], 'although the other one answers faster');
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'active', [B]: 'available' });
  // Neither was put aside: with A gone, B is used at once.
  await h.controller.disconnect();
  h.a.peer = false;
  h.a.infoError = new EnrollError('network');
  await until(t, h.controller.connect());
  assert.equal(h.controller.getState().server.url, B);
});

test('no API answers for minutes: other servers with a known tunnel config are tried as well', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.start();
  await h.controller.selectServer(B); // enrolls there
  await h.controller.selectServer(null);
  await h.controller.selectServer(A);
  await h.controller.selectServer(null);
  h.ups.length = 0;
  // Every API is blocked and A's tunnel is dead; B's tunnel would work.
  h.fleet(A).peer = false;
  h.fleet(A).infoError = new EnrollError('timeout');
  h.fleet(B).infoError = new EnrollError('timeout');
  await advance(t, 60000);
  assert.deepEqual([...new Set(h.ups)], [A]);
  await advance(t, 180000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
});

test('a Wi-Fi login page (no valid certificate anywhere) does not end the attempts', async (t) => {
  const h = await connectedPair(t);
  h.a.peer = false;
  h.a.infoError = new EnrollError('tls');
  h.b.infoError = new EnrollError('tls');
  await advance(t, 38000);
  const { status, error } = h.controller.getState();
  assert.deepEqual([status, error.code, error.retrying], ['error', 'tls', true]);
  h.a.peer = true;
  h.a.infoError = null;
  h.b.infoError = null;
  await advance(t, 6000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A]);
});

test('Wi-Fi to mobile: the tunnel moves along; the new path is checked at once and nothing restarts', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  await advance(t, 30000);
  assert.equal(h.a.pokes.length, 0);
  h.net.plug(false);
  await advance(t, 5000);
  h.net.plug(true);
  h.controller.kick();
  await advance(t, 2000);
  assert.equal(h.a.pokes.length, 1, 'which also tells the server the new address');
  await advance(t, 120000);
  assertUntouched(h);
});

test('a network change during a check gives the server its time again', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  h.net.dnsAnswers = false;
  h.a.peer = false; // as long as the old network is dying
  await advance(t, 60000 + 18000);
  assert.equal(h.a.pokes.length, 1);
  h.a.peer = true;
  h.controller.kick(); // 3 s before the verdict would have fallen
  await advance(t, 60000);
  assertUntouched(h);
});

test('a network that changes all the time cannot hide a dead server for ever', async (t) => {
  const h = await connectedPair(t);
  kill(h.a);
  for (let i = 0; i < 24; i += 1) {
    await advance(t, 5000);
    h.controller.kick();
  }
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
});

test('sleep: the time asleep is not silence - no restart after waking up, even if the network takes a while', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  await advance(t, 30000);
  sleepFor(t, 8 * 3600000);
  await advance(t, 20000);
  assertUntouched(h);

  // Again, now in the middle of a check, and with the Wi-Fi back only after 15 s.
  h.net.dnsAnswers = false;
  const pokes = h.a.pokes.length;
  while (h.a.pokes.length === pokes) await advance(t, 1000);
  sleepFor(t, 3600000);
  h.net.reach = false;
  await advance(t, 15000);
  h.net.reach = true;
  h.controller.kick();
  await advance(t, 60000);
  assertUntouched(h);

  // The clock being set back is no silence either.
  sleepFor(t, -3600000);
  await advance(t, 120000);
  assertUntouched(h);
});

test('sleep: a server that died meanwhile is noticed soon after waking up', async (t) => {
  const h = await connectedPair(t);
  sleepFor(t, 8 * 3600000);
  kill(h.a);
  await advance(t, 2000 + 10000 + 21000 + 5000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
});

test('counters that start over (the tunnel was restarted behind our back) are no silence', async (t) => {
  const h = await connectedPair(t);
  await advance(t, 60000);
  h.driver.traffic = false;
  h.driver.counters = { rx: 0, tx: 200, peerRx: 148, peerTx: 900 };
  await advance(t, 5 * 60000, 500);
  assertUntouched(h);
});

test('counters start over after our own restart as well: the next check begins from there', async (t) => {
  const { controller, driver, server } = harness(t);
  await controller.start();
  await advance(t, 60000);
  driver.peerResponds = false;
  await advance(t, 33000);
  driver.peerResponds = true;
  await advance(t, 1500);
  assert.equal(controller.getState().status, 'connected', 'the restart helped');
  assert.equal(server.enrolls.length, 1);
  driver.calls.length = 0;
  driver.traffic = false;
  await advance(t, 5 * 60000, 500);
  assert.deepEqual(driver.calls, []);
  assert.equal(controller.getState().status, 'connected');
});

test('a server that falls silent again right after a restart helped: the next one is used instead of restarting on', async (t) => {
  const h = await connectedPair(t);
  // Handshakes pass, then the path is cut again, every time.
  const realUp = h.driver.up;
  h.driver.up = async (options) => {
    h.driver.peerResponds = true;
    setTimeout(() => { h.driver.peerResponds = h.driver.config.includes('b.example.com'); }, 3000);
    return realUp(options);
  };
  h.driver.peerResponds = false;
  await advance(t, 32000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A], 'back on the same server');
  assert.deepEqual(h.ups, [A]);
  await advance(t, 40000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
  assert.deepEqual(h.ups, [A, B], 'one restart, not a loop');
  assert.equal(serverStatuses(h.controller)[A], 'down');
});

test('the same with nowhere else to go: restarts are spaced out', async (t) => {
  const { controller, driver, ups, statuses } = harness(t);
  await controller.start();
  await advance(t, 2000);
  const realUp = driver.up;
  driver.up = async (options) => {
    driver.peerResponds = true;
    setTimeout(() => { driver.peerResponds = false; }, 3000);
    return realUp(options);
  };
  driver.peerResponds = false;
  ups.length = 0;
  await advance(t, 32000);
  assert.equal(ups.length, 1);
  assert.equal(controller.getState().status, 'connected');
  statuses.splice(0, statuses.length - 1);
  await advance(t, 38000);
  assert.equal(ups.length, 1, 'silent again after half a minute, but it was restarted a minute ago');
  assert.deepEqual(statuses, ['connected', 'connecting'], 'without claiming to be connected');
  await advance(t, 600000);
  assert.ok(ups.length >= 4 && ups.length <= 7, `${ups.length} restarts in 11 min`);
});

test('several servers, all silent again right after every handshake: not hurried round for ever', async (t) => {
  const h = await connectedPair(t);
  const realUp = h.driver.up;
  let lives = 3000;
  let timer;
  h.driver.up = async (options) => {
    h.driver.peerResponds = true;
    clearTimeout(timer);
    if (lives !== null) timer = setTimeout(() => { h.driver.peerResponds = false; }, lives);
    return realUp(options);
  };
  h.driver.peerResponds = false;
  await advance(t, 5 * 60000);
  assert.ok(h.ups.includes(A) && h.ups.includes(B), 'both were tried');
  h.ups.length = 0;
  await advance(t, 60 * 60000, 500);
  assert.ok(h.ups.length >= 12 && h.ups.length <= 24, `${h.ups.length} restarts in the next hour`);

  // Connections that are of some use are worth the hurry.
  lives = 45000;
  await advance(t, 5 * 60000);
  h.ups.length = 0;
  await advance(t, 20 * 60000, 500);
  assert.ok(h.ups.length >= 12, `${h.ups.length} restarts in 20 min`);

  // And once it holds, a dead server is left as quickly as ever.
  lives = null;
  await advance(t, 5 * 60000);
  const { status, server } = h.controller.getState();
  assert.equal(status, 'connected');
  kill(h.fleet(server.url));
  await advance(t, 45000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', server.url === A ? B : A]);
});

test('the engine cannot send although there is an interface: waits, and restarts the tunnel only in the end', async (t) => {
  const h = await connectedPair(t);
  h.driver.canSend = false;
  h.driver.peerResponds = false;
  await advance(t, 32000);
  assert.deepEqual(h.statuses, ['connected', 'connecting']);
  assert.deepEqual(h.driver.calls, []);
  await advance(t, 120000);
  assert.deepEqual(h.driver.calls, []);
  await advance(t, 60000);
  assert.deepEqual(h.driver.calls.slice(0, 2), ['down', 'up'], 'the 3 min safety net');
});

test('manual: a dead server is restarted and re-enrolled as quickly, and nothing else is asked', async (t) => {
  const h = await connectedPair(t);
  await h.controller.selectServer(A);
  h.a.peer = false;
  h.a.onEnroll = () => { h.a.peer = true; }; // it had dropped this peer
  await advance(t, 38000);
  const state = h.controller.getState();
  assert.deepEqual([state.status, state.server.url, state.serverMode], ['connected', A, 'manual']);
  assert.equal(h.a.enrolls.length, 2);
  assert.deepEqual([h.b.infos.length, h.b.enrolls.length], [1, 0]);

  // Dead altogether: keeps trying, blames nobody, and is back with the server.
  kill(h.a);
  await advance(t, 120000);
  assert.equal(h.controller.getState().status === 'connected', false);
  assert.deepEqual(new Set(h.ups), new Set([A]));
  Object.assign(h.a, { peer: true, latency: 0, enrollError: null });
  await advance(t, 75000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A]);
});

test('launch onto a tunnel that is up but dead: tried once as it is, then the server gets the usual chances', async (t) => {
  const h = await connectedPair(t);
  h.controller.stop();
  kill(h.a);
  h.driver.lastHandshake = null;
  h.driver.counters = { rx: 0, tx: 100, peerRx: 0, peerTx: 100 };
  const second = h.restart();
  const startedAt = Date.now();
  await until(t, second.controller.start());
  const state = second.controller.getState();
  assert.deepEqual([state.status, state.server.url], ['connected', B]);
  assert.ok(Date.now() - startedAt <= 17000, '12 s for the running tunnel, 4 s for the probe');
  assert.equal(h.a.enrolls.length, 1, 'no time lost enrolling with a server that does not answer');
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

// ---- pings --------------------------------------------------------------------------

test('testServers: measures every server again, shows each result as it comes and never connects', async (t) => {
  const h = harness(t, { servers: [A, B, C] });
  await h.controller.setAutoConnect(false);
  await h.controller.start();
  assert.deepEqual(h.controller.getState().servers.map((server) => [server.latencyMs, server.status]), [[null, 'unknown'], [null, 'unknown'], [null, 'unknown']]);
  h.fleet(A).latency = 200;
  h.fleet(B).latency = 20;
  h.fleet(C).infoError = new EnrollError('network');

  const seen = [];
  h.controller.onState((state) => seen.push([state.testing, ...state.servers.map((server) => server.latencyMs)]));
  const test1 = h.controller.testServers();
  assert.equal(h.controller.getState().testing, true);
  assert.equal(h.controller.testServers(), test1, 'one round at a time');
  assert.equal(h.controller.refreshServers(), test1, 'the old name does the same');
  await until(t, test1, { step: 10 });
  assert.deepEqual(seen, [
    [true, null, null, null],
    [true, null, null, null], // C is known to be down
    [true, null, 20, null],
    [true, 200, 20, null],
    [false, 200, 20, null],
  ]);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'available', [B]: 'available', [C]: 'down' });
  assert.deepEqual([h.fleet(A).infos.length, h.fleet(B).infos.length], [1, 1]);
  assert.equal(h.controller.getState().status, 'disconnected');
  assert.equal(count(h.driver.calls, 'up'), 0);
});

test('testServers while connected: the server in use by its live ping, the others keep their last figure', async (t) => {
  const h = harness(t, { servers: [A, B, C] });
  h.fleet(B).latency = 80;
  h.fleet(C).infoError = new EnrollError('network');
  await until(t, h.controller.start(), { step: 10 });
  assert.equal(h.controller.getState().server.url, A);
  assert.deepEqual(h.controller.getState().servers.map((server) => [server.latencyMs, server.status]), [[0, 'active'], [80, 'available'], [null, 'down']]);
  h.driver.calls.length = 0;

  // Requests to the others go through the tunnel now, which tells whether they answer, but not how far they are.
  h.fleet(B).latency = 20;
  h.fleet(C).infoError = null;
  h.fleet(C).latency = 40;
  h.net.roundTrip = 95;
  await until(t, h.controller.testServers(), { step: 10 });
  const state = h.controller.getState();
  assert.deepEqual(state.servers.map((server) => server.latencyMs), [95, 80, null]);
  assert.equal(h.net.pings.length, 3, 'the best of three');
  // C failed moments ago and has answered since: the list shows what the new check found.
  assert.deepEqual(state.servers.map((server) => server.status), ['active', 'available', 'available']);
  assert.deepEqual([state.status, state.server.url], ['connected', A], 'a better figure elsewhere is no reason to leave a working server');
  assert.deepEqual(h.driver.calls, []);
  assert.deepEqual([state.pingMs, state.pingAt], [null, null], 'a test is not the live ping');

  h.net.roundTrip = null;
  await until(t, h.controller.testServers(), { step: 10 });
  assert.equal(h.controller.getState().servers[0].latencyMs, 95, 'nothing measured, nothing changed');
});

test('testServers: an answer that never came because the tunnel was started meanwhile is not held against the server', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.setAutoConnect(false);
  await h.controller.start();
  await h.controller.testServers();
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'available', [B]: 'available' });

  h.fleet(B).latency = null; // the next request to it is never answered
  const round = h.controller.testServers();
  await flush();
  h.fleet(B).latency = 5;
  await until(t, h.controller.connect(), { step: 5 });
  assert.equal(h.controller.getState().status, 'connected');
  await until(t, round);
  assert.deepEqual(serverStatuses(h.controller), { [A]: 'active', [B]: 'available' });
  assert.equal(h.controller.getState().testing, false);
});

test('testServers: nothing to do without a server; servers without a figure are tried last', async (t) => {
  const empty = harness(t, { servers: [], buildConfig: {} });
  await empty.controller.start();
  await empty.controller.testServers();
  assert.deepEqual([empty.controller.getState().status, empty.controller.getState().testing], ['setup', false]);
  t.mock.timers.reset();

  const pingServer = async ({ url, onSample }) => { if (url === B) onSample(300); };
  const h = harness(t, { servers: [A, B], pingServer });
  await until(t, h.controller.start());
  assert.equal(h.controller.getState().server.url, B);
  assert.deepEqual(h.controller.getState().servers.map((server) => server.latencyMs), [null, 300]);
});

test('live ping: a sample every 2 s while connected and on screen, none otherwise', async (t) => {
  const h = harness(t);
  const live = () => {
    const { pingMs, pingAt } = h.controller.getState();
    return [pingMs, pingAt === null ? null : pingAt - START_TIME];
  };
  await h.controller.start();
  await advance(t, 10000);
  assert.deepEqual(live(), [null, null]);
  assert.equal(h.net.pings.length, 0, 'nobody is looking');

  h.controller.setVisible(true);
  h.controller.setVisible(true);
  await flush();
  assert.deepEqual(live(), [7, 10000], 'the first one comes at once');
  h.net.roundTrip = 9;
  await advance(t, 6000);
  assert.deepEqual(live(), [9, 16000]);
  assert.deepEqual(h.net.pings.map((at) => at - START_TIME), [10000, 12000, 14000, 16000]);

  h.controller.setVisible(false);
  assert.deepEqual(live(), [null, null], 'an old figure is not shown when the window comes back');
  await advance(t, 10000);
  assert.equal(h.net.pings.length, 4);

  h.controller.setVisible(true);
  await flush();
  assert.equal(h.net.pings.length, 5);
  await h.controller.disconnect();
  assert.deepEqual(live(), [null, null]);
  await advance(t, 10000);
  assert.equal(h.net.pings.length, 5);

  await h.controller.connect();
  await flush();
  assert.equal(h.net.pings.length, 6, 'and goes on with the next connection');
  assert.equal(live()[0], 9);
});

test('live ping: no answer is a sample without a figure; the next one waits for it', async (t) => {
  const h = await connectedPair(t);
  h.controller.setVisible(true);
  await advance(t, 2000);
  assert.equal(h.controller.getState().pingMs, 7);
  h.net.pings.length = 0;
  const answered = h.controller.getState().pingAt;
  h.a.peer = false;
  await advance(t, 1750);
  assert.equal(h.net.pings.length, 0);
  await advance(t, 1250);
  assert.equal(h.net.pings.length, 1, 'still waiting');
  assert.equal(h.controller.getState().pingMs, 7);
  await advance(t, 3000);
  const { status, pingMs, pingAt } = h.controller.getState();
  assert.deepEqual([status, pingMs], ['connected', null]);
  assert.equal(pingAt - answered, 5000);
  assert.equal(h.net.pings.length, 2);
  h.a.peer = true;
  await advance(t, 6000);
  assert.equal(h.controller.getState().pingMs, 7);
  assertUntouched(h);
});

test('live ping: it is traffic like any other, so a dead server is noticed as quickly as with a user at work', async (t) => {
  const h = await connectedPair(t);
  h.driver.traffic = false;
  h.controller.setVisible(true);
  await advance(t, 120000);
  assertUntouched(h);
  kill(h.a);
  await advance(t, 40000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
  assert.equal(h.controller.getState().pingMs, 7);
});

for (const dnsAnswers of [true, false]) {
  test(`live ping: a DNS server that takes no TCP connections (${dnsAnswers ? 'but answers queries' : 'nor answers queries'}) is no reason to restart anything`, async (t) => {
    const h = await connectedPair(t);
    h.driver.traffic = false;
    h.net.dnsAnswers = dnsAnswers;
    h.net.roundTrip = null;
    h.controller.setVisible(true);
    await advance(t, 10 * 60000, 500);
    assertUntouched(h);
    assert.equal(h.controller.getState().pingMs, null);
    assert.ok(h.net.pings.length >= 200);
  });
}

// ---- ad blocking ----------------------------------------------------------------------

const PLAIN_DNS = ['1.1.1.1', '1.0.0.1'];
const FILTER_DNS = ['94.140.14.14', '94.140.15.15'];

test('ad blocking: a running tunnel is restarted at once on the same server, with the same enrollment', async (t) => {
  const h = await connectedPair(t);
  assert.deepEqual([h.controller.getState().adblock, dnsOf(h.driver.config)], [false, PLAIN_DNS]);
  const before = h.driver.config;
  const probes = h.b.infos.length;

  await h.controller.setAdblock(true);
  let state = h.controller.getState();
  assert.deepEqual([state.status, state.server.url, state.adblock], ['connected', A, true]);
  assert.deepEqual(dnsOf(h.driver.config), FILTER_DNS);
  assert.equal(h.driver.config.replace(/^DNS = .*$/m, ''), before.replace(/^DNS = .*$/m, ''), 'nothing else changed');
  assert.deepEqual(h.statuses, ['connected', 'connecting', 'connected']);
  assert.deepEqual(h.ups, [A]);
  assert.deepEqual([h.a.enrolls.length, h.b.infos.length], [1, probes], 'nobody was asked for anything');
  assert.equal(h.stored().adblock, true);

  // The checks of the tunnel go to the resolvers it has now (asserted by the harness).
  h.driver.traffic = false;
  h.a.pokes.length = 0;
  await advance(t, 130000);
  assert.equal(h.a.pokes.length, 2);
  h.controller.setVisible(true);
  await flush();
  assert.equal(h.controller.getState().pingMs, 7);

  h.driver.calls.length = 0;
  await h.controller.setAdblock(true);
  assert.deepEqual(h.driver.calls, [], 'it is on already');
  await h.controller.setAdblock(false);
  state = h.controller.getState();
  assert.deepEqual([state.status, state.adblock, h.driver.config], ['connected', false, before]);
});

test('ad blocking: chosen while disconnected it does not connect, and holds for every later connection', async (t) => {
  const h = harness(t, { servers: [A, B] });
  await h.controller.setAutoConnect(false);
  await h.controller.start();
  await h.controller.setAdblock(true);
  assert.deepEqual(h.statuses, ['disconnected']);
  assert.equal(count(h.driver.calls, 'up'), 0);
  await h.controller.connect();
  assert.deepEqual(dnsOf(h.driver.config), FILTER_DNS);
  await h.controller.selectServer(B);
  assert.deepEqual([h.controller.getState().server.url, dnsOf(h.driver.config)], [B, FILTER_DNS]);
  h.controller.stop();

  // The app is closed, the tunnel stays up: the next run takes it over as it is.
  h.driver.calls.length = 0;
  const second = h.restart();
  await second.controller.start();
  assert.deepEqual([second.controller.getState().status, second.controller.getState().adblock], ['connected', true]);
  assert.equal(count(h.driver.calls, 'writeConfig'), 0);
});

test('ad blocking: chosen while the first handshake is awaited, the connection comes up with it', async (t) => {
  const h = harness(t, { servers: [A, B] });
  h.fleet(A).peer = false;
  const connecting = h.controller.start();
  await advance(t, 2000);
  assert.deepEqual([h.controller.getState().status, h.ups], ['connecting', [A]]);
  const toggled = h.controller.setAdblock(true);
  h.fleet(A).peer = true;
  await until(t, toggled);
  await until(t, connecting);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A]);
  assert.deepEqual(dnsOf(h.driver.config), FILTER_DNS);
  assert.deepEqual(h.ups, [A, A]);
  assert.equal(h.fleet(A).enrolls.length, 1);
});

test('ad blocking: a server that does not come back after the restart is handled like any other failure', async (t) => {
  const h = await connectedPair(t);
  kill(h.a);
  await until(t, h.controller.setAdblock(true));
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', B]);
  assert.deepEqual(dnsOf(h.driver.config), FILTER_DNS);
});

// ---- why does no server answer --------------------------------------------------------

/** A client that cannot reach any of its servers, on a machine whose network is up. */
function shutOut(t, options = {}) {
  const h = harness(t, { servers: [A, B], ...options });
  for (const url of options.servers ?? [A, B]) h.fleet(url).infoError = new EnrollError('timeout');
  h.net.sites = 'whitelist';
  return { ...h, error: () => h.controller.getState().error };
}

test('white list: no server answers, big Russian sites do', async (t) => {
  const h = shutOut(t);
  await h.controller.start();
  assert.equal(h.controller.getState().status, 'error');
  assert.deepEqual(h.error(), { code: 'whitelist', message: 'Сеть пропускает только избранные сайты. Наши серверы недоступны.', retrying: true });
  assert.equal(h.controller.getState().bypassRoute, false);

  await advance(t, 5000);
  assert.equal(h.error().code, 'whitelist');
  assert.equal(h.fleet(A).infos.length, 2, 'the client keeps trying');

  // The operator lifts it: connected without a hand on the button.
  h.fleet(A).infoError = null;
  await advance(t, 10000);
  assert.deepEqual([h.controller.getState().status, h.error()], ['connected', null]);
});

test('white list: a mobile network is named as such', async (t) => {
  const h = shutOut(t);
  h.net.type = 'cellular';
  await h.controller.start();
  assert.deepEqual(h.error(), {
    code: 'whitelist', message: 'Мобильный оператор сейчас пропускает только избранные российские сайты. Наши серверы недоступны.', retrying: true,
  });
  assert.equal(h.controller.getState().networkType, 'cellular');
});

test('white list switched on while connected: found out after the usual check of the tunnel', async (t) => {
  const h = await connectedPair(t);
  kill(h.a);
  kill(h.b);
  h.net.sites = 'whitelist';
  await advance(t, 45000);
  const { status, error, servers } = h.controller.getState();
  assert.deepEqual([status, error.code, error.retrying], ['error', 'whitelist', true]);
  assert.deepEqual(servers.map((server) => server.status), ['down', 'down']);
  h.a.peer = true;
  h.a.latency = 0;
  h.a.enrollError = null;
  await advance(t, 60000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().server.url], ['connected', A]);
});

test('nobody answers at all: "no internet"', async (t) => {
  const h = shutOut(t);
  h.net.sites = 'offline';
  await h.controller.start();
  assert.deepEqual(h.error(), { code: 'offline', message: 'Нет интернета. Проверьте Wi-Fi или мобильную сеть.', retrying: true });
  assert.equal(h.net.siteChecks.length, 1);
  h.controller.stop();
  t.mock.timers.reset();

  const unplugged = shutOut(t);
  unplugged.net.plug(false);
  await unplugged.controller.start();
  assert.equal(unplugged.error().code, 'offline');
  assert.equal(unplugged.net.siteChecks.length, 0, 'without a network there is nothing to ask');
});

test('the sites are asked once a minute at the most, however often the user tries', async (t) => {
  const h = shutOut(t);
  await h.controller.start();
  for (let i = 0; i < 5; i += 1) {
    await h.controller.disconnect();
    await h.controller.connect();
    assert.equal(h.error().code, 'whitelist', 'the last answer stands');
  }
  assert.equal(h.net.siteChecks.length, 1);
  await advance(t, 600000);
  const pauses = h.net.siteChecks.slice(1).map((at, i) => at - h.net.siteChecks[i]);
  assert.ok(pauses.length >= 5);
  assert.ok(pauses.every((ms) => ms >= 60000), pauses.join(' '));
});

test('on another network the old answer is forgotten, not repeated', async (t) => {
  const h = shutOut(t);
  await h.controller.start();
  assert.equal(h.error().code, 'whitelist');
  h.controller.kick();
  await flush();
  assert.deepEqual([h.error().code, h.net.siteChecks.length], ['all_servers_down', 1], 'not known yet');
  h.net.sites = 'offline';
  await advance(t, 80000);
  assert.deepEqual([h.error().code, h.net.siteChecks.length], ['offline', 2]);
});

test('the internet works: the servers are down, and nobody else is blamed', async (t) => {
  const h = shutOut(t);
  h.net.sites = 'internet';
  await h.controller.start();
  assert.deepEqual([h.error().code, h.error().retrying], ['all_servers_down', true]);
  h.controller.stop();
  t.mock.timers.reset();

  const single = shutOut(t, { servers: [A] });
  single.net.sites = 'internet';
  await single.controller.start();
  assert.equal(single.error().code, 'timeout', 'a single server is reported as what it is');
});

test('the sites are asked only when nothing at all was heard from the servers', async (t) => {
  for (const answer of [new EnrollError('internal', { status: 502 }), new EnrollError('tls'), new EnrollError('unsupported_server')]) {
    const h = shutOut(t);
    h.fleet(A).infoError = answer;
    await h.controller.start();
    assert.deepEqual([h.error().code, h.net.siteChecks.length], ['all_servers_down', 0], answer.code);
    h.controller.stop();
    t.mock.timers.reset();
  }
  // The API answers, only the tunnel does not come up.
  const h = shutOut(t);
  h.fleet(A).infoError = null;
  h.fleet(A).peer = false;
  await until(t, h.controller.start());
  assert.deepEqual([h.error().code, h.net.siteChecks.length], ['all_servers_down', 0]);
});

test('manual: a white list is found out for the chosen server alone as well', async (t) => {
  const h = shutOut(t);
  await h.controller.setAutoConnect(false);
  await h.controller.start();
  await h.controller.selectServer(B);
  h.fleet(B).enrollError = new EnrollError('timeout');
  await until(t, h.controller.connect());
  assert.deepEqual([h.error().code, h.error().retrying], ['whitelist', true]);
  assert.equal(h.fleet(A).infos.length, 0);
});

/** Every (status, step) or error code the page got to see, without repetitions. */
function seen(controller, what) {
  const all = [];
  const look = (state) => {
    const now = what(state);
    if (JSON.stringify(all.at(-1)) !== JSON.stringify(now)) all.push(now);
  };
  controller.onState(look);
  return all;
}

test('the step shown is the one that is running', async (t) => {
  const h = harness(t, { servers: [A, B] });
  h.fleet(A).latency = 200;
  h.fleet(B).latency = 100;
  const steps = seen(h.controller, ({ status, step }) => [status, step]);
  await until(t, h.controller.start(), { step: 50 });
  const running = steps.filter(([, step]) => step !== null);
  assert.deepEqual(running, [['connecting', 'servers'], ['connecting', 'key'], ['connecting', 'handshake']]);
  assert.deepEqual(steps.at(-1), ['connected', null]);
});

test('a figure that is only kept keeps its time', async (t) => {
  const h = await connectedPair(t);
  const entry = (url) => h.controller.getState().servers.find((server) => server.url === url);
  const before = entry(B);
  assert.equal(typeof before.latencyAt, 'number');
  await advance(t, 60000);
  // Under the tunnel of A the way to B cannot be measured, only that it answers.
  await until(t, h.controller.testServers(), { step: 10 });
  assert.deepEqual([entry(B).latencyMs, entry(B).latencyAt], [before.latencyMs, before.latencyAt]);
  h.b.infoError = new EnrollError('timeout');
  await until(t, h.controller.testServers(), { step: 10 });
  assert.equal(entry(B).latencyMs, null);
  assert.ok(entry(B).latencyAt > before.latencyAt, 'silence is a finding of its own');
});

/** All servers have been used from here before, so each of their tunnels is worth a try. */
async function enrolledEverywhere(t, servers) {
  const h = harness(t, { servers });
  for (const url of servers) {
    for (const other of servers) h.fleet(other).latency = other === url ? 10 : 500;
    await until(t, h.controller.connect(), { step: 50 });
    assert.equal(h.controller.getState().server.url, url);
    await h.controller.disconnect();
  }
  h.ups.length = 0;
  h.net.siteChecks.length = 0;
  for (const url of servers) kill(h.fleet(url));
  h.net.sites = 'whitelist';
  return h;
}

for (const servers of [[A], [A, B, C]]) {
  test(`white list with ${servers.length} known server(s): explained within 8 s, tried to the end`, async (t) => {
    const h = await enrolledEverywhere(t, servers);
    const shown = seen(h.controller, ({ status, error }) => error?.code ?? status);
    const connecting = h.controller.connect();
    await advance(t, 8000);
    const { status, error } = h.controller.getState();
    assert.deepEqual([status, error?.code, error?.retrying], ['error', 'whitelist', true]);
    await until(t, connecting);
    assert.deepEqual([...h.ups].sort(), servers, 'every tunnel was tried behind the explanation');
    assert.equal(shown.filter((what) => what === 'connecting').length, 1, shown.join(' '));
    assert.equal(h.net.siteChecks.length, 1);
    for (const url of servers) Object.assign(h.fleet(url), { latency: 0, peer: true, enrollError: null });
    await advance(t, 90000);
    assert.deepEqual([h.controller.getState().status, h.controller.getState().error], ['connected', null]);
  });
}

test('only the web ports are blocked: the tunnel comes up, and nothing is explained', async (t) => {
  const h = await enrolledEverywhere(t, [A, B]);
  for (const url of [A, B]) h.fleet(url).peer = true;
  const shown = seen(h.controller, ({ status, error }) => error?.code ?? status);
  await until(t, h.controller.connect());
  await advance(t, 20000);
  assert.deepEqual([...new Set(shown)], ['connecting', 'connected']);
  assert.equal(h.ups.length, 1);
});

test('an explanation is taken back when the network changes, and disconnect ends everything behind it', async (t) => {
  const h = await enrolledEverywhere(t, [A, B, C]);
  void h.controller.connect();
  await advance(t, 8000);
  assert.equal(h.controller.getState().error?.code, 'whitelist');
  h.controller.kick();
  await flush();
  assert.deepEqual([h.controller.getState().status, h.controller.getState().error], ['connecting', null]);

  await h.controller.disconnect();
  const ups = h.ups.length;
  await advance(t, 120000);
  assert.deepEqual([h.controller.getState().status, h.controller.getState().error, h.ups.length], ['disconnected', null, ups]);
});

test('disconnect while the sites are being asked sticks', async (t) => {
  let release;
  const h = shutOut(t, { checkSites: () => new Promise((resolve) => { release = resolve; }) });
  const starting = h.controller.start();
  await flush();
  assert.equal(h.controller.getState().status, 'connecting', 'no guess is shown meanwhile');
  await h.controller.disconnect();
  release('whitelist');
  await starting;
  await advance(t, 60000);
  assert.deepEqual([h.controller.getState().status, h.error()], ['disconnected', null]);
  assert.equal(h.fleet(A).infos.length, 1);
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

// ---- the user acts while a driver call is under way --------------------------------

/**
 * Hold back the result of the first driver call that `matches`, as a slow
 * helper does. Runs the clock until that call is made.
 */
function holdBack(h, method, matches = () => true) {
  const real = h.driver[method];
  let release = null;
  h.driver[method] = async (options) => {
    const result = await real(options);
    if (release === null && matches(options)) await new Promise((resolve) => { release = resolve; });
    return result;
  };
  return {
    async reached(t) {
      for (let i = 0; release === null && i < 400; i += 1) await advance(t, 250);
      assert.ok(release !== null, `${method} was called`);
    },
    async release() {
      release();
      await flush();
    },
  };
}

for (const servers of [[A], [A, B]]) {
  test(`disconnect while the reading that proves the server dead is on its way sticks (${servers.length} known)`, async (t) => {
    const h = harness(t, { servers });
    await h.controller.start();
    await advance(t, 2000);
    h.server.peer = false;
    let fresh = 0; // the first one opens the check, the second one decides it
    const reading = holdBack(h, 'status', (options) => options.fresh && (fresh += 1) === 2);
    await reading.reached(t);
    h.statuses.length = 0;
    const disconnecting = h.controller.disconnect();
    await flush();
    await reading.release();
    await disconnecting;
    await advance(t, 60000);
    assert.deepEqual(h.statuses, ['disconnecting', 'disconnected']);
    assert.equal(h.driver.running, false);
  });
}

test('disconnect while the reading that finds the tunnel gone is on its way sticks', async (t) => {
  const h = await connectedPair(t);
  h.driver.running = false;
  const reading = holdBack(h, 'status');
  await reading.reached(t);
  const disconnecting = h.controller.disconnect();
  await flush();
  await reading.release();
  await disconnecting;
  await advance(t, 60000);
  assert.deepEqual(h.statuses, ['connected', 'disconnecting', 'disconnected']);
  assert.deepEqual(h.ups, []);
});

test('disconnect while the launch still reads the status: nothing is started', async (t) => {
  const h = harness(t, { servers: [A, B] });
  const reading = holdBack(h, 'status');
  const starting = h.controller.start();
  await flush();
  const disconnecting = h.controller.disconnect();
  await flush();
  await reading.release();
  await Promise.all([starting, disconnecting]);
  await advance(t, 60000);
  assert.equal(h.controller.getState().status, 'disconnected');
  assert.deepEqual(h.ups, []);
});

test('connect while a disconnect is still under way: "disconnected" is not shown in between', async (t) => {
  const h = await connectedPair(t);
  const down = holdBack(h, 'down');
  const disconnecting = h.controller.disconnect();
  await down.reached(t);
  const connecting = h.controller.connect();
  await flush();
  await down.release();
  await Promise.all([disconnecting, until(t, connecting)]);
  assert.deepEqual(h.statuses, ['connected', 'disconnecting', 'connecting', 'connected']);
  assert.equal(h.driver.running, true);
});

test('another server chosen while the first handshake is awaited: the old one is not shown as connected', async (t) => {
  const h = harness(t, { servers: [A, B] });
  const reading = holdBack(h, 'status', () => h.driver.running);
  const starting = h.controller.start();
  await reading.reached(t);
  const selecting = h.controller.selectServer(B);
  await flush();
  await reading.release();
  await until(t, Promise.all([starting, selecting]));
  assert.deepEqual(h.statuses, ['connecting', 'connected']);
  assert.equal(h.controller.getState().server.url, B);
});
