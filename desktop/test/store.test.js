'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../src/core/store');
const { tempDir } = require('./helpers/fixtures');

// A reversible stand-in for OS-backed encryption.
const cipher = {
  encrypt: (text) => Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a),
  decrypt: (data) => Buffer.from(data).map((byte) => byte ^ 0x5a).toString('utf8'),
};

test('starts from defaults: auto-connect on, nothing configured', (t) => {
  const store = createStore({ dir: tempDir(t) });
  assert.deepEqual(store.load(), {
    autoConnect: true,
    adblock: false,
    server: null,
    serverMode: 'auto',
    selectedServer: null,
    learnedServers: [],
    activeServer: null,
    enrollments: {},
    installedConfig: null,
    secrets: { privateKey: null, enrollKey: null, presharedKeys: {} },
  });
});

test('round-trips state through the file, creating the directory', (t) => {
  const dir = path.join(tempDir(t), 'nested', 'userData');
  const first = createStore({ dir });
  first.load();
  first.update({ autoConnect: false, adblock: true, server: { url: 'https://vpn.example.com' }, secrets: { privateKey: 'PRIV' } });
  first.update({ secrets: { enrollKey: 'KEY' }, installedConfig: 'abc' });
  first.update({
    serverMode: 'manual', selectedServer: 'https://b.example.com', learnedServers: ['https://b.example.com'],
    activeServer: 'https://b.example.com', enrollments: { 'https://b.example.com': { peer: {}, server: {} } },
    secrets: { presharedKeys: { 'https://b.example.com': 'PSK' } },
  });

  const second = createStore({ dir });
  assert.deepEqual(second.load(), {
    autoConnect: false,
    adblock: true,
    server: { url: 'https://vpn.example.com' },
    serverMode: 'manual',
    selectedServer: 'https://b.example.com',
    learnedServers: ['https://b.example.com'],
    activeServer: 'https://b.example.com',
    enrollments: { 'https://b.example.com': { peer: {}, server: {} } },
    installedConfig: 'abc',
    secrets: { privateKey: 'PRIV', enrollKey: 'KEY', presharedKeys: { 'https://b.example.com': 'PSK' } },
  });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).version, 2);
  assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'no temporary files left behind');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'state.json')).mode & 0o777, 0o600);
});

test('secrets are encrypted on disk when the OS offers encryption', (t) => {
  const dir = tempDir(t);
  const store = createStore({ dir, ...cipher });
  store.load();
  store.update({ secrets: { privateKey: 'VERY-SECRET-KEY', enrollKey: 'INVITE' } });
  const raw = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  store.update({ secrets: { presharedKeys: { 'https://vpn.example.com': 'SHARED-SECRET' } } });
  assert.ok(!fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes('SHARED-SECRET'));
  assert.ok(!raw.includes('VERY-SECRET-KEY') && !raw.includes('INVITE'));
  assert.equal(JSON.parse(raw).secrets.scheme, 'os');
  assert.equal(createStore({ dir, ...cipher }).load().secrets.privateKey, 'VERY-SECRET-KEY');
});

test('without encryption the secrets are still kept (file mode is the protection)', (t) => {
  const dir = tempDir(t);
  const store = createStore({ dir });
  store.load();
  store.update({ secrets: { privateKey: 'PLAIN' } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).secrets.scheme, 'plain');
  assert.equal(createStore({ dir }).load().secrets.privateKey, 'PLAIN');
});

test('undecryptable secrets drop the identity and its enrollments, keep the settings', (t) => {
  const dir = tempDir(t);
  const store = createStore({ dir, ...cipher });
  store.load();
  store.update({
    autoConnect: false,
    server: { url: 'https://vpn.example.com' },
    serverMode: 'manual',
    selectedServer: 'https://vpn.example.com',
    learnedServers: ['https://b.example.com'],
    activeServer: 'https://vpn.example.com',
    enrollments: { 'https://vpn.example.com': { peer: {}, server: {} } },
    installedConfig: 'abc',
    secrets: { privateKey: 'PRIV' },
  });
  const broken = createStore({ dir, encrypt: cipher.encrypt, decrypt: () => { throw new Error('key unavailable'); } });
  const state = broken.load();
  assert.equal(state.secrets.privateKey, null);
  assert.deepEqual(state.enrollments, {});
  assert.equal(state.activeServer, null);
  assert.equal(state.installedConfig, null);
  assert.equal(state.autoConnect, false);
  assert.deepEqual(state.server, { url: 'https://vpn.example.com' });
  assert.deepEqual([state.serverMode, state.selectedServer, state.learnedServers], ['manual', 'https://vpn.example.com', ['https://b.example.com']]);
});

test('a corrupt file is set aside and replaced by defaults', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'state.json'), '{ "version": 1, "autoConn');
  const store = createStore({ dir });
  assert.equal(store.load().autoConnect, true);
  assert.ok(fs.existsSync(path.join(dir, 'state.json.corrupt')));
  store.update({ autoConnect: false });
  assert.equal(createStore({ dir }).load().autoConnect, false);
});

test('unknown fields and foreign versions are not trusted', (t) => {
  const dir = tempDir(t);
  for (const version of [1, 2]) {
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version, autoConnect: false, surprise: 1, secrets: { scheme: 'plain', data: '{}' } }));
    const state = createStore({ dir }).load();
    assert.equal('surprise' in state, false);
    assert.equal(state.autoConnect, false);
  }
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 99, autoConnect: false }));
  assert.equal(createStore({ dir }).load().autoConnect, true);
});

