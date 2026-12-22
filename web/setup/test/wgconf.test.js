// Run: node --test web/setup/test/*.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WgConf = require('../wgconf.js');

const PRIVATE = 'OLUAoQyr1fVI3aZ6t7n0wGq1EyqpuE6Qgktc0Yl3fGs=';
const SERVER = 'hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo=';
const PSK = '3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=';

const response = () => ({
  peer: { address: '10.66.0.7/32', address6: 'fd66:6666:6666::7/128', dns: ['1.1.1.1', '1.0.0.1'], mtu: 1280 },
  server: {
    publicKey: SERVER,
    endpoint: 'vpn.example.com:51820',
    allowedIPs: ['0.0.0.0/0', '::/0'],
    persistentKeepalive: 25,
    name: 'Стрекоза',
    location: 'Амстердам'
  },
  presharedKey: PSK
});

test('builds the full config in the documented order', () => {
  const text = WgConf.build(PRIVATE, WgConf.validateEnrollment(response()));
  assert.equal(text, [
    '[Interface]',
    'PrivateKey = ' + PRIVATE,
    'Address = 10.66.0.7/32, fd66:6666:6666::7/128',
    'DNS = 1.1.1.1, 1.0.0.1',
    'MTU = 1280',
    '',
    '[Peer]',
    'PublicKey = ' + SERVER,
    'PresharedKey = ' + PSK,
    'AllowedIPs = 0.0.0.0/0, ::/0',
    'Endpoint = vpn.example.com:51820',
    'PersistentKeepalive = 25',
    ''
  ].join('\n'));
});

test('omits optional lines', () => {
  const raw = response();
  raw.peer.address6 = null;
  raw.peer.dns = [];
  raw.presharedKey = null;
  raw.server.persistentKeepalive = 0;
  raw.server.endpoint = '[2001:db8::1]:51820';
  const text = WgConf.build(PRIVATE, WgConf.validateEnrollment(raw));
  assert.equal(text, [
    '[Interface]',
    'PrivateKey = ' + PRIVATE,
    'Address = 10.66.0.7/32',
    'MTU = 1280',
    '',
    '[Peer]',
    'PublicKey = ' + SERVER,
    'AllowedIPs = 0.0.0.0/0, ::/0',
    'Endpoint = [2001:db8::1]:51820',
    ''
  ].join('\n'));
});

test('normalises labels and keeps names out of the config', () => {
  const raw = response();
  raw.server.name = '  Дом\n[Peer]\u0007 ';
  const enrollment = WgConf.validateEnrollment(raw);
  assert.equal(enrollment.serverName, 'Дом[Peer]');
  assert.ok(!WgConf.build(PRIVATE, enrollment).includes('Дом'));
});

test('rejects malformed answers', () => {
  const broken = [
    null,
    {},
    { peer: {}, server: {} },
    (r) => { r.peer.address = '10.66.0.7/32\nPostUp = id'; },
    (r) => { r.peer.address = 7; },
    (r) => { r.peer.address6 = 'not an address'; },
    (r) => { r.peer.dns = ['1.1.1.1\nPostUp = id']; },
    (r) => { r.peer.dns = '1.1.1.1'; },
    (r) => { r.peer.mtu = '1280'; },
    (r) => { r.peer.mtu = 100; },
    (r) => { r.server.publicKey = 'short'; },
    (r) => { r.server.publicKey = SERVER.slice(0, 42) + 'B='; },
    (r) => { r.server.endpoint = 'vpn.example.com'; },
    (r) => { r.server.endpoint = 'vpn.example.com:51820\nPostUp = id'; },
    (r) => { r.server.allowedIPs = []; },
    (r) => { r.server.allowedIPs = ['0.0.0.0/0, 10.0.0.0/8\nPostUp = id']; },
    (r) => { r.server.persistentKeepalive = -1; },
    (r) => { r.presharedKey = 'x'; }
  ];
  for (const item of broken) {
    let raw = item;
    if (typeof item === 'function') {
      raw = response();
      item(raw);
    }
    assert.throws(() => WgConf.validateEnrollment(raw), /invalid_response/);
  }
  assert.throws(() => WgConf.build('nope', WgConf.validateEnrollment(response())), TypeError);
});
