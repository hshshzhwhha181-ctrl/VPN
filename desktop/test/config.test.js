'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderConfig, configFingerprint } = require('../src/core/config');
const { generateKeyPair } = require('../src/core/keys');
const { ValidationError } = require('../src/core/validate');
const { enrollmentBody, serverKeys, presharedKey } = require('./helpers/fixtures');

const { privateKey } = generateKeyPair();

test('renders the full wg-quick config', () => {
  assert.equal(renderConfig({ privateKey, enrollment: enrollmentBody() }), [
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    'Address = 10.66.0.7/32, fd66:6666:6666::7/128',
    'DNS = 1.1.1.1, 1.0.0.1',
    'MTU = 1280',
    '',
    '[Peer]',
    `PublicKey = ${serverKeys.publicKey}`,
    `PresharedKey = ${presharedKey}`,
    'Endpoint = vpn.example.com:51820',
    'AllowedIPs = 0.0.0.0/0, ::/0',
    'PersistentKeepalive = 25',
    '',
  ].join('\n'));
});

test('omits optional lines', () => {
  const text = renderConfig({
    privateKey,
    enrollment: enrollmentBody({ peer: { address6: null, dns: [] }, server: { persistentKeepalive: 0 }, presharedKey: null }),
  });
  assert.match(text, /^Address = 10\.66\.0\.7\/32$/m);
  for (const absent of ['DNS', 'PresharedKey', 'PersistentKeepalive']) assert.ok(!text.includes(absent), absent);
});

test('refuses to render unvalidated data', () => {
  assert.throws(() => renderConfig({ privateKey: 'nope', enrollment: enrollmentBody() }), TypeError);
  assert.throws(
    () => renderConfig({ privateKey, enrollment: enrollmentBody({ server: { endpoint: 'vpn.example.com:51820\nPostUp = id' } }) }),
    ValidationError,
  );
});

test('only ever emits the known keys, whatever else the enrollment carries', () => {
  const enrollment = enrollmentBody();
  enrollment.peer.PostUp = 'id';
  enrollment.server.PreDown = 'id';
  enrollment.SaveConfig = true;
  const keys = renderConfig({ privateKey, enrollment }).split('\n')
    .filter((line) => line.includes(' = '))
    .map((line) => line.split(' = ')[0]);
  assert.deepEqual(keys, ['PrivateKey', 'Address', 'DNS', 'MTU', 'PublicKey', 'PresharedKey', 'Endpoint', 'AllowedIPs', 'PersistentKeepalive']);
});

test('fingerprint changes with the config', () => {
  const a = renderConfig({ privateKey, enrollment: enrollmentBody() });
  const b = renderConfig({ privateKey, enrollment: enrollmentBody({ peer: { address: '10.66.0.8/32' } }) });
  assert.equal(configFingerprint(a), configFingerprint(a));
  assert.notEqual(configFingerprint(a), configFingerprint(b));
});
