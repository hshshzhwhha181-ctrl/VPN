import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { paddingsOk, validateAwgProfile } from '../src/awg.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { publicKeyFromPrivate } from '../src/keys.js';
import { silentLogger } from '../src/log.js';
import { StateError, Store } from '../src/store.js';
import { newPublicKey, startApp, tempDir } from './helpers.js';

const FIXTURE_V1 = new URL('./fixtures/state-v1.json', import.meta.url);

test('first start creates a 0600 state file with a valid server keypair and AmneziaWG profile', async (t) => {
  const dir = path.join(await tempDir(t), 'nested', 'data');
  const store = await Store.open(dir);
  const file = path.join(dir, 'state.json');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(state.version, 2);
  assert.deepEqual(Object.keys(state), ['version', 'server', 'awg', 'peers']);
  assert.deepEqual(state.peers, []);
  assert.equal(state.server.publicKey, publicKeyFromPrivate(state.server.privateKey));
  assert.deepEqual(state.server, store.server);
  assert.deepEqual(state.awg, { ...store.awg });
  assert.deepEqual({ ...validateAwgProfile(state.awg, { mtu: 1280 }) }, state.awg);
  assert.ok(paddingsOk(state.awg));
  assert.equal(store.migratedFrom, null);
  assert.deepEqual(await fs.readdir(dir), ['state.json']);

  // Every server draws its own profile.
  const other = await Store.open(path.join(await tempDir(t), 'data'));
  assert.notDeepEqual({ ...other.awg }, state.awg);
});

test('a version 1 state is migrated once: profile generated, everything else kept', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'state.json');
  const original = await fs.readFile(FIXTURE_V1, 'utf8');
  const v1 = JSON.parse(original);
  assert.equal(v1.version, 1);
  assert.equal(v1.awg, undefined);
  await fs.writeFile(file, original, { mode: 0o600 });

  const store = await Store.open(dir);
  assert.equal(store.migratedFrom, 1);
  const migrated = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(migrated.version, 2);
  assert.deepEqual(migrated.server, v1.server);
  assert.deepEqual(migrated.peers, v1.peers);
  assert.deepEqual({ ...validateAwgProfile(migrated.awg, { mtu: 1280 }) }, migrated.awg);
  assert.ok(paddingsOk(migrated.awg));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  // The old file is kept, privately, for a rollback to the previous version.
  assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json', 'state.v1.json']);
  assert.equal(await fs.readFile(path.join(dir, 'state.v1.json'), 'utf8'), original);
  assert.equal((await fs.stat(path.join(dir, 'state.v1.json'))).mode & 0o777, 0o600);

  // The second start is an ordinary one: same profile, nothing rewritten.
  const after = await fs.readFile(file, 'utf8');
  const reopened = await Store.open(dir);
  assert.equal(reopened.migratedFrom, null);
  assert.deepEqual({ ...reopened.awg }, migrated.awg);
  assert.equal(await fs.readFile(file, 'utf8'), after);
});

test('a migrated server keeps serving its devices and hands out the new profile', async (t) => {
  const dataDir = await tempDir(t);
  await fs.copyFile(FIXTURE_V1, path.join(dataDir, 'state.json'));
  const v1 = JSON.parse(await fs.readFile(FIXTURE_V1, 'utf8'));
  const events = [];
  const log = { info: (msg, fields) => events.push([msg, fields]), warn() {}, error() {} };

  const { app, enroll, close } = await startApp(t, { DATA_DIR: dataDir }, { log });
  assert.deepEqual(events.find(([msg]) => msg === 'state_migrated'), ['state_migrated', { from: 1, awg: 1 }]);
  assert.equal(app.store.server.publicKey, v1.server.publicKey);
  assert.equal(app.peers.count, 3);
  assert.deepEqual({ ...app.backend.awg }, { ...app.store.awg });
  assert.deepEqual([...app.backend.peers.keys()], v1.peers.map((peer) => peer.publicKey));

  // A known device re-enrolls: same address and preshared key, now with `awg`.
  const known = await enroll(v1.peers[0].publicKey, { deviceName: 'Pixel 8', platform: 'android' });
  assert.equal(known.status, 200);
  assert.equal(known.json.peer.address, v1.peers[0].address);
  assert.equal(known.json.presharedKey, v1.peers[0].presharedKey);
  assert.deepEqual(known.json.awg, { ...app.store.awg });
  // New devices fill the gaps of the old address plan.
  assert.equal((await enroll(newPublicKey())).json.peer.address, '10.66.0.4/32');
  await close();

  events.length = 0;
  const second = await startApp(t, { DATA_DIR: dataDir }, { log });
  assert.equal(events.some(([msg]) => msg === 'state_migrated'), false);
  assert.deepEqual((await second.enroll(v1.peers[0].publicKey)).json.awg, known.json.awg);
});

