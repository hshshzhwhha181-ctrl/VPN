'use strict';

// The Electron-free parts of the app shell.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseRequest, IpcError } = require('../src/shell/ipc');
const { normalizeBuildConfig, loadBuildConfig } = require('../src/shell/build-config');
const { desktopEntry } = require('../src/shell/autostart');
const { watchNetwork } = require('../src/shell/netwatch');
const { resolvePaths, isFileUrlInside } = require('../src/shell/paths');
const { pathToFileURL } = require('node:url');
const { generateKeyPair } = require('../src/core/keys');
const { tempDir } = require('./helpers/fixtures');

test('ipc: accepts exactly the contract methods with well-formed payloads', () => {
  assert.deepEqual(parseRequest('getState'), { method: 'getState', args: [] });
  assert.deepEqual(parseRequest('connect', undefined), { method: 'connect', args: [] });
  assert.deepEqual(parseRequest('disconnect', null), { method: 'disconnect', args: [] });
  assert.deepEqual(parseRequest('setAutoConnect', { enabled: false }), { method: 'setAutoConnect', args: [false] });
  assert.deepEqual(
    parseRequest('setServer', { url: 'vpn.example.com/path', enrollKey: 'K' }),
    { method: 'setServer', args: ['https://vpn.example.com', 'K'] },
  );
  assert.deepEqual(parseRequest('setServer', { url: 'http://10.0.0.5:8080', enrollKey: null }).args, ['http://10.0.0.5:8080', null]);
  assert.deepEqual(parseRequest('openExternal', { url: 'https://example.com/a?b=1' }).args, ['https://example.com/a?b=1']);
});

test('ipc: rejects everything else with a Russian message', () => {
  const bad = [
    ['remove'], ['__proto__'], [undefined], [42], ['getState '],
    ['setAutoConnect'], ['setAutoConnect', { enabled: 'yes' }], ['setAutoConnect', [true]],
    ['setServer'], ['setServer', { url: '' }], ['setServer', { url: 'file:///etc/passwd' }], ['setServer', { url: 'javascript:alert(1)' }],
    ['setServer', { url: 'https://vpn.example.com', enrollKey: { a: 1 } }], ['setServer', { url: 'x'.repeat(5000) }],
    ['openExternal'], ['openExternal', { url: 'file:///etc/passwd' }], ['openExternal', { url: 'javascript:alert(1)' }],
    ['openExternal', { url: 'strekoza://connect?server=x' }], ['openExternal', { url: 'C:\\Windows\\System32\\calc.exe' }],
    ['openExternal', { url: 'https://example.com/\nfoo' }], ['openExternal', { url: 7 }], ['openExternal', 'https://example.com'],
  ];
  for (const [method, payload] of bad) {
    assert.throws(() => parseRequest(method, payload), (err) => err instanceof IpcError && /[А-Яа-я]/.test(err.message), JSON.stringify([method, payload]));
  }
});

test('build config: validates and normalises the baked-in values', () => {
  const key = generateKeyPair().publicKey;
  assert.deepEqual(normalizeBuildConfig({ serverUrl: 'vpn.example.com', enrollKey: 'K', serverPublicKey: key }), {
    serverUrl: 'https://vpn.example.com', enrollKey: 'K', serverPublicKey: key,
  });
  assert.deepEqual(normalizeBuildConfig({ serverUrl: 'https://vpn.example.com' }), { serverUrl: 'https://vpn.example.com', enrollKey: null, serverPublicKey: null });
  assert.deepEqual(normalizeBuildConfig({}), {}, 'no server: developer build');
  assert.deepEqual(normalizeBuildConfig({ enrollKey: 'K' }), {});
  assert.throws(() => normalizeBuildConfig({ serverUrl: 'ftp://x' }));
  assert.throws(() => normalizeBuildConfig({ serverUrl: 'https://vpn.example.com', serverPublicKey: 'short' }));
});

test('build config: a missing file means "no server baked in"', (t) => {
  assert.deepEqual(loadBuildConfig(path.join(tempDir(t), 'absent.json')), {});
});

