'use strict';

// The Electron-free parts of the app shell.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseRequest, IpcError } = require('../src/shell/ipc');
const { normalizeBuildConfig, loadBuildConfig } = require('../src/shell/build-config');
const { STATUS_TEXT, statusLabel, serverMenu, menuKey } = require('../src/shell/tray');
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
  assert.deepEqual(parseRequest('setAdblock', { enabled: true }), { method: 'setAdblock', args: [true] });
  assert.deepEqual(parseRequest('testServers'), { method: 'testServers', args: [] });
  assert.deepEqual(parseRequest('refreshServers'), { method: 'refreshServers', args: [] });
  assert.deepEqual(parseRequest('selectServer', { url: null }), { method: 'selectServer', args: [null] });
  assert.deepEqual(parseRequest('selectServer', { url: 'https://B.example.com/' }), { method: 'selectServer', args: ['https://b.example.com'] });
  assert.deepEqual(parseRequest('selectServer', { url: 'http://127.0.0.1:18201' }).args, ['http://127.0.0.1:18201']);
});

test('ipc: rejects everything else with a Russian message', () => {
  const bad = [
    ['remove'], ['__proto__'], [undefined], [42], ['getState '],
    ['setAutoConnect'], ['setAutoConnect', { enabled: 'yes' }], ['setAutoConnect', [true]],
    ['setAdblock'], ['setAdblock', { enabled: 1 }], ['setAdblock', true], ['bypassWhitelist'], ['setBypassApps', {}],
    ['setServer'], ['setServer', { url: '' }], ['setServer', { url: 'file:///etc/passwd' }], ['setServer', { url: 'javascript:alert(1)' }],
    ['setServer', { url: 'https://vpn.example.com', enrollKey: { a: 1 } }], ['setServer', { url: 'x'.repeat(5000) }],
    ['openExternal'], ['openExternal', { url: 'file:///etc/passwd' }], ['openExternal', { url: 'javascript:alert(1)' }],
    ['openExternal', { url: 'strekoza://connect?server=x' }], ['openExternal', { url: 'C:\\Windows\\System32\\calc.exe' }],
    ['openExternal', { url: 'https://example.com/\nfoo' }], ['openExternal', { url: 7 }], ['openExternal', 'https://example.com'],
    ['selectServer'], ['selectServer', {}], ['selectServer', null], ['selectServer', 'https://b.example.com'], ['selectServer', { url: undefined }],
    ['selectServer', { url: '' }], ['selectServer', { url: 'auto' }], ['selectServer', { url: 'b.example.com' }], ['selectServer', { url: 7 }],
    ['selectServer', { url: 'file:///etc/passwd' }], ['selectServer', { url: 'https://u:p@b.example.com' }], ['selectServer', { url: 'https://b.example.com\n' }],
    ['selectServer', { url: ['https://b.example.com'] }],
  ];
  for (const [method, payload] of bad) {
    assert.throws(() => parseRequest(method, payload), (err) => err instanceof IpcError && /[А-Яа-я]/.test(err.message), JSON.stringify([method, payload]));
  }
});

test('build config: validates and normalises the baked-in values', () => {
  const key = generateKeyPair().publicKey;
  assert.deepEqual(normalizeBuildConfig({ serverUrl: 'vpn.example.com', enrollKey: 'K', serverPublicKey: key }), {
    serverUrls: ['https://vpn.example.com'], enrollKey: 'K', serverPublicKeys: [key],
  });
  assert.deepEqual(normalizeBuildConfig({ serverUrl: 'https://vpn.example.com' }), { serverUrls: ['https://vpn.example.com'], enrollKey: null, serverPublicKeys: [] });
  assert.deepEqual(normalizeBuildConfig({}), {}, 'no server: developer build');
  assert.deepEqual(normalizeBuildConfig({ enrollKey: 'K' }), {});
  assert.throws(() => normalizeBuildConfig({ serverUrl: 'ftp://x' }));
  assert.throws(() => normalizeBuildConfig({ serverUrl: 'https://vpn.example.com', serverPublicKey: 'short' }));
});