test('the profile survives restarts unchanged and a hand-edited bad one fails loudly', async (t) => {
  const dataDir = await tempDir(t);
  const file = path.join(dataDir, 'state.json');
  const first = await startApp(t, { DATA_DIR: dataDir });
  const issued = (await first.enroll(newPublicKey())).json.awg;
  await first.close();
  const good = await fs.readFile(file, 'utf8');
  const second = await startApp(t, { DATA_DIR: dataDir });
  assert.deepEqual((await second.enroll(newPublicKey())).json.awg, issued);
  await second.close();
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).awg, issued);

  const config = loadConfig({ WG_BACKEND: 'mock', DATA_DIR: dataDir, PORT: '0' });
  const tamper = (edit) => {
    const state = JSON.parse(good);
    edit(state.awg, state);
    return JSON.stringify(state);
  };
  const broken = [
    [tamper((awg, state) => { delete state.awg; }), /параметры AmneziaWG/],
    [tamper((awg, state) => { state.awg = null; }), /параметры AmneziaWG/],
    [tamper((awg, state) => { state.awg = [awg]; }), /параметры AmneziaWG/],
    [tamper((awg) => { awg.v = 2; }), /параметры AmneziaWG: v:/],
    [tamper((awg) => { delete awg.s4; }), /нет параметра s4/],
    [tamper((awg) => { awg.jc = '4'; }), /параметры AmneziaWG: jc:/],
    [tamper((awg) => { awg.jmax = awg.jmin; }), /jmin должен быть меньше jmax/],
    [tamper((awg) => { awg.s3 = 65; }), /параметры AmneziaWG: s3:/],
    [tamper((awg) => { awg.h1 = 5; }), /параметры AmneziaWG: h1:/],
    [tamper((awg) => { awg.h2 = '5\nPrivateKey = AAAA'; }), /параметры AmneziaWG: h2:/],
    [tamper((awg) => { awg.h3 = '7 # x'; }), /параметры AmneziaWG: h3:/],
    [tamper((awg) => { awg.h4 = awg.h1; }), /пересекаются/],
    [tamper((awg) => { awg.s1 = 20; awg.s2 = 76; }), /должны быть разными/],
    [tamper((awg) => { awg.headerProtectionKey = 'x'; }), /неизвестный параметр/],
    // Signature packets belong to the environment, not to the state file.
    [tamper((awg) => { awg.i1 = '<t>'; }), /AWG_I1/],
  ];
  for (const [content, reason] of broken) {
    await fs.writeFile(file, content);
    await assert.rejects(createApp(config, { log: silentLogger }), (err) => {
      assert.ok(err instanceof StateError);
      assert.match(err.message, /^Файл состояния .* повреждён/);
      assert.match(err.message, reason);
      return true;
    });
    assert.equal(await fs.readFile(file, 'utf8'), content, 'file must be left untouched');
  }
  assert.deepEqual(await fs.readdir(dataDir), ['state.json']);
});

test('MTU is checked against the S4 padding of the stored profile', async (t) => {
  const dataDir = await tempDir(t);
  const file = path.join(dataDir, 'state.json');
  const first = await startApp(t, { DATA_DIR: dataDir });
  await first.close();
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  // Keep the three handshake lengths distinct whatever was generated.
  Object.assign(state.awg, { s1: 41, s2: 22, s3: 41, s4: 24 });
  await fs.writeFile(file, JSON.stringify(state));

  const config = (mtu) => loadConfig({ WG_BACKEND: 'mock', DATA_DIR: dataDir, PORT: '0', MTU: String(mtu) });
  await assert.rejects(createApp(config(1397), { log: silentLogger }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /^MTU: .*S4 = 24.*не больше 1396, задано 1397/);
    return true;
  });
  await assert.rejects(createApp(config(1420), { log: silentLogger }), ConfigError);
  const app = await createApp(config(1396), { log: silentLogger });
  assert.equal(app.awg.s4, 24);
  // Above 1420 no profile can fit; that is refused before the state is read.
  assert.throws(() => config(1421), /MTU: ожидается целое число от 1280 до 1420/);
});

test('a valid but weak hand-edited profile starts with a warning', async (t) => {
  const dataDir = await tempDir(t);
  const file = path.join(dataDir, 'state.json');
  const first = await startApp(t, { DATA_DIR: dataDir });
  await first.close();
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  // 148 + 40 = 32 + 12 + 16 * 9: passes the shared rules, not the generator's.
  Object.assign(state.awg, { s1: 40, s2: 22, s3: 41, s4: 12 });
  await fs.writeFile(file, JSON.stringify(state));
  const warnings = [];
  const log = { info() {}, warn: (msg) => warnings.push(msg), error() {} };
  const { app } = await startApp(t, { DATA_DIR: dataDir, PUBLIC_ENDPOINT: 'vpn.example.com:51820' }, { log });
  assert.equal(app.awg.s1, 40);
  assert.deepEqual(warnings, ['awg_profile_weak']);
});

