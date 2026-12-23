// Unit tests for web/app/js/bridge.js. Run: node --test "tests/web/**/*.test.js"
// The pure parts (invite parsing, state normalisation) are required directly;
// window.VPN and the native adapters run in a node:vm context with a fake window.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BRIDGE = path.join(__dirname, '../../../web/app/js/bridge.js');
const { parseInvite, normalizeState, normalizeDirectList } = require(BRIDGE);
const SOURCE = fs.readFileSync(BRIDGE, 'utf8');

// Boots the bridge the way a webview does and returns its window.
function boot(extra, search) {
  const window = Object.assign({
    document: { hidden: false, addEventListener() {} },
    location: { protocol: 'https:', origin: 'https://vpn.example.com', search: search || '' },
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
    // The demo back end keeps timers running; they must not hold the test process open
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    setInterval: (fn, ms) => setInterval(fn, ms).unref(),
    clearTimeout,
    clearInterval,
    URL
  }, extra);
  window.window = window;
  vm.runInNewContext(SOURCE, window, { filename: 'bridge.js' });
  return window;
}

function fakeElectron(state) {
  const calls = [];
  const native = {
    platform: 'linux',
    invoke(method, payload) {
      calls.push(payload === undefined ? [method] : [method, payload]);
      return Promise.resolve(method === 'getState' ? state : undefined);
    },
    onState(callback) {
      native.push = callback;
    }
  };
  return { native, calls };
}

function fakeAndroid(state) {
  const calls = [];
  const record = (name) => function () {
    assert.equal(this, android, name + ' must be called on the injected object');
    calls.push([name].concat(Array.prototype.slice.call(arguments)));
  };
  const android = {
    getState() { return JSON.stringify(state); },
    connect: record('connect'),
    disconnect: record('disconnect'),
    setAutoConnect: record('setAutoConnect'),
    setServer: record('setServer'),
    selectServer: record('selectServer'),
    refreshServers: record('refreshServers'),
    openExternal: record('openExternal')
  };
  return { android, calls };
}

// Values made in the vm context have another Object.prototype
const plain = (value) => JSON.parse(JSON.stringify(value));

test('parseInvite: plain https address', () => {
  assert.deepEqual(parseInvite('https://vpn.example.com'), { url: 'https://vpn.example.com', enrollKey: null });
  assert.deepEqual(parseInvite('https://vpn.example.com/'), { url: 'https://vpn.example.com', enrollKey: null });
  assert.deepEqual(parseInvite('  https://VPN.Example.com:8443  '), { url: 'https://vpn.example.com:8443', enrollKey: null });
});

test('parseInvite: invite link with key in the fragment', () => {
  assert.deepEqual(parseInvite('https://vpn.example.com/#k=s3cretKEY'), { url: 'https://vpn.example.com', enrollKey: 's3cretKEY' });
  assert.deepEqual(parseInvite('https://vpn.example.com:8443/#k=a%2Fb%2Bc%3D'), { url: 'https://vpn.example.com:8443', enrollKey: 'a/b+c=' });
  assert.deepEqual(parseInvite('vpn.example.com/#k=abc+def'), { url: 'https://vpn.example.com', enrollKey: 'abc+def' });
  assert.deepEqual(parseInvite('https://vpn.example.com/#k='), { url: 'https://vpn.example.com', enrollKey: null });
});

test('parseInvite: bare host assumes https, explicit http is kept', () => {
  assert.deepEqual(parseInvite('vpn.example.com'), { url: 'https://vpn.example.com', enrollKey: null });
  assert.deepEqual(parseInvite('vpn.example.com:8443'), { url: 'https://vpn.example.com:8443', enrollKey: null });
  assert.deepEqual(parseInvite('203.0.113.7:8080'), { url: 'https://203.0.113.7:8080', enrollKey: null });
  assert.deepEqual(parseInvite('http://192.168.1.10:8080'), { url: 'http://192.168.1.10:8080', enrollKey: null });
  assert.deepEqual(parseInvite('localhost:18100'), { url: 'https://localhost:18100', enrollKey: null });
  assert.deepEqual(parseInvite('http://[::1]:8080'), { url: 'http://[::1]:8080', enrollKey: null });
});

test('parseInvite: path, query and default port are dropped', () => {
  assert.deepEqual(parseInvite('https://vpn.example.com:443/app/index.html?x=1'), { url: 'https://vpn.example.com', enrollKey: null });
});

test('parseInvite: internationalised host becomes punycode', () => {
  assert.deepEqual(parseInvite('впн.рф'), { url: 'https://xn--b1awf.xn--p1ai', enrollKey: null });
});