test('write-build-config script: writes the file from the environment, removes it without a server', (t) => {
  // The script writes next to the sources, so run a copy of the relevant files in a temp tree.
  const root = tempDir(t);
  for (const file of ['scripts/write-build-config.js', 'src/shell/build-config.js', 'src/core/validate.js', 'src/core/invite.js']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(root, file));
  }
  const run = (env) => spawnSync(process.execPath, [path.join(root, 'scripts/write-build-config.js')], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  const out = path.join(root, 'build-config.json');
  const key = generateKeyPair().publicKey;

  assert.equal(run({ VPN_SERVER_URL: 'vpn.example.com:8443', VPN_ENROLL_KEY: 'INVITE', VPN_SERVER_PUBKEY: key }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { serverUrl: 'https://vpn.example.com:8443', enrollKey: 'INVITE', serverPublicKey: key });

  const invalid = run({ VPN_SERVER_URL: 'https://vpn.example.com', VPN_SERVER_PUBKEY: 'nope' });
  assert.equal(invalid.status, 1);

  assert.equal(run({}).status, 0);
  assert.equal(fs.existsSync(out), false);
});

test('autostart: desktop entry starts the app hidden and survives odd paths', () => {
  const entry = desktopEntry('/opt/Strekoza VPN/strekoza-vpn');
  assert.match(entry, /^\[Desktop Entry\]\nType=Application\n/);
  assert.match(entry, /^Exec="\/opt\/Strekoza VPN\/strekoza-vpn" --hidden$/m);
  assert.match(entry, /^Name\[ru\]=Стрекоза VPN$/m);
  assert.match(desktopEntry('/home/u/100%/a"b$c`d\\e.AppImage'), /^Exec="\/home\/u\/100%%\/a\\"b\\\$c\\`d\\\\e\.AppImage" --hidden$/m);
});

test('netwatch: reports address changes, ignores the tunnel interface', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let interfaces = { lo: [{ address: '127.0.0.1', internal: true }], eth0: [{ address: '192.168.1.5', internal: false }] };
  let changes = 0;
  const stop = watchNetwork({ onChange: () => { changes += 1; }, ignore: 'strekoza', intervalMs: 1000, read: () => interfaces });

  t.mock.timers.tick(3000);
  assert.equal(changes, 0);

  interfaces = { ...interfaces, strekoza: [{ address: '10.66.0.7', internal: false }] };
  t.mock.timers.tick(1000);
  assert.equal(changes, 0, 'the tunnel coming up is not a network change');

  interfaces = { ...interfaces, eth0: [{ address: '10.0.0.9', internal: false }] };
  t.mock.timers.tick(1000);
  assert.equal(changes, 1);

  delete interfaces.eth0;
  interfaces.wlan0 = [{ address: '172.16.0.4', internal: false }];
  t.mock.timers.tick(1000);
  assert.equal(changes, 2);

  stop();
  interfaces = {};
  t.mock.timers.tick(5000);
  assert.equal(changes, 2);
});

test('paths: development and packaged layouts', () => {
  const desktopDir = path.resolve(__dirname, '..');
  const dev = resolvePaths({ packaged: false, resourcesPath: '/ignored', env: {} });
  assert.equal(dev.uiIndex, path.resolve(desktopDir, '..', 'web', 'app', 'index.html'));
  assert.equal(dev.driverResources, path.join(desktopDir, 'resources'));

  const packaged = resolvePaths({ packaged: true, resourcesPath: '/opt/app/resources', env: { STREKOZA_UI_ROOT: '/tmp/evil' } });
  assert.equal(packaged.uiIndex, path.join('/opt/app/resources', 'web', 'app', 'index.html'));
  assert.equal(packaged.driverResources, '/opt/app/resources');

  assert.equal(resolvePaths({ packaged: false, resourcesPath: '', env: { STREKOZA_UI_ROOT: '/tmp/ui' } }).uiRoot, path.resolve('/tmp/ui'));
});

test('paths: only file URLs inside the UI directory count as the app', (t) => {
  const root = path.join(tempDir(t), 'Strekoza VPN', 'Пользователь', 'web');
  const inside = (relative) => pathToFileURL(path.join(root, relative)).href;
  assert.equal(isFileUrlInside(root, inside('app/index.html')), true);
  assert.equal(isFileUrlInside(root, `${inside('app/index.html')}?x=1#frag`), true);
  assert.equal(isFileUrlInside(root, inside('shared/fonts/a.woff2')), true);
  assert.equal(isFileUrlInside(root, pathToFileURL(root).href), false, 'the directory itself is not a page');
  assert.equal(isFileUrlInside(root, pathToFileURL(path.join(root, '..', 'secret.txt')).href), false);
  assert.equal(isFileUrlInside(root, `${pathToFileURL(root).href}/app/%2e%2e/%2e%2e/secret.txt`), false);
  assert.equal(isFileUrlInside(root, pathToFileURL(`${root}-evil/app/index.html`).href), false, 'a sibling with the same prefix');
  assert.equal(isFileUrlInside(root, 'file:///etc/passwd'), false);
  for (const other of ['https://example.com/app/index.html', 'data:text/html,hi', 'about:blank', 'not a url', '']) {
    assert.equal(isFileUrlInside(root, other), false, other);
  }
});
