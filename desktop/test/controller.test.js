'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Controller } = require('../src/core/controller');
const { EnrollError } = require('../src/core/enroll');
const { createStore } = require('../src/core/store');
const { createMockDriver } = require('../src/core/drivers/mock');
const { DriverError } = require('../src/core/drivers/errors');
const { publicKeyFromPrivate } = require('../src/core/keys');
const { enrollmentBody, serverKeys, tempDir } = require('./helpers/fixtures');

const SERVER_URL = 'https://vpn.example.com';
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

/**
 * A controller wired to the mock driver, a temp store and a scripted server.
 * `server` records enroll calls and can be told to fail or to hand out another address.
 */
function harness(t, { installed = true, handshakeKnown = true, buildConfig = { serverUrl: SERVER_URL }, ...controllerOptions } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_TIME });
  const dir = tempDir(t);
  const driver = createMockDriver({ installed, handshakeKnown });
  const server = { enrolls: [], infos: 0, clients: [], error: null, address: '10.66.0.7/32', onEnroll: null };
  const createEnrollClient = (options) => {
    server.clients.push(options);
    return {
      async enroll(request) {
        server.enrolls.push({ at: Date.now(), ...request });
        if (server.error) throw server.error;
        server.onEnroll?.();
        return enrollmentBody({ peer: { address: server.address } });
      },
      async info() {
        server.infos += 1;
        return {};
      },
    };
  };
  const make = () => {
    const controller = new Controller({
      store: createStore({ dir }),
      driver,
      createEnrollClient,
      buildConfig,
      platform: 'linux',
      appVersion: '1.0.0',
      deviceName: 'test-pc',
      random: () => 1,
      ...controllerOptions,
    });
    const statuses = [];
    controller.onState((state) => {
      if (statuses.at(-1) !== state.status) statuses.push(state.status);
    });
    t.after(() => controller.stop());
    return { controller, statuses };
  };
  return { ...make(), driver, server, dir, restart: make };
}

const count = (calls, name) => calls.filter((call) => call === name).length;

test('first launch: enrolls, runs the one-time setup and connects by itself', async (t) => {
  const { controller, driver, server, statuses } = harness(t, { installed: false });
  await controller.start();

  const state = controller.getState();
  assert.deepEqual(statuses, ['connecting', 'connected']);
  assert.deepEqual(driver.calls, ['setup', 'up']);
  assert.equal(driver.autostart, true);
  assert.match(driver.config, /^\[Interface\]\nPrivateKey = /);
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
    server: { url: SERVER_URL, name: 'Стрекоза', location: 'Амстердам', endpoint: 'vpn.example.com:51820' },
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
  assert.deepEqual(h.driver.calls, ['up'], 'no setup, no config rewrite');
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
  store.update({ enrollment: { peer: { address: '10.66.0.7/32\nPostUp = id' }, server: {} } });

  const second = h.restart();
  await second.controller.start();
  assert.equal(second.controller.getState().status, 'connected');
  assert.equal(h.server.enrolls.length, 2);
  assert.doesNotMatch(h.driver.config, /PostUp/);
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
  const { controller, driver, server, statuses } = harness(t, { buildConfig: {} });
  await controller.start();
  assert.equal(controller.getState().status, 'setup');
  await controller.connect();
  assert.equal(controller.getState().status, 'setup');
  assert.deepEqual(driver.calls, []);

  await controller.setServer('http://10.0.0.5:8080', 'INVITE');
  assert.deepEqual(statuses, ['setup', 'connecting', 'connected']);
  assert.equal(controller.getState().server.url, 'http://10.0.0.5:8080');
  assert.deepEqual(
    { serverUrl: server.clients.at(-1).serverUrl, enrollKey: server.clients.at(-1).enrollKey },
    { serverUrl: 'http://10.0.0.5:8080', enrollKey: 'INVITE' },
  );
});

test('setServer rejects anything that is not an http(s) address', async (t) => {
  const { controller } = harness(t, { buildConfig: {} });
  await controller.start();
  await assert.rejects(controller.setServer('file:///etc/passwd', null));
  await assert.rejects(controller.setServer('https://vpn.example.com', 'bad key'));
  assert.equal(controller.getState().status, 'setup');
});

test('switching servers re-enrolls and replaces the config', async (t) => {
  const { controller, driver, server } = harness(t);
  await controller.start();
  server.address = '10.66.1.9/32';
  await controller.setServer('https://other.example.com', null);
  assert.equal(controller.getState().status, 'connected');
  assert.equal(controller.getState().assignedIp, '10.66.1.9');
  assert.equal(controller.getState().server.url, 'https://other.example.com');
  assert.equal(server.enrolls.length, 2);
  assert.match(driver.config, /Address = 10\.66\.1\.9\/32/);
});