test('parseInvite: strekoza:// deep link', () => {
  assert.deepEqual(
    parseInvite('strekoza://connect?server=https%3A%2F%2Fvpn.example.com%3A8443&key=KEY123'),
    { url: 'https://vpn.example.com:8443', enrollKey: 'KEY123' }
  );
  assert.deepEqual(
    parseInvite('strekoza://connect?server=vpn.example.com'),
    { url: 'https://vpn.example.com', enrollKey: null }
  );
  assert.deepEqual(
    parseInvite('STREKOZA://connect/?key=K&server=http%3A%2F%2F10.0.0.2%3A8080'),
    { url: 'http://10.0.0.2:8080', enrollKey: 'K' }
  );
  // The explicit key parameter wins over a fragment inside the server value
  assert.deepEqual(
    parseInvite('strekoza://connect?server=https%3A%2F%2Fvpn.example.com%2F%23k%3Dinner&key=outer'),
    { url: 'https://vpn.example.com', enrollKey: 'outer' }
  );
  assert.deepEqual(
    parseInvite('strekoza://connect?server=https%3A%2F%2Fvpn.example.com%2F%23k%3Dinner'),
    { url: 'https://vpn.example.com', enrollKey: 'inner' }
  );
});

test('parseInvite: rejects bad input with a Russian message and a code', () => {
  const bad = [
    '', '   ', 'vpn example.com', 'ftp://vpn.example.com', 'https://', 'server', 'https://user:pass@vpn.example.com',
    'strekoza://connect', 'strekoza://connect?key=abc', 'strekoza://other?server=vpn.example.com',
    'https://vpn..example.com', 'https://-bad.example.com', 'vpn.example.com:99999', 'javascript:alert(1)',
    'https://exa_mple.com', '1.2.3.4.5', 'https://vpn.example.com/#k=' + 'x'.repeat(300)
  ];
  for (const input of bad) {
    assert.throws(() => parseInvite(input), (error) => {
      assert.equal(error.code, 'invalid_invite', `code for ${JSON.stringify(input)}`);
      assert.match(error.message, /[А-Яа-я]/, `Russian message for ${JSON.stringify(input)}`);
      return true;
    }, `should reject ${JSON.stringify(input)}`);
  }
  assert.throws(() => parseInvite(null), { code: 'invalid_invite' });
  assert.throws(() => parseInvite(undefined), { code: 'invalid_invite' });
});

test('normalizeState: fills every field from an empty object', () => {
  const state = normalizeState({}, 'android');
  assert.deepEqual(state, {
    status: 'disconnected',
    error: null,
    autoConnect: true,
    connectedSince: null,
    rxBytes: 0,
    txBytes: 0,
    lastHandshake: null,
    server: { url: null, name: null, location: null, endpoint: null },
    servers: [],
    serverMode: 'auto',
    assignedIp: null,
    pingMs: null,
    pingAt: null,
    weak: null,
    testing: false,
    step: null,
    features: [],
    adblock: false,
    holdOnBreak: false,
    pausedUntil: null,
    tunnelUp: null,
    direct: null,
    bypassRoute: false,
    networkType: null,
    appVersion: '',
    platform: 'android'
  });
});

test('normalizeState: non-object input becomes a visible bridge error', () => {
  for (const raw of [null, undefined, 'oops', 42]) {
    const state = normalizeState(raw, 'linux');
    assert.equal(state.status, 'error');
    assert.equal(state.error.code, 'bridge_error');
    assert.match(state.error.message, /[А-Яа-я]/);
  }
});

test('normalizeState: tolerates unknown and malformed values', () => {
  const state = normalizeState({
    status: 'warp-speed',
    error: 'boom',
    autoConnect: 'yes',
    connectedSince: 'now',
    rxBytes: -5,
    txBytes: NaN,
    lastHandshake: 0,
    server: 'nope',
    servers: 'all of them',
    serverMode: 'turbo',
    assignedIp: 7,
    appVersion: 3,
    platform: 'beos'
  }, 'windows');
  assert.equal(state.status, 'disconnected');
  assert.deepEqual(state.error, { code: 'unknown', message: 'boom', retrying: false });
  assert.deepEqual(state.servers, []);
  assert.equal(state.serverMode, 'auto');
  assert.equal(state.autoConnect, true);
  assert.equal(state.connectedSince, null);
  assert.equal(state.rxBytes, 0);
  assert.equal(state.txBytes, 0);
  assert.equal(state.lastHandshake, null);
  assert.deepEqual(state.server, { url: null, name: null, location: null, endpoint: null });
  assert.equal(state.assignedIp, null);
  assert.equal(state.appVersion, '');
  assert.equal(state.platform, 'windows');
});

test('normalizeState: keeps valid values and guarantees an error message', () => {
  const state = normalizeState({
    status: 'connected',
    autoConnect: false,
    connectedSince: 1700000000000,
    rxBytes: 1024,
    txBytes: 2048,
    lastHandshake: 1700000001000,
    server: { url: 'https://vpn.example.com', name: 'Домашний', location: 'Рига', endpoint: 'vpn.example.com:51820' },
    assignedIp: '10.66.0.9/32',
    appVersion: '1.2.3',
    platform: 'android'
  });
  assert.equal(state.status, 'connected');
  assert.equal(state.autoConnect, false);
  assert.equal(state.connectedSince, 1700000000000);
  assert.equal(state.server.location, 'Рига');
  assert.equal(state.assignedIp, '10.66.0.9/32');

  const failed = normalizeState({ status: 'error', error: { code: 'handshake_timeout' }, connectedSince: 5 });
  assert.equal(failed.error.code, 'handshake_timeout');
  assert.match(failed.error.message, /[А-Яа-я]/);
  assert.equal(failed.connectedSince, null);
  assert.equal(normalizeState({ status: 'error' }).error.code, 'unknown');
});

