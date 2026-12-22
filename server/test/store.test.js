import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { publicKeyFromPrivate } from '../src/keys.js';
import { silentLogger } from '../src/log.js';
import { StateError, Store } from '../src/store.js';
import { newPublicKey, startApp, tempDir } from './helpers.js';

test('first start creates a 0600 state file with a valid server keypair', async (t) => {
  const dir = path.join(await tempDir(t), 'nested', 'data');
  const store = await Store.open(dir);
  const file = path.join(dir, 'state.json');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(state.version, 1);
  assert.deepEqual(state.peers, []);
  assert.equal(state.server.publicKey, publicKeyFromPrivate(state.server.privateKey));
  assert.deepEqual(state.server, store.server);
  assert.deepEqual(await fs.readdir(dir), ['state.json']);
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