test('build config: server and key lists; the single-value names are aliases that come second', () => {
  const [k1, k2, k3] = [1, 2, 3].map(() => generateKeyPair().publicKey);
  assert.deepEqual(
    normalizeBuildConfig({
      serverUrls: ' a.example.com, https://b.example.com:8443/ ,,http://10.0.0.5:8080',
      serverUrl: 'https://c.example.com, a.example.com',
      enrollKey: 'K',
      serverPublicKeys: `${k1}, ${k2}`,
      serverPublicKey: `${k3},${k1}`,
    }),
    {
      serverUrls: ['https://a.example.com', 'https://b.example.com:8443', 'http://10.0.0.5:8080', 'https://c.example.com'],
      enrollKey: 'K',
      serverPublicKeys: [k1, k2, k3],
    },
  );
  // The written file holds arrays; they are accepted as they are.
  assert.deepEqual(normalizeBuildConfig({ serverUrls: ['https://a.example.com', 'b.example.com'], serverPublicKeys: [k1] }), {
    serverUrls: ['https://a.example.com', 'https://b.example.com'], enrollKey: null, serverPublicKeys: [k1],
  });
  const many = Array.from({ length: 17 }, (_, i) => `https://s${i}.example.com`);
  assert.throws(() => normalizeBuildConfig({ serverUrls: many }), /16/);
  assert.equal(normalizeBuildConfig({ serverUrls: many.slice(0, 16) }).serverUrls.length, 16);
  assert.throws(() => normalizeBuildConfig({ serverUrls: 'https://a.example.com, ftp://b.example.com' }));
  assert.throws(() => normalizeBuildConfig({ serverUrls: 'https://a.example.com', serverPublicKeys: `${k1},short` }));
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
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { serverUrls: ['https://vpn.example.com:8443'], enrollKey: 'INVITE', serverPublicKeys: [key] });

  const key2 = generateKeyPair().publicKey;
  const several = run({
    VPN_SERVER_URLS: 'https://a.example.com,https://b.example.com', VPN_SERVER_URL: 'https://c.example.com',
    VPN_ENROLL_KEY: 'INVITE', VPN_SERVER_PUBKEYS: `${key},${key2}`,
  });
  assert.equal(several.status, 0, several.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), {
    serverUrls: ['https://a.example.com', 'https://b.example.com', 'https://c.example.com'], enrollKey: 'INVITE', serverPublicKeys: [key, key2],
  });
  assert.deepEqual(loadBuildConfig(out), JSON.parse(fs.readFileSync(out, 'utf8')), 'the app reads back what the script wrote');
  assert.equal(run({ VPN_SERVER_URLS: 'https://a.example.com,ftp://b.example.com' }).status, 1);

  const placed = { VPN_SERVER_URLS: 'http://192.0.2.1,http://192.0.2.2,http://192.0.2.3' };
  assert.equal(run({ ...placed, VPN_SERVER_LOCATIONS: 'Stockholm, ,Frankfurt am Main' }).status, 0);
  assert.deepEqual(loadBuildConfig(out).serverLocations, { 'http://192.0.2.1': 'Stockholm', 'http://192.0.2.3': 'Frankfurt am Main' });
  assert.equal(run({ ...placed, VPN_SERVER_LOCATIONS: 'a,b,c,d' }).status, 1, 'more places than servers');
  assert.equal(run({ VPN_SERVER_URLS: 'http://192.0.2.1,http://192.0.2.1/,http://192.0.2.2', VPN_SERVER_LOCATIONS: 'Stockholm,Stockholm,Riga' }).status, 0);
  assert.deepEqual(loadBuildConfig(out).serverLocations, { 'http://192.0.2.1': 'Stockholm', 'http://192.0.2.2': 'Riga' }, 'an address given twice does not shift the places');

  const invalid = run({ VPN_SERVER_URL: 'https://vpn.example.com', VPN_SERVER_PUBKEY: 'nope' });
  assert.equal(invalid.status, 1);

  assert.equal(run({}).status, 0);
  assert.equal(fs.existsSync(out), false);
});

test('tray: the status line names the server while it is in use', () => {
  const server = { url: 'https://a.example.com', name: 'Стрекоза', location: 'Амстердам' };
  assert.equal(statusLabel({ status: 'connected', server }), 'Стрекоза VPN: подключено — Нидерланды, Амстердам');
  assert.equal(statusLabel({ status: 'connecting', server: { ...server, location: '' } }), 'Стрекоза VPN: подключение… — Стрекоза');
  assert.equal(statusLabel({ status: 'connected', server: { url: 'https://a.example.com:8443', name: null, location: null } }), 'Стрекоза VPN: подключено — Сервер', 'an address is never shown');
  assert.equal(statusLabel({ status: 'disconnected', server }), 'Стрекоза VPN: отключено');
  assert.equal(statusLabel({ status: 'error', server }), 'Стрекоза VPN: ошибка');
  assert.equal(statusLabel({ status: 'error', error: { code: 'all_servers_down' }, server }), 'Стрекоза VPN: ошибка');
  assert.equal(statusLabel({ status: 'error', error: { code: 'offline' }, server }), 'Стрекоза VPN: нет интернета');
  assert.equal(statusLabel({ status: 'error', error: { code: 'whitelist' }, server }), 'Стрекоза VPN: сеть пропускает только избранные сайты');
  assert.equal(statusLabel({ status: 'setup', server: null }), 'Стрекоза VPN: нужен адрес сервера');
  for (const status of Object.keys(STATUS_TEXT)) assert.doesNotMatch(statusLabel({ status, server }), /undefined/);
});