/* ---- Bridge v2: servers, serverMode, error.retrying ------------------------- */

const AMS = { url: 'https://ams.vpn.example.com', name: 'ams-1', location: 'Амстердам', latencyMs: 38, latencyAt: 1800000000000, status: 'active' };
const FRA = { url: 'https://fra.vpn.example.com', name: 'fra-1', location: 'Франкфурт', latencyMs: 51, latencyAt: 1800000000200, status: 'available' };
const HEL = { url: 'https://hel.vpn.example.com', name: 'hel-1', location: 'Хельсинки', latencyMs: null, latencyAt: null, status: 'down' };

test('normalizeState: a full v2 state passes through unchanged', () => {
  const state = normalizeState({
    status: 'connected',
    server: { url: AMS.url, name: 'ams-1', location: 'Амстердам', endpoint: 'ams.vpn.example.com:51820' },
    servers: [AMS, FRA, HEL],
    serverMode: 'manual'
  }, 'android');
  assert.deepEqual(state.servers, [AMS, FRA, HEL]);
  assert.equal(state.serverMode, 'manual');
});

test('normalizeState: setup never lists servers', () => {
  const state = normalizeState({ status: 'setup', servers: [AMS, FRA], server: { url: AMS.url } }, 'android');
  assert.deepEqual(state.servers, []);
  assert.equal(normalizeState({ status: 'setup' }, 'android').serverMode, 'auto');
});

test('normalizeState: a native without "servers" gets its one server as the list', () => {
  const server = { url: 'https://vpn.example.com', name: 'Домашний', location: 'Рига', endpoint: 'vpn.example.com:51820' };
  for (const [status, expected] of [['connected', 'active'], ['connecting', 'active'], ['disconnected', 'unknown'], ['error', 'unknown'], ['permission_required', 'unknown']]) {
    const state = normalizeState({ status, server });
    assert.deepEqual(state.servers, [{ url: server.url, name: 'Домашний', location: 'Рига', latencyMs: null, latencyAt: null, status: expected }], status);
    assert.equal(state.serverMode, 'auto');
  }
  // ...and nothing when it has no server either
  assert.deepEqual(normalizeState({ status: 'disconnected' }).servers, []);
  assert.deepEqual(normalizeState({ status: 'disconnected', servers: null, server: { name: 'x' } }).servers, []);
});

test('normalizeState: an empty list from a new native stays empty', () => {
  assert.deepEqual(normalizeState({ status: 'disconnected', server: { url: AMS.url }, servers: [] }).servers, []);
});

test('normalizeState: malformed server entries are dropped or repaired', () => {
  const state = normalizeState({
    status: 'connected',
    servers: [
      null,
      'https://vpn.example.com',
      7,
      [],
      {},
      { url: 7 },
      { url: '' },
      { url: 'ftp://vpn.example.com' },
      { url: 'javascript:alert(1)' },
      { url: 'https://has space.example.com' },
      { url: 'https://a.example.com', name: 5, location: {}, latencyMs: '40', status: 'warp' },
      { url: 'https://b.example.com', name: '  b-1  ', location: '', latencyMs: 41.6, latencyAt: 1800000000000, status: 'available' },
      { url: 'https://c.example.com', latencyMs: -3, latencyAt: 'вчера', status: 'down' },
      { url: 'https://d.example.com', latencyMs: Infinity, status: 'unknown' },
      { url: 'https://e.example.com', latencyMs: NaN },
      { url: 'http://10.0.0.2:8080', latencyMs: 0, status: 'available' }
    ]
  });
  assert.deepEqual(state.servers, [
    { url: 'https://a.example.com', name: null, location: null, latencyMs: null, latencyAt: null, status: 'unknown' },
    { url: 'https://b.example.com', name: 'b-1', location: null, latencyMs: 42, latencyAt: 1800000000000, status: 'available' },
    { url: 'https://c.example.com', name: null, location: null, latencyMs: null, latencyAt: null, status: 'down' },
    { url: 'https://d.example.com', name: null, location: null, latencyMs: null, latencyAt: null, status: 'unknown' },
    { url: 'https://e.example.com', name: null, location: null, latencyMs: null, latencyAt: null, status: 'unknown' },
    { url: 'http://10.0.0.2:8080', name: null, location: null, latencyMs: 0, latencyAt: null, status: 'available' }
  ]);
});

test('normalizeState: duplicates are dropped, one server is active, the list is capped', () => {
  const state = normalizeState({
    status: 'connected',
    servers: [AMS, Object.assign({}, AMS, { name: 'again' }), Object.assign({}, FRA, { status: 'active' }), HEL]
  });
  assert.deepEqual(state.servers.map((server) => [server.name, server.status]), [['ams-1', 'active'], ['fra-1', 'available'], ['hel-1', 'down']]);

  const many = [];
  for (let i = 0; i < 40; i++) {
    many.push({ url: 'https://s' + i + '.example.com', status: 'available' });
  }
  const capped = normalizeState({ status: 'disconnected', servers: many }).servers;
  assert.equal(capped.length, 16);
  assert.equal(capped[15].url, 'https://s15.example.com');
});

