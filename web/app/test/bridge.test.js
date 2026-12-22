// Unit tests for the pure parts of js/bridge.js. Run: node --test web/app/test/
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInvite, normalizeState } = require('../js/bridge.js');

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
    assignedIp: null,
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
    assignedIp: 7,
    appVersion: 3,
    platform: 'beos'
  }, 'windows');
  assert.equal(state.status, 'disconnected');
  assert.deepEqual(state.error, { code: 'unknown', message: 'boom' });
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