test('state survives a restart: same server key, addresses and preshared keys', async (t) => {
  const dataDir = await tempDir(t);
  const first = await startApp(t, { DATA_DIR: dataDir });
  const [a, b] = [newPublicKey(), newPublicKey()];
  const enrolledA = (await first.enroll(a, { deviceName: 'Ноутбук', platform: 'linux' })).json;
  const enrolledB = (await first.enroll(b)).json;
  const serverKey = first.app.store.server.publicKey;
  await first.close();

  const second = await startApp(t, { DATA_DIR: dataDir });
  assert.equal(second.app.store.server.publicKey, serverKey);
  assert.equal(second.app.peers.count, 2);
  // The fresh backend was reconciled from the state file on start.
  assert.equal(second.app.backend.privateKey, second.app.store.server.privateKey);
  assert.equal(second.app.backend.listenPort, 51820);
  assert.deepEqual({ ...second.app.backend.awg }, enrolledA.awg);
  assert.deepEqual(second.app.backend.peers.get(a), {
    publicKey: a,
    presharedKey: enrolledA.presharedKey,
    allowedIps: ['10.66.0.2/32', 'fd66:6666:6666::2/128'],
  });
  assert.deepEqual((await second.enroll(a)).json, enrolledA);
  assert.deepEqual((await second.enroll(b)).json, enrolledB);
  assert.equal((await second.enroll(newPublicKey())).json.peer.address, '10.66.0.4/32');
  assert.equal(second.app.store.peers.get(a).deviceName, null);
});

test('turning IPv6 off or on is applied to existing peers on restart', async (t) => {
  const dataDir = await tempDir(t);
  const first = await startApp(t, { DATA_DIR: dataDir });
  const key = newPublicKey();
  await first.enroll(key);
  await first.close();

  const second = await startApp(t, { DATA_DIR: dataDir, WG_SUBNET6: '' });
  assert.deepEqual(second.app.backend.peers.get(key).allowedIps, ['10.66.0.2/32']);
  assert.equal((await second.enroll(key)).json.peer.address6, null);
});

test('a corrupt state file stops the server instead of being overwritten', async (t) => {
  const dataDir = await tempDir(t);
  const file = path.join(dataDir, 'state.json');
  const first = await startApp(t, { DATA_DIR: dataDir });
  await first.enroll(newPublicKey());
  await first.close();
  const good = await fs.readFile(file, 'utf8');
  const config = loadConfig({ WG_BACKEND: 'mock', DATA_DIR: dataDir, PORT: '0' });

  const tamper = (edit) => {
    const state = JSON.parse(good);
    edit(state);
    return JSON.stringify(state);
  };
  const broken = [
    good.slice(0, good.length / 2),
    '',
    'null',
    tamper((state) => { state.version = 99; }),
    tamper((state) => { state.version = 3; }),
    tamper((state) => { state.version = '2'; }),
    tamper((state) => { delete state.version; }),
    tamper((state) => { state.server.publicKey = newPublicKey(); }),
    tamper((state) => { state.server.privateKey = 'AAAA'; }),
    tamper((state) => { state.peers[0].publicKey = 'x; rm -rf /'; }),
    tamper((state) => { state.peers[0].presharedKey = 'oops'; }),
    tamper((state) => { state.peers.push(state.peers[0]); }),
    tamper((state) => { delete state.peers; }),
  ];
  for (const content of broken) {
    await fs.writeFile(file, content);
    await assert.rejects(createApp(config, { log: silentLogger }), StateError);
    assert.equal(await fs.readFile(file, 'utf8'), content, 'file must be left untouched');
  }

  // An address outside the configured subnet is refused as well.
  await fs.writeFile(file, good);
  const otherSubnet = loadConfig({ WG_BACKEND: 'mock', DATA_DIR: dataDir, PORT: '0', WG_SUBNET4: '10.77.0.0/24' });
  await assert.rejects(createApp(otherSubnet, { log: silentLogger }), StateError);
  await fs.writeFile(file, tamper((state) => { state.peers.push({ ...state.peers[0], publicKey: newPublicKey() }); }));
  await assert.rejects(createApp(config, { log: silentLogger }), /10\.66\.0\.2/);
});

test('concurrent saves are serialized and the last state wins', async (t) => {
  const dir = await tempDir(t);
  const store = await Store.open(dir);
  const saves = [];
  for (let i = 0; i < 40; i += 1) {
    const publicKey = newPublicKey();
    store.peers.set(publicKey, {
      publicKey,
      address: `10.66.0.${i + 2}/32`,
      presharedKey: null,
      deviceName: null,
      platform: 'other',
      createdAt: i,
      lastSeenAt: i,
    });
    saves.push(store.save());
  }
  await Promise.all(saves);
  const reopened = await Store.open(dir);
  assert.equal(reopened.peers.size, 40);
  assert.deepEqual([...reopened.peers.keys()], [...store.peers.keys()]);
  assert.deepEqual(await fs.readdir(dir), ['state.json']);
});