test('normalizeState: serverMode is manual only when the native says so', () => {
  assert.equal(normalizeState({ serverMode: 'manual' }).serverMode, 'manual');
  for (const value of [undefined, null, 'auto', 'MANUAL', true, 1, {}]) {
    assert.equal(normalizeState({ serverMode: value }).serverMode, 'auto', String(value));
  }
});

test('normalizeState: error.retrying is true only when stated', () => {
  const error = (raw) => normalizeState({ status: 'error', error: raw }).error;
  assert.equal(error({ code: 'no_handshake', message: 'Нет ответа.', retrying: true }).retrying, true);
  for (const value of [undefined, null, false, 'true', 1, {}]) {
    assert.equal(error({ code: 'no_handshake', retrying: value }).retrying, false, String(value));
  }
  assert.equal(error('boom').retrying, false);
  assert.equal(error(undefined).retrying, false);
  // an old native: the shape it sends still works, and nothing claims a retry
  assert.deepEqual(error({ code: 'handshake_timeout', message: 'Сервер не отвечает.' }), { code: 'handshake_timeout', message: 'Сервер не отвечает.', retrying: false });
});

test('normalizeState: the new error codes have Russian fallback messages', () => {
  const error = (raw) => normalizeState({ status: 'error', error: raw }).error;
  const down = error({ code: 'all_servers_down' });
  const update = error({ code: 'update_required' });
  assert.match(down.message, /сервер/i);
  assert.match(update.message, /обновите приложение/i);
  assert.notEqual(down.message, update.message);
  // the native's own wording wins
  assert.equal(error({ code: 'update_required', message: 'Обновите приложение до 2.0.' }).message, 'Обновите приложение до 2.0.');
  // no message promises a retry by itself
  for (const raw of [{ code: 'all_servers_down' }, { code: 'update_required' }, { code: 'whatever' }, undefined]) {
    assert.doesNotMatch(error(raw).message, /пробую/i);
  }
  // codes that look like object properties are just unknown codes
  assert.match(error({ code: 'constructor' }).message, /[А-Яа-я]/);
  assert.match(error({ code: 'toString' }).message, /[А-Яа-я]/);
});

/* ---- Bridge v3: live ping, ping test, features, white lists -------------------- */

test('normalizeState: the v3 fields pass through, only known features stay', () => {
  const state = normalizeState({
    status: 'connected', pingMs: 33.6, pingAt: 1700000002000, testing: true, features: ['tile', 'warp', 'adblock', 'tile', 7],
    adblock: true, bypassRoute: true, networkType: 'cellular'
  }, 'android');
  assert.equal(state.pingMs, 34);
  assert.equal(state.pingAt, 1700000002000);
  assert.equal(state.testing, true);
  assert.deepEqual(state.features, ['adblock', 'tile']);
  assert.equal(state.adblock, true);
  assert.equal(state.bypassRoute, true);
  assert.equal(state.networkType, 'cellular');
});

test('normalizeState: a live ping exists only while connected, a sample without an answer keeps its time', () => {
  assert.deepEqual([normalizeState({ status: 'connected', pingMs: null, pingAt: 5 })].map((s) => [s.pingMs, s.pingAt]), [[null, 5]]);
  for (const status of ['connecting', 'disconnected', 'error', 'disconnecting']) {
    const state = normalizeState({ status, pingMs: 30, pingAt: 5 });
    assert.equal(state.pingMs, null, status);
    assert.equal(state.pingAt, null, status);
  }
});

test('normalizeState: a tunnel can be weak only while connected, and only in the two known ways', () => {
  for (const weak of ['offline', 'servers']) {
    assert.equal(normalizeState({ status: 'connected', weak }).weak, weak);
    for (const status of ['connecting', 'disconnected', 'disconnecting', 'error', 'setup', 'permission']) {
      assert.equal(normalizeState({ status, weak }).weak, null, status);
    }
  }
  // an older native sends nothing at all
  for (const nonsense of [undefined, null, '', true, 1, 'OFFLINE', 'whitelist', {}, ['offline']]) {
    assert.equal(normalizeState({ status: 'connected', weak: nonsense }).weak, null, String(nonsense));
  }
});

test('normalizeState: malformed v3 values fall back to "off" and "unknown"', () => {
  const state = normalizeState({
    status: 'connected', pingMs: '30', pingAt: 'now', testing: 1, features: 'adblock', adblock: 'yes', bypassRoute: 1, networkType: 'pigeon', step: 'key'
  });
  assert.deepEqual([state.pingMs, state.pingAt, state.testing, state.features, state.adblock, state.bypassRoute, state.networkType, state.step], [null, null, false, [], false, false, null, null]);
});