test('tray: the "Сервер" submenu appears with more than one server and reflects the mode', () => {
  const a = { url: 'https://a.example.com', name: 'Альфа', location: 'Амстердам', latencyMs: 20, status: 'active' };
  const b = { url: 'https://b.example.com', name: 'Бета', location: null, latencyMs: null, status: 'down' };
  const c = { url: 'https://c.example.com', name: null, location: null, latencyMs: null, status: 'unknown' };
  assert.equal(serverMenu({ servers: [], serverMode: 'auto', server: null }, () => {}), null);
  assert.equal(serverMenu({ servers: [a], serverMode: 'auto', server: a }, () => {}), null, 'nothing to choose from');
  assert.equal(serverMenu({ serverMode: 'auto', server: null }, () => {}), null);

  const picked = [];
  const auto = serverMenu({ servers: [a, b, c], serverMode: 'auto', server: a }, (url) => picked.push(url));
  assert.equal(auto.label, 'Сервер');
  assert.deepEqual(auto.submenu.map((item) => item.label ?? item.type), ['Авто', 'separator', 'Нидерланды, Амстердам', 'Бета (недоступен)', 'Сервер']);
  assert.deepEqual(auto.submenu.filter((item) => item.type === 'radio').map((item) => item.checked), [true, false, false, false]);
  auto.submenu[0].click();
  auto.submenu[3].click();
  assert.deepEqual(picked, [null, 'https://b.example.com']);

  const alike = serverMenu({ servers: [c, a, { ...c, url: 'http://10.0.0.9' }, { ...a, url: 'https://d.example.com' }], serverMode: 'auto', server: a }, () => {});
  assert.deepEqual(alike.submenu.slice(2).map((item) => item.label), ['Сервер 1', 'Нидерланды, Амстердам · 1', 'Сервер 2', 'Нидерланды, Амстердам · 2']);

  const second = { ...a, url: 'https://d.example.com' };
  assert.equal(statusLabel({ status: 'connected', server: second, servers: [a, second] }), 'Стрекоза VPN: подключено — Нидерланды, Амстердам · 2');

  const manual = serverMenu({ servers: [a, b, c], serverMode: 'manual', server: b }, () => {});
  assert.deepEqual(manual.submenu.filter((item) => item.type === 'radio').map((item) => item.checked), [false, false, true, false]);
});

test('tray: the menu is rebuilt only when something it shows changes', () => {
  const a = { url: 'https://a.example.com', name: 'Альфа', location: '', latencyMs: 20, status: 'active' };
  const b = { url: 'https://b.example.com', name: 'Бета', location: '', latencyMs: 35, status: 'available' };
  const state = { status: 'connected', autoConnect: true, serverMode: 'auto', server: a, servers: [a, b], stats: { rxBytes: 1 } };
  const key = menuKey(state);
  assert.equal(menuKey({ ...state, stats: { rxBytes: 999 }, servers: [{ ...a, latencyMs: 21 }, { ...b, latencyMs: 80 }] }), key, 'traffic and latency are not in the menu');
  assert.notEqual(menuKey({ ...state, serverMode: 'manual' }), key);
  assert.notEqual(menuKey({ ...state, servers: [a, { ...b, status: 'down' }] }), key);
  assert.notEqual(menuKey({ ...state, server: b }), key);
  assert.notEqual(menuKey({ ...state, status: 'connecting' }), key);
  assert.equal(menuKey({ ...state, pingMs: 34, pingAt: 5, testing: true }), key, 'neither are pings');
});

test('autostart: desktop entry starts the app hidden and survives odd paths', () => {
  const entry = desktopEntry('/opt/Strekoza VPN/strekoza-vpn');
  assert.match(entry, /^\[Desktop Entry\]\nType=Application\n/);
  assert.match(entry, /^Exec="\/opt\/Strekoza VPN\/strekoza-vpn" --hidden$/m);
  assert.match(entry, /^Name\[ru\]=Стрекоза VPN$/m);
  assert.match(desktopEntry('/home/u/100%/a"b$c`d\\e.AppImage'), /^Exec="\/home\/u\/100%%\/a\\"b\\\$c\\`d\\\\e\.AppImage" --hidden$/m);
});

test('window: a hidden start creates none until it is opened from the tray', (t) => {
  // A window that was never shown counts as visible in Electron, so its page would play video to nobody.
  const launch = (args = [], env = {}) => {
    const helper = path.join(__dirname, 'helpers', 'fake-electron.js');
    const run = spawnSync(process.execPath, [helper, tempDir(t), ...args], {
      env: { ...process.env, STREKOZA_DRIVER: 'mock', STREKOZA_BUILD_CONFIG: path.join(tempDir(t), 'absent.json'), ...env },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  assert.deepEqual(launch(), { atStart: [true], opened: [true] });
  assert.deepEqual(launch(['--hidden']), { atStart: [], opened: [true] });
  assert.deepEqual(launch(['--hidden'], { FAKE_NO_TRAY: '1' }), { atStart: [true], opened: null }, 'no tray: the window is the only sign of the app');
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

  interfaces = { ...interfaces, veth1a2b: [{ address: 'fe80::1c2d:3eff:fe4f:5a6b', internal: false }] };
  t.mock.timers.tick(1000);
  assert.equal(changes, 2, 'a container starting is not a network change');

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