test('the build-time key pin applies to the baked-in server only', async (t) => {
  const buildConfig = { serverUrl: SERVER_URL, enrollKey: 'BAKED', serverPublicKey: serverKeys.publicKey };
  const { controller, server } = harness(t, { buildConfig });
  await controller.start();
  assert.equal(server.clients[0].pinnedPublicKey, serverKeys.publicKey);
  assert.equal(server.clients[0].enrollKey, 'BAKED');

  await controller.setServer('https://other.example.com', null);
  assert.equal(server.clients.at(-1).pinnedPublicKey, null);
  assert.equal(server.clients.at(-1).enrollKey, null);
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

test('watchdog: no handshake for over 180 s -> restart, then re-enroll, then back off', async (t) => {
  const { controller, driver, server } = harness(t);
  await controller.start();
  driver.calls.length = 0;
  driver.peerResponds = false;

  await advance(t, 170000);
  assert.equal(controller.getState().status, 'connected', 'still within the staleness threshold');
  assert.deepEqual(driver.calls, []);

  await advance(t, 15000);
  assert.equal(controller.getState().status, 'connecting');
  assert.deepEqual(driver.calls, ['down', 'up'], 'first remedy: restart the tunnel');
  assert.equal(server.enrolls.length, 1);

  await advance(t, 16000);
  assert.equal(server.enrolls.length, 2, 'second remedy: enroll again');
  assert.equal(count(driver.calls, 'up'), 2);

  await advance(t, 12000);
  const state = controller.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.error.code, 'no_handshake');
  assert.equal(driver.running, false, 'a dead full tunnel is not left up');
  assert.equal(state.connectedSince, null);

  driver.peerResponds = true;
  await advance(t, 2500);
  assert.equal(controller.getState().status, 'connected', 'the scheduled retry brings it back');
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

test('backoff: doubles from 2 s and is capped at 60 s', async (t) => {
  const { controller, server } = harness(t);
  server.error = new EnrollError('network');
  await controller.start();
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().error.code, 'network');

  await advance(t, 400000);
  const gaps = server.enrolls.slice(1, 9).map((call, i) => call.at - server.enrolls[i].at);
  assert.deepEqual(gaps, [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);

  server.error = null;
  await advance(t, 60000);
  assert.equal(controller.getState().status, 'connected');
  assert.equal(controller.getState().error, null);
});

test('backoff: honours a longer Retry-After from the server', async (t) => {
  const { controller, server } = harness(t);
  server.error = new EnrollError('rate_limited', { retryAfterMs: 90000 });
  await controller.start();
  await advance(t, 89000);
  assert.equal(server.enrolls.length, 1);
  await advance(t, 2000);
  assert.equal(server.enrolls.length, 2);
});

test('errors that need the user are not retried', async (t) => {
  for (const code of ['enroll_key_invalid', 'enroll_key_required', 'pin_mismatch']) {
    const { controller, server } = harness(t);
    server.error = new EnrollError(code);
    await controller.start();
    assert.equal(controller.getState().error.code, code);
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
  server.error = new EnrollError('network');
  await controller.start();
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
  server.error = new EnrollError('network');
  await controller.start();
  await advance(t, 2000 + 4000 + 8000 + 500);
  assert.equal(server.enrolls.length, 4);

  server.error = null;
  controller.kick();
  await flush();
  assert.equal(controller.getState().status, 'connected', 'did not wait out the 16 s backoff');
});

test('without handshake data: liveness comes from received bytes, idle links are probed', async (t) => {
  const { controller, driver, server } = harness(t, { handshakeKnown: false });
  await controller.start();
  assert.equal(controller.getState().status, 'connected');
  assert.equal(controller.getState().lastHandshake, null);

  await advance(t, 300000);
  assert.equal(controller.getState().status, 'connected', 'traffic keeps it alive');
  assert.equal(server.infos, 0, 'no probes while bytes arrive');

  driver.calls.length = 0;
  driver.peerResponds = false;
  await advance(t, 100000);
  assert.ok(server.infos >= 1, 'a quiet link is poked');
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
  assert.match(controller.getState().error.message, /[А-Яа-я]/);

  driver.up = realUp;
  await advance(t, 2500);
  assert.equal(controller.getState().status, 'connected');
});