test('normalizeState: a step is taken from the native only, and only while connecting', () => {
  assert.equal(normalizeState({ status: 'connecting', step: 'handshake' }).step, 'handshake');
  assert.equal(normalizeState({ status: 'connecting' }).step, null);
  assert.equal(normalizeState({ status: 'connecting', step: 'magic' }).step, null);
  assert.equal(normalizeState({ status: 'connected', step: 'handshake' }).step, null);
});

test('normalizeState: texts for the white list depend on the network', () => {
  const message = (networkType) => normalizeState({ status: 'error', error: { code: 'whitelist', retrying: true }, networkType }).error.message;
  assert.match(message('cellular'), /^Мобильный оператор/);
  // the operator is not blamed unless the network is known to be a mobile one
  for (const network of ['wifi', 'other', null, undefined]) {
    assert.match(message(network), /^Сеть пропускает/, String(network));
  }
  assert.match(normalizeState({ status: 'error', error: { code: 'offline' } }).error.message, /^Нет интернета/);
});

test('normalizeState: the white list keeps its shape, nonsense falls back to "nothing goes past"', () => {
  const direct = (raw) => normalizeState({ direct: raw }).direct;
  const full = { enabled: true, groups: { banks: true, markets: false, max: true }, apps: 4, sites: 350, own: ['example.ru', 'xn--e1afmkfd.xn--p1ai', 'пример.рф'], blocked: false };
  assert.deepEqual(direct(full), full);
  assert.deepEqual(direct({}), { enabled: false, groups: { banks: false, markets: false, max: false }, apps: 0, sites: 0, own: [], blocked: false });
  assert.deepEqual(direct({ enabled: 1, groups: { banks: 'yes', pets: true }, apps: 2.7, sites: -1, own: 'example.ru', blocked: 1 }), direct({ apps: 2 }));
  assert.deepEqual(direct({ own: ['example.ru', 'ru', '1.2.3.4', 'a b.ru', 'https://example.ru', 'x@example.ru', '.ru', 7, null] }).own, ['example.ru']);
  for (const none of [undefined, null, 'all', 1]) assert.equal(direct(none), null);
});

test('normalizeDirectList: an object or JSON text, every group in its place, bad entries dropped', () => {
  const raw = {
    groups: [
      { id: 'max', services: [{ name: 'Max', domains: ['max.example'] }] },
      { id: 'banks', services: [{ name: ' Банк ', domains: ['bank.example', 'банк.рф', 'no site', 5] }, { name: '' }, null, { name: 'Без сайта' }] },
      { id: 'pets', services: [{ name: 'Котики', domains: ['cat.example'] }] }
    ],
    apps: [
      { id: 'ru.example.bank', label: ' Банк ', group: 'banks', selected: true },
      { id: 'ru.example.bank', label: 'Ещё раз' },
      { id: 'ru.example.taxi', group: 'services' },
      { id: 'ru.example.cat', label: 'Котики', group: 'pets', selected: 'yes' },
      { id: 'bad id' }, { label: 'Без имени' }, null, 'ru.example'
    ]
  };
  const expected = {
    groups: [
      { id: 'banks', services: [{ name: 'Банк', domains: ['bank.example', 'банк.рф'] }, { name: 'Без сайта', domains: [] }] },
      { id: 'markets', services: [] },
      { id: 'max', services: [{ name: 'Max', domains: ['max.example'] }] }
    ],
    apps: [
      { id: 'ru.example.bank', label: 'Банк', group: 'banks', selected: true },
      { id: 'ru.example.taxi', label: 'ru.example.taxi', group: 'services', selected: false },
      { id: 'ru.example.cat', label: 'Котики', group: null, selected: false }
    ]
  };
  assert.deepEqual(normalizeDirectList(raw), expected);
  assert.deepEqual(normalizeDirectList(JSON.stringify(raw)), expected);
  for (const nonsense of [null, undefined, 'oops', '[]', [], {}, { groups: [] }, { apps: [] }]) assert.equal(normalizeDirectList(nonsense), null);
});

/* ---- window.VPN on the native adapters -------------------------------------- */

test('Electron adapter: selectServer and refreshServers go through invoke', async () => {
  const { native, calls } = fakeElectron({ status: 'connected', servers: [AMS, FRA], serverMode: 'auto', server: { url: AMS.url } });
  const { VPN } = boot({ strekozaNative: native });
  assert.equal(VPN.platform, 'desktop');

  assert.equal(await VPN.selectServer(FRA.url), undefined);
  await VPN.selectServer(null);
  await VPN.selectServer();
  await VPN.selectServer('');
  await VPN.refreshServers();
  assert.deepEqual(plain(calls), [
    ['selectServer', { url: FRA.url }],
    ['selectServer', { url: null }],
    ['selectServer', { url: null }],
    ['selectServer', { url: null }],
    ['refreshServers']
  ]);

  const state = await VPN.getState();
  assert.deepEqual(plain(state.servers), [AMS, FRA]);
  assert.equal(state.platform, 'linux');
});

