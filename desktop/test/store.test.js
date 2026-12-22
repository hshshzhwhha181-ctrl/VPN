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
    server: null,
    enrollment: null,
    installedConfig: null,
    secrets: { privateKey: null, enrollKey: null, presharedKey: null },
  });
});

test('round-trips state through the file, creating the directory', (t) => {
  const dir = path.join(tempDir(t), 'nested', 'userData');
  const first = createStore({ dir });
  first.load();
  first.update({ autoConnect: false, server: { url: 'https://vpn.example.com' }, secrets: { privateKey: 'PRIV' } });
  first.update({ secrets: { enrollKey: 'KEY' }, installedConfig: 'abc' });

  const second = createStore({ dir });
  assert.deepEqual(second.load(), {
    autoConnect: false,
    server: { url: 'https://vpn.example.com' },
    enrollment: null,
    installedConfig: 'abc',
    secrets: { privateKey: 'PRIV', enrollKey: 'KEY', presharedKey: null },
  });
  assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'no temporary files left behind');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'state.json')).mode & 0o777, 0o600);
});

test('secrets are encrypted on disk when the OS offers encryption', (t) => {
  const dir = tempDir(t);
  const store = createStore({ dir, ...cipher });
  store.load();
  store.update({ secrets: { privateKey: 'VERY-SECRET-KEY', enrollKey: 'INVITE' } });
  const raw = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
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

test('undecryptable secrets drop the identity and its enrollment, keep the settings', (t) => {
  const dir = tempDir(t);
  const store = createStore({ dir, ...cipher });
  store.load();
  store.update({
    autoConnect: false,
    server: { url: 'https://vpn.example.com' },
    enrollment: { peer: {}, server: {} },
    installedConfig: 'abc',
    secrets: { privateKey: 'PRIV' },
  });
  const broken = createStore({ dir, encrypt: cipher.encrypt, decrypt: () => { throw new Error('key unavailable'); } });
  const state = broken.load();
  assert.equal(state.secrets.privateKey, null);
  assert.equal(state.enrollment, null);
  assert.equal(state.installedConfig, null);
  assert.equal(state.autoConnect, false);
  assert.deepEqual(state.server, { url: 'https://vpn.example.com' });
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
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, autoConnect: false, surprise: 1, secrets: { scheme: 'plain', data: '{}' } }));
  assert.equal('surprise' in createStore({ dir }).load(), false);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 99, autoConnect: false }));
  assert.equal(createStore({ dir }).load().autoConnect, true);
});

test('fields of the wrong type fall back to defaults', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    version: 1, autoConnect: 'no', server: 'https://vpn.example.com', enrollment: [1], installedConfig: 7,
    secrets: { scheme: 'plain', data: '{"privateKey":"PRIV"}' },
  }));
  const state = createStore({ dir }).load();
  assert.equal(state.autoConnect, true);
  assert.equal(state.server, null);
  assert.equal(state.enrollment, null);
  assert.equal(state.installedConfig, null);
  assert.equal(state.secrets.privateKey, 'PRIV');
});

test('get() hands out copies', (t) => {
  const store = createStore({ dir: tempDir(t) });
  store.load();
  store.get().secrets.privateKey = 'tampered';
  assert.equal(store.get().secrets.privateKey, null);
});