test('fields of the wrong type fall back to defaults', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    version: 2, autoConnect: 'no', adblock: 'yes', server: 'https://vpn.example.com', serverMode: 'fastest', selectedServer: 5,
    learnedServers: ['https://b.example.com', 7, null], activeServer: {}, enrollments: { 'https://a.example.com': [1], 'https://b.example.com': {} },
    installedConfig: 7,
    secrets: { scheme: 'plain', data: '{"privateKey":"PRIV","presharedKeys":"x"}' },
  }));
  const state = createStore({ dir }).load();
  assert.equal(state.autoConnect, true);
  assert.equal(state.adblock, false);
  assert.equal(state.server, null);
  assert.equal(state.serverMode, 'auto');
  assert.equal(state.selectedServer, null);
  assert.deepEqual(state.learnedServers, ['https://b.example.com']);
  assert.equal(state.activeServer, null);
  assert.deepEqual(state.enrollments, { 'https://b.example.com': {} });
  assert.equal(state.installedConfig, null);
  assert.equal(state.secrets.privateKey, 'PRIV');
  assert.deepEqual(state.secrets.presharedKeys, {});
});

// What the single-server releases wrote (format version 1).
function writeV1(dir, { server, encrypt = null }) {
  const secrets = JSON.stringify({ privateKey: 'PRIV', enrollKey: 'INVITE', presharedKey: 'PSK' });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    version: 1,
    autoConnect: false,
    server,
    enrollment: { peer: { address: '10.66.0.7/32' }, server: { name: 'Стрекоза' } },
    installedConfig: 'fingerprint',
    secrets: encrypt ? { scheme: 'os', data: encrypt(secrets).toString('base64') } : { scheme: 'plain', data: secrets },
  }, null, 2));
}

test('migration: a version 1 file with a user-entered server keeps its enrollment under that URL', (t) => {
  const dir = tempDir(t);
  writeV1(dir, { server: { url: 'https://own.example.com' }, encrypt: cipher.encrypt });
  const state = createStore({ dir, ...cipher, legacyServerUrl: 'https://baked.example.com' }).load();
  assert.deepEqual(state, {
    autoConnect: false,
    adblock: false,
    server: { url: 'https://own.example.com' },
    serverMode: 'auto',
    selectedServer: null,
    learnedServers: [],
    activeServer: 'https://own.example.com',
    enrollments: { 'https://own.example.com': { peer: { address: '10.66.0.7/32' }, server: { name: 'Стрекоза' } } },
    installedConfig: 'fingerprint',
    secrets: { privateKey: 'PRIV', enrollKey: 'INVITE', presharedKeys: { 'https://own.example.com': 'PSK' } },
  });
  // The new format is on disk straight away, still encrypted, and reads back the same.
  const raw = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  assert.equal(JSON.parse(raw).version, 2);
  assert.equal('enrollment' in JSON.parse(raw), false);
  assert.ok(!raw.includes('PSK') && !raw.includes('PRIV'));
  assert.deepEqual(createStore({ dir, ...cipher }).load(), state);
});

test('migration: a version 1 file of a baked-in build is filed under the first baked-in server', (t) => {
  const dir = tempDir(t);
  writeV1(dir, { server: null });
  const state = createStore({ dir, legacyServerUrl: 'https://baked.example.com' }).load();
  assert.equal(state.server, null);
  assert.equal(state.activeServer, 'https://baked.example.com');
  assert.deepEqual(Object.keys(state.enrollments), ['https://baked.example.com']);
  assert.deepEqual(state.secrets, { privateKey: 'PRIV', enrollKey: 'INVITE', presharedKeys: { 'https://baked.example.com': 'PSK' } });
  assert.equal(state.installedConfig, 'fingerprint');
});

test('migration: without any server URL the old enrollment is dropped, the device key is kept', (t) => {
  const dir = tempDir(t);
  writeV1(dir, { server: null });
  const state = createStore({ dir }).load();
  assert.deepEqual(state.enrollments, {});
  assert.equal(state.activeServer, null);
  assert.equal(state.installedConfig, null);
  assert.deepEqual(state.secrets, { privateKey: 'PRIV', enrollKey: 'INVITE', presharedKeys: {} });
  assert.equal(state.autoConnect, false);
});

test('migration: a version 1 file whose secrets cannot be read loses the identity only', (t) => {
  const dir = tempDir(t);
  writeV1(dir, { server: { url: 'https://own.example.com' }, encrypt: cipher.encrypt });
  const state = createStore({ dir, encrypt: cipher.encrypt, decrypt: () => { throw new Error('key unavailable'); } }).load();
  assert.deepEqual(state.enrollments, {});
  assert.deepEqual(state.secrets, { privateKey: null, enrollKey: null, presharedKeys: {} });
  assert.deepEqual(state.server, { url: 'https://own.example.com' });
  assert.equal(state.autoConnect, false);
});

test('get() hands out copies', (t) => {
  const store = createStore({ dir: tempDir(t) });
  store.load();
  store.get().secrets.privateKey = 'tampered';
  assert.equal(store.get().secrets.privateKey, null);
});