test('Electron adapter: pushed states are normalised for subscribers', () => {
  const { native } = fakeElectron({});
  const { VPN } = boot({ strekozaNative: native });
  const seen = [];
  const unsubscribe = VPN.subscribe((state) => seen.push(plain(state)));
  native.push({ status: 'error', error: { code: 'all_servers_down', retrying: true }, servers: [Object.assign({}, AMS, { status: 'down' })], serverMode: 'manual' });
  native.push({ status: 'connected', server: { url: 'https://old.example.com', name: 'Старый' } });   // a native without v2 fields
  unsubscribe();
  native.push({ status: 'disconnected' });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].error.retrying, true);
  assert.equal(seen[0].serverMode, 'manual');
  assert.equal(seen[0].servers[0].status, 'down');
  assert.deepEqual(seen[1].servers, [{ url: 'https://old.example.com', name: 'Старый', location: null, latencyMs: null, latencyAt: null, status: 'active' }]);
  assert.equal(seen[1].serverMode, 'auto');
});

test('Android adapter: selectServer passes "" for automatic, refreshServers has no arguments', async () => {
  const { android, calls } = fakeAndroid({ status: 'connected', servers: [AMS, FRA], serverMode: 'manual', server: { url: AMS.url } });
  const window = boot({ StrekozaAndroid: android });
  const { VPN } = window;
  assert.equal(VPN.platform, 'android');

  await VPN.selectServer(FRA.url);
  await VPN.selectServer(null);
  await VPN.selectServer('');
  await VPN.refreshServers();
  await VPN.setAutoConnect(0);
  assert.deepEqual(calls, [
    ['selectServer', FRA.url],
    ['selectServer', ''],
    ['selectServer', ''],
    ['refreshServers'],
    ['setAutoConnect', false]
  ]);

  const state = await VPN.getState();
  assert.equal(state.serverMode, 'manual');
  assert.equal(state.servers.length, 2);

  // native pushes arrive as JSON text or as objects
  const seen = [];
  VPN.subscribe((pushed) => seen.push(pushed));
  window.__strekozaOnState(JSON.stringify({ status: 'connecting', servers: [FRA] }));
  window.__strekozaOnState({ status: 'connected', servers: [FRA] });
  window.__strekozaOnState('not json');
  assert.deepEqual(seen.map((pushed) => pushed.status), ['connecting', 'connected', 'error']);
  assert.equal(seen[2].error.code, 'bridge_error');
});

test('window.VPN.selectServer refuses anything that is not a server URL or null', async () => {
  for (const make of [() => fakeElectron({}), () => fakeAndroid({})]) {
    const fake = make();
    const { VPN } = boot(fake.native ? { strekozaNative: fake.native } : { StrekozaAndroid: fake.android });
    for (const value of ['fra-1', 'javascript:alert(1)', 'https://has space', 7, {}, true, 'file:///etc/passwd']) {
      await assert.rejects(VPN.selectServer(value), /selectServer/, JSON.stringify(value));
    }
    assert.deepEqual(fake.calls, []);
  }
});

test('an old native without the v2 methods rejects instead of throwing', async () => {
  const { android } = fakeAndroid({ status: 'connected', server: { url: 'https://old.example.com' } });
  delete android.selectServer;
  delete android.refreshServers;
  const { VPN } = boot({ StrekozaAndroid: android });
  await assert.rejects(VPN.selectServer(null));
  await assert.rejects(VPN.refreshServers());
  assert.equal((await VPN.getState()).servers.length, 1);

  const native = { invoke: (method) => (method === 'getState' ? Promise.resolve({ status: 'disconnected' }) : Promise.reject(new Error('No handler registered for ' + method))), onState() {} };
  const desktop = boot({ strekozaNative: native }).VPN;
  await assert.rejects(desktop.refreshServers(), /No handler/);
  assert.deepEqual(plain((await desktop.getState()).servers), []);
});

test('testServers: the new call where it exists, refreshServers otherwise', async () => {
  const phone = fakeAndroid({});
  const calls = [];
  phone.android.testServers = () => { calls.push('testServers'); };
  await boot({ StrekozaAndroid: phone.android }).VPN.testServers();
  assert.deepEqual(calls, ['testServers']);
  assert.deepEqual(phone.calls, []);

  const oldPhone = fakeAndroid({});
  await boot({ StrekozaAndroid: oldPhone.android }).VPN.testServers();
  assert.deepEqual(oldPhone.calls, [['refreshServers']]);

  const desktop = fakeElectron({});
  await boot({ strekozaNative: desktop.native }).VPN.testServers();
  assert.deepEqual(desktop.calls, [['testServers']]);

  const seen = [];
  const invoke = (method) => { seen.push(method); return method === 'testServers' ? Promise.reject(new Error('Неизвестная команда.')) : Promise.resolve(); };
  await boot({ strekozaNative: { invoke, onState() {} } }).VPN.testServers();
  assert.deepEqual(seen, ['testServers', 'refreshServers']);
});

