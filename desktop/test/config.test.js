'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderConfig, configFingerprint, AD_BLOCK_DNS } = require('../src/core/config');
const { generateKeyPair } = require('../src/core/keys');
const { ValidationError } = require('../src/core/validate');
const { awgProfile, enrollmentBody, serverKeys, presharedKey } = require('./helpers/fixtures');

const { privateKey } = generateKeyPair();

// The layout is the example of the AmneziaWG spec, section 6.1: the
// obfuscation keys follow MTU in the order Jc, Jmin, Jmax, S1-S4, H1-H4.
test('renders the full awg-quick config', () => {
  assert.equal(renderConfig({ privateKey, enrollment: enrollmentBody() }), [
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    'Address = 10.66.0.7/32, fd66:6666:6666::7/128',
    'DNS = 1.1.1.1, 1.0.0.1',
    'MTU = 1280',
    'Jc = 4',
    'Jmin = 24',
    'Jmax = 87',
    'S1 = 123',
    'S2 = 22',
    'S3 = 40',
    'S4 = 12',
    'H1 = 722277631-946167158',
    'H2 = 1678580771-1828181429',
    'H3 = 1459572522-1563351361',
    'H4 = 119074661-286572083',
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

test('other resolvers replace all of those of the enrollment', () => {
  const enrollment = enrollmentBody({ peer: { dns: ['1.1.1.1', '2606:4700:4700::1111'] } });
  const plain = renderConfig({ privateKey, enrollment });
  const filtered = renderConfig({ privateKey, enrollment, dns: AD_BLOCK_DNS });
  assert.match(plain, /^DNS = 1\.1\.1\.1, 2606:4700:4700::1111$/m);
  assert.equal(filtered, plain.replace(/^DNS = .*$/m, 'DNS = 94.140.14.14, 94.140.15.15'));
  assert.match(renderConfig({ privateKey, enrollment: enrollmentBody({ peer: { dns: [] } }), dns: AD_BLOCK_DNS }), /^DNS = 94\.140\.14\.14, 94\.140\.15\.15$/m);
  assert.throws(() => renderConfig({ privateKey, enrollment, dns: ['1.1.1.1\nPostUp = id'] }), TypeError);
});

test('paddings of zero are left out, signature packets follow H4', () => {
  const awg = { ...awgProfile, s1: 0, s2: 0, s3: 0, s4: 0, h1: '5', i1: '<b 0xc0ffee><t><r 16>', i3: '<rc 8><rd 4>' };
  const lines = renderConfig({ privateKey, enrollment: enrollmentBody({ awg }) }).split('\n');
  assert.deepEqual(lines.slice(lines.indexOf('MTU = 1280') + 1, lines.indexOf('[Peer]')), [
    'Jc = 4', 'Jmin = 24', 'Jmax = 87',
    'H1 = 5', 'H2 = 1678580771-1828181429', 'H3 = 1459572522-1563351361', 'H4 = 119074661-286572083',
    'I1 = <b 0xc0ffee><t><r 16>', 'I3 = <rc 8><rd 4>',
    '',
  ]);
});

test('never renders a config without a valid obfuscation profile', () => {
  for (const awg of [undefined, null, {}, { ...awgProfile, h1: undefined }, { ...awgProfile, v: 2 }]) {
    assert.throws(() => renderConfig({ privateKey, enrollment: enrollmentBody({ awg }) }), ValidationError);
  }
});

test('an obfuscation value cannot smuggle a line into the config', () => {
  for (const patch of [
    { h1: '5\nPostUp = id' }, { h2: '1-2\r\nPostUp = id' }, { i1: '<b 0xaa>\nPostUp = id' }, { i2: '<b 0xaa> #' },
    { jc: '4\nPostUp = id' }, { s1: '12\nTable = off' },
  ]) {
    assert.throws(() => renderConfig({ privateKey, enrollment: enrollmentBody({ awg: { ...awgProfile, ...patch } }) }), ValidationError, JSON.stringify(patch));
  }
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
  enrollment.awg.i1 = '<b 0x00>';
  const keys = renderConfig({ privateKey, enrollment }).split('\n')
    .filter((line) => line.includes(' = '))
    .map((line) => line.split(' = ')[0]);
  assert.deepEqual(keys, [
    'PrivateKey', 'Address', 'DNS', 'MTU', 'Jc', 'Jmin', 'Jmax', 'S1', 'S2', 'S3', 'S4', 'H1', 'H2', 'H3', 'H4', 'I1',
    'PublicKey', 'PresharedKey', 'Endpoint', 'AllowedIPs', 'PersistentKeepalive',
  ]);
  enrollment.awg.PostUp = 'id';
  assert.throws(() => renderConfig({ privateKey, enrollment }), ValidationError, 'an unknown key inside awg is refused outright');
});

test('fingerprint changes with the config', () => {
  const a = renderConfig({ privateKey, enrollment: enrollmentBody() });
  const b = renderConfig({ privateKey, enrollment: enrollmentBody({ peer: { address: '10.66.0.8/32' } }) });
  assert.equal(configFingerprint(a), configFingerprint(a));
  assert.notEqual(configFingerprint(a), configFingerprint(b));
});