test('adblock, tile and the way around reach the native', async () => {
  const { android } = fakeAndroid({});
  const calls = [];
  for (const name of ['setAdblock', 'setHoldOnBreak', 'addTile', 'bypassWhitelist']) {
    android[name] = (...args) => { calls.push([name, ...args]); };
  }
  const { VPN } = boot({ StrekozaAndroid: android });
  await VPN.setAdblock(1);
  await VPN.setHoldOnBreak(true);
  await VPN.addTile();
  await VPN.bypassWhitelist();
  assert.deepEqual(calls, [['setAdblock', true], ['setHoldOnBreak', true], ['addTile'], ['bypassWhitelist']]);

  const { native, calls: invoked } = fakeElectron({});
  await boot({ strekozaNative: native }).VPN.setAdblock(true);
  assert.deepEqual(plain(invoked), [['setAdblock', { enabled: true }]]);
});

test('requestDirect: answered through __strekozaOnDirect, rejects on nonsense and on an old native', async () => {
  const { android } = fakeAndroid({});
  let asked = 0;
  android.requestDirect = () => { asked++; };
  const window = boot({ StrekozaAndroid: android });
  const first = window.VPN.requestDirect();
  const second = window.VPN.requestDirect();
  window.__strekozaOnDirect('{"groups":[],"apps":[{"id":"ru.example.bank","label":"Банк","group":"banks","selected":true}]}');
  assert.deepEqual(plain((await first).apps), [{ id: 'ru.example.bank', label: 'Банк', group: 'banks', selected: true }]);
  assert.deepEqual(plain(await second), plain(await first));
  assert.equal(asked, 2);

  const broken = window.VPN.requestDirect();
  window.__strekozaOnDirect('oops');
  await assert.rejects(broken);
  window.__strekozaOnDirect({ groups: [], apps: [] });   // an answer nobody waits for is ignored
  await assert.rejects(boot({ StrekozaAndroid: fakeAndroid({}).android }).VPN.requestDirect());
});

test('setDirect: the choice reaches the native as one JSON text, nothing else does', async () => {
  const { android } = fakeAndroid({});
  const calls = [];
  android.setDirect = (...args) => { calls.push(args); };
  const { VPN } = boot({ StrekozaAndroid: android });
  const choice = { enabled: true, groups: { banks: true, markets: false, max: true }, apps: { 'ru.example.bank': false }, own: ['example.ru'] };
  await VPN.setDirect(choice);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 1);
  assert.deepEqual(JSON.parse(calls[0][0]), choice);
  const wrong = [undefined, null, {}, { ...choice, groups: null }, { ...choice, apps: { 'ru.example.bank': 'no' } }, { ...choice, apps: null }, { ...choice, own: 'example.ru' }, { ...choice, own: ['203.0.113.7'] }];
  for (const value of wrong) await assert.rejects(VPN.setDirect(value), { name: 'TypeError' }, JSON.stringify(value));
  assert.equal(calls.length, 1);
});

test('demo back end: live ping, features, ping test and up to ten servers', async (t) => {
  // The demo answers requestDirect after a moment, and boot() lets the process end meanwhile
  const hold = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(hold));

  const { VPN } = boot({}, '?state=connected&servers=10');
  const state = await VPN.getState();
  assert.equal(state.servers.length, 10);
  assert.equal(typeof state.pingMs, 'number');
  assert.equal(typeof state.pingAt, 'number');
  assert.deepEqual(plain(state.features), ['adblock', 'direct', 'tile', 'alwaysOn', 'report', 'hold', 'pause']);
  assert.equal((await boot({}, '?servers=99').VPN.getState()).servers.length, 10);
  assert.deepEqual(plain((await boot({}, '?features=adblock').VPN.getState()).features), ['adblock']);

  const pushed = [];
  VPN.subscribe((next) => pushed.push(next.testing));
  await VPN.testServers();
  assert.equal((await VPN.getState()).testing, true);
  assert.deepEqual(pushed, [true]);

  await VPN.setAdblock(true);
  assert.equal((await VPN.getState()).adblock, true);
  await VPN.addTile();
});

test('demo back end: the white list is filled and on from the start, a set takes its apps along', async (t) => {
  const hold = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(hold));

  const { VPN } = boot({}, '?state=connected');
  const list = await VPN.requestDirect();
  const before = (await VPN.getState()).direct;
  assert.deepEqual(plain(before.groups), { banks: true, markets: true, max: true });
  assert.ok(before.enabled && !before.blocked && list.groups.every((group) => group.services.length));
  assert.equal(before.sites, list.groups.reduce((sum, group) => sum + group.services.length, 0));
  const chosen = (apps) => plain(apps.filter((app) => app.selected).map((app) => app.id));
  assert.deepEqual(chosen(list.apps), plain(list.apps.filter((app) => app.group && app.group !== 'services').map((app) => app.id)));

  await VPN.setDirect({ enabled: true, groups: { banks: false, markets: true, max: true }, apps: { 'demo.max': false, 'demo.taxi': true }, own: ['example.ru'] });
  const after = (await VPN.getState()).direct;
  assert.deepEqual(chosen((await VPN.requestDirect()).apps), ['demo.market', 'demo.ads', 'demo.taxi']);
  assert.deepEqual([after.apps, after.own.length], [3, 1]);
  assert.ok(after.sites < before.sites);

  const blocked = (await boot({}, '?state=connected&blocked=1').VPN.getState()).direct;
  assert.deepEqual([blocked.blocked, blocked.apps, blocked.sites], [true, 0, 0]);
});

test('pause: minutes go to the native, nonsense does not; the demo shows until when', async () => {
  const calls = [];
  const android = { getState: () => '{"status":"connected","platform":"android"}', pause: (minutes) => calls.push(minutes) };
  const real = boot({ StrekozaAndroid: android }, '').VPN;
  await real.pause(15);
  for (const wrong of [0, 61, NaN, undefined]) await assert.rejects(real.pause(wrong), { name: 'TypeError' });
  assert.deepEqual(calls, [15]);

  const { VPN } = boot({}, '?state=connected');
  await VPN.pause(5);
  await new Promise((resolve) => { setTimeout(resolve, 1500); });
  const paused = await VPN.getState();
  assert.equal(paused.status, 'disconnected');
  assert.ok(Math.abs(paused.pausedUntil - Date.now() - 5 * 60000) < 3000);
  await VPN.disconnect();
  assert.equal((await VPN.getState()).pausedUntil, null);
});

test('normalizeState: a pause belongs to the disconnected state only', () => {
  assert.equal(normalizeState({ status: 'disconnected', pausedUntil: 1700000000000 }).pausedUntil, 1700000000000);
  assert.equal(normalizeState({ status: 'connecting', pausedUntil: 1700000000000 }).pausedUntil, null);
  for (const nonsense of [null, 'soon', -5, {}]) assert.equal(normalizeState({ status: 'disconnected', pausedUntil: nonsense }).pausedUntil, null);
});

test('demo back end: white list and offline, the way around only when asked for', async () => {
  const state = await boot({}, '?state=error&error=whitelist').VPN.getState();
  assert.equal(state.error.code, 'whitelist');
  assert.equal(state.error.retrying, true);
  assert.equal(state.bypassRoute, false);
  assert.ok(state.servers.every((server) => server.status === 'down' && server.latencyMs === null));
  assert.equal((await boot({}, '?state=error&error=offline').VPN.getState()).error.code, 'offline');

  const { VPN } = boot({}, '?state=error&error=whitelist&bypass=1');
  assert.equal((await VPN.getState()).bypassRoute, true);
  await VPN.bypassWhitelist();
  assert.equal((await VPN.getState()).status, 'connecting');
});

test('demo back end: three servers by default, one with ?servers=1, selection works', async () => {
  const { VPN } = boot({}, '?state=connected');
  assert.equal(VPN.platform, 'demo');
  let state = await VPN.getState();
  assert.equal(state.servers.length, 3);
  assert.equal(state.serverMode, 'auto');
  assert.deepEqual(state.servers.map((server) => server.status).filter((status) => status === 'active').length, 1);
  assert.ok(state.servers.every((server) => typeof server.latencyMs === 'number' && Math.abs(Date.now() - server.latencyAt) < 5000));
  assert.equal(state.server.url, state.servers.filter((server) => server.status === 'active')[0].url);

  await assert.rejects(VPN.selectServer('https://unknown.example.com'));
  await VPN.selectServer(state.servers[0].url);
  assert.equal((await VPN.getState()).serverMode, 'manual');
  await VPN.selectServer(null);
  assert.equal((await VPN.getState()).serverMode, 'auto');

  const single = boot({}, '?state=connected&servers=1').VPN;
  assert.equal((await single.getState()).servers.length, 1);

  const setup = boot({}, '?state=setup').VPN;
  assert.deepEqual(plain((await setup.getState()).servers), []);

  for (const [search, code, retrying] of [['?state=error', 'all_servers_down', false], ['?state=error&retrying=1', 'all_servers_down', true], ['?state=error&error=update_required', 'update_required', false]]) {
    const failed = await boot({}, search).VPN.getState();
    assert.equal(failed.status, 'error');
    assert.equal(failed.error.code, code, search);
    assert.equal(failed.error.retrying, retrying, search);
  }
});

test('demo back end: a weak connection on request, without figures nobody can have measured', async () => {
  for (const weak of ['offline', 'servers']) {
    const state = await boot({}, '?state=connected&weak=' + weak).VPN.getState();
    assert.deepEqual([state.status, state.weak, state.pingMs], ['connected', weak, null]);
    assert.ok(state.connectedSince && state.pingAt);
  }
  for (const search of ['?state=connected', '?state=connected&weak=yes', '?state=error&weak=offline']) {
    assert.equal((await boot({}, search).VPN.getState()).weak, null, search);
  }
});

test('demo back end: an attempt behind an error can be switched off, and nothing goes on after that', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1e12 });
  const { VPN } = boot({ setTimeout: (fn, ms) => setTimeout(fn, ms), setInterval: (fn, ms) => setInterval(fn, ms) }, '?state=error&retrying=1');
  const seen = [];
  VPN.subscribe((state) => seen.push(state.status + (state.error ? ' ' + state.error.code : '')));
  await VPN.disconnect();
  t.mock.timers.tick(60000);
  assert.deepEqual(seen, ['disconnecting', 'disconnected']);
});
