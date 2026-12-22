'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isEndpoint, isCidr, isKey, normalizeServerUrl, normalizeEnrollment, normalizeAwg, normalizeInfo, ValidationError,
} = require('../src/core/validate');
const { parseInvite } = require('../src/core/invite');
const { awgProfile, enrollmentBody, infoBody } = require('./helpers/fixtures');

const awgWith = (patch) => ({ ...awgProfile, ...patch });
const refusesAwg = (patch, mtu = 1280) => assert.throws(() => normalizeAwg(awgWith(patch), mtu), ValidationError, JSON.stringify(patch));

test('awg: the reference profile passes and comes back as a fresh object of known keys', () => {
  const out = normalizeAwg(awgProfile, 1280);
  assert.deepEqual(out, awgProfile);
  assert.notEqual(out, awgProfile);
  assert.deepEqual(normalizeAwg(awgWith({ i1: '<b 0xc0ffee>', i5: '<t><r 999><rc 1><rd 10>', i2: undefined }), 1280), {
    ...awgProfile, i1: '<b 0xc0ffee>', i5: '<t><r 999><rc 1><rd 10>',
  });
  assert.deepEqual(normalizeAwg(awgWith({ s1: 0, s2: 0, s3: 0, s4: 0, h1: '0', h2: '4294967295', h3: '1-1', h4: '2-9' }), 1420).h2, '4294967295');
});

test('awg: an enrollment without a valid profile is refused - no plain WireGuard', () => {
  for (const awg of [undefined, null, 'on', [], 7]) {
    assert.throws(() => normalizeEnrollment(enrollmentBody({ awg })), ValidationError, String(awg));
  }
  assert.deepEqual(normalizeEnrollment(enrollmentBody()).awg, awgProfile);
});

test('awg: generations - only exactly 1; any other one asks for an update', () => {
  for (const v of [undefined, null, '1', 1.5, true]) {
    assert.throws(() => normalizeAwg(awgWith({ v }), 1280), (err) => err instanceof ValidationError && err.code === 'invalid', String(v));
  }
  for (const v of [2, 3, 1000, 0, -1]) {
    assert.throws(() => normalizeAwg(awgWith({ v }), 1280), (err) => err instanceof ValidationError && err.code === 'update_required', String(v));
  }
  // A newer profile may carry keys this client has never heard of: still "update", not "broken".
  assert.throws(() => normalizeAwg({ v: 2, future: true }, 1280), (err) => err.code === 'update_required');
  assert.throws(() => normalizeEnrollment(enrollmentBody({ awg: awgWith({ v: 2 }) })), (err) => err.code === 'update_required');
});

test('awg: numbers must be integers in range, given as JSON numbers', () => {
  for (const patch of [
    { jc: 0 }, { jc: 17 }, { jc: '4' }, { jc: 4.5 }, { jc: undefined }, { jc: null }, { jc: [4] },
    { jmin: 0 }, { jmax: 1281 }, { jmin: 87, jmax: 87 }, { jmin: 90, jmax: 87 }, { jmin: '24' },
    { s1: -1 }, { s1: 151 }, { s2: 151 }, { s3: 65 }, { s4: 33 }, { s1: '123' }, { s3: Infinity }, { s4: NaN },
    { s1: undefined }, { s4: null },
  ]) refusesAwg(patch);
});

test('awg: headers are 32-bit numbers or ranges that do not overlap', () => {
  for (const h1 of [
    '', ' 5', '5 ', '05', '-5', '5-', '5-4', '4294967296', '1-4294967296', '0x10', '5,6', '1-2-3', '12345678901', 5, null, undefined,
    '5\n', '5\nPostUp = id', '5 # x', '5=6',
    '946167158-1678580771', // touches H2
    '119074661', // inside H4
  ]) refusesAwg({ h1 });
  refusesAwg({ h1: '7', h2: '7', h3: '8', h4: '9' });
  refusesAwg({ h1: '1-10', h2: '10-20', h3: '30', h4: '40' });
});

test('awg: signature packets are built from the five known tags only', () => {
  for (const good of ['<b 0x00>', '<t>', '<r 1>', '<rc 999>', '<rd 5>', `<b 0x${'ab'.repeat(256)}>`, '<b 0xc0ffee><t><r 16><rc 8><rd 4>']) {
    assert.equal(normalizeAwg(awgWith({ i1: good }), 1280).i1, good, good);
  }
  for (const bad of [
    '', 'hello', '<b 0x0>', '<b 0xAB>', '<b 0xzz>', '<b ab>', '<b 0x>', `<b 0x${'ab'.repeat(257)}>`, '<r 0>', '<r 01>', '<r 1000>', '<x 5>', '<t >',
    '<t>\n', '<t>\nPostUp = id', '<t> <t>', '<t>#', '<c>', '<b 0xaa', 7, {}, ['<t>'],
    `<b 0x${'ab'.repeat(256)}>`.repeat(2), // 1044 characters: over the length limit
    '<r 999><r 999>', // 1998 bytes on the wire
    '<r 999><r 198><t>', // 1201 bytes
  ]) refusesAwg({ i1: bad });
  assert.equal(normalizeAwg(awgWith({ i5: '<r 999><r 197><t>' }), 1280).i5, '<r 999><r 197><t>', 'exactly 1200 bytes is allowed');
  refusesAwg({ i6: '<t>' });
});

test('awg: cross-field rules', () => {
  // Padded handshake messages (148 + S1, 92 + S2, 64 + S3) must differ in length.
  refusesAwg({ s1: 0, s2: 56 }); // 148 + 0 === 92 + 56
  refusesAwg({ s1: 94, s2: 150 }); // 148 + 94 === 92 + 150
  refusesAwg({ s2: 0, s3: 28 }); // 92 + 0 === 64 + 28
  refusesAwg({ s2: 1, s3: 29 }); // 92 + 1 === 64 + 29
  assert.equal(normalizeAwg(awgWith({ s1: 0, s2: 55, s3: 0 }), 1280).s2, 55);
  refusesAwg({ s4: 12 }, 1409); // 1409 + 12 > 1420
  assert.equal(normalizeAwg(awgWith({ s4: 12 }), 1408).s4, 12);
  assert.throws(() => normalizeEnrollment(enrollmentBody({ peer: { mtu: 1420 } })), ValidationError, 'mtu 1420 leaves no room for S4 = 12');
});

// The same list is run by the server, web and Android suites: one truth for
// what a valid profile is.
test('awg: shared contract vectors (tests/contract/awg-vectors.json)', () => {
  const { cases } = require('../../tests/contract/awg-vectors.json');
  assert.ok(cases.length > 150);
  for (const { name, mtu, expect, ...rest } of cases) {
    let verdict = 'ok';
    try {
      normalizeEnrollment(enrollmentBody({ peer: { mtu }, awg: rest.awg }));
    } catch (err) {
      assert.ok(err instanceof ValidationError, name);
      verdict = err.code;
    }
    assert.equal(verdict, expect, name);
  }
});

test('awg: unknown keys are refused, not ignored', () => {
  for (const key of ['PostUp', 'j1', 'itime', 'h5', 'S1', 'cps']) refusesAwg({ [key]: 1 });
});

test('info: protocol, generation and the advertised servers', () => {
  const info = normalizeInfo(infoBody({
    servers: [
      'https://a.example.com', 'https://a.example.com/', 'https://B.example.com:8443', 'http://c.example.com',
      'https://d.example.com/path', 'https://e.example.com/?q=1', 'ftp://f.example.com', 'g.example.com', 'https://u:p@h.example.com',
      7, null, 'https://i.example.com\n',
    ],
  }));
  assert.equal(info.protocol, 'amneziawg');
  assert.equal(info.awg, 1);
  assert.deepEqual(info.servers, ['https://a.example.com', 'https://b.example.com:8443', 'http://c.example.com']);
  // A server that predates AmneziaWG has none of the three fields.
  const old = normalizeInfo(infoBody({ protocol: undefined, awg: undefined, servers: undefined }));
  assert.deepEqual([old.protocol, old.awg, old.servers], [null, null, []]);
  assert.throws(() => normalizeInfo(infoBody({ servers: 'https://a.example.com' })), ValidationError);
});

test('enrollment: display labels are clipped to 64 characters, control characters are refused', () => {
  const long = normalizeEnrollment(enrollmentBody({ server: { name: 'Я'.repeat(100), location: '' } }));
  assert.equal(long.server.name, 'Я'.repeat(64));
  assert.equal(long.server.location, '');
  assert.throws(() => normalizeEnrollment(enrollmentBody({ server: { name: 'a\u2028b' } })), ValidationError);
  assert.throws(() => normalizeEnrollment(enrollmentBody({ server: { location: 7 } })), ValidationError);
});

test('endpoint: accepts host:port forms and nothing else', () => {
  for (const good of ['vpn.example.com:51820', '203.0.113.7:443', '[2001:db8::1]:51820', 'a-b.example:1']) {
    assert.equal(isEndpoint(good), true, good);
  }
  for (const bad of [
    'vpn.example.com', 'vpn.example.com:0', 'vpn.example.com:65536', 'vpn.example.com:51820\n', '2001:db8::1:51820',
    'vpn example.com:51820', 'vpn.example.com:51820; reboot', '-bad.example:1', 'host:port', '', null, '[::1]', '[zz::1]:1',
  ]) {
    assert.equal(isEndpoint(bad), false, String(bad));
  }
});

test('cidr: checks family and prefix range', () => {
  assert.equal(isCidr('10.66.0.7/32', 4), true);
  assert.equal(isCidr('0.0.0.0/0'), true);
  assert.equal(isCidr('::/0'), true);
  assert.equal(isCidr('fd66:6666:6666::7/128', 6), true);
  for (const bad of ['10.66.0.7', '10.66.0.7/33', '10.66.0.7/032', '10.66.0.7/32 ', '999.1.1.1/8', 'fd66::7/129', '10.0.0.1/8\nPostUp = x', '/0']) {
    assert.equal(isCidr(bad), false, bad);
  }
  assert.equal(isCidr('fd66::7/128', 4), false);
  assert.equal(isCidr('10.66.0.7/32', 6), false);
});

test('key: canonical base64 of 32 bytes only', () => {
  assert.equal(isKey(Buffer.alloc(32, 7).toString('base64')), true);
  assert.equal(isKey(Buffer.alloc(31, 7).toString('base64')), false);
  assert.equal(isKey(`${'A'.repeat(42)}B=`), false, 'non-canonical trailing bits');
  assert.equal(isKey(`${Buffer.alloc(32, 7).toString('base64')}\n`), false);
});

test('server url: http(s) only, reduced to the origin', () => {
  assert.equal(normalizeServerUrl('vpn.example.com'), 'https://vpn.example.com');
  assert.equal(normalizeServerUrl(' vpn.example.com:8443/path?q#f '), 'https://vpn.example.com:8443');
  assert.equal(normalizeServerUrl('http://10.0.0.5:8080'), 'http://10.0.0.5:8080');
  assert.equal(normalizeServerUrl('HTTPS://VPN.Example.com/'), 'https://vpn.example.com');
  for (const bad of ['', '   ', 'ftp://vpn.example.com', 'file:///etc/passwd', 'javascript://x', 'https://user:pw@vpn.example.com', 'https://', 'vpn.exa\nmple.com', 42]) {
    assert.throws(() => normalizeServerUrl(bad), ValidationError, String(bad));
  }
});

test('invite: every documented form', () => {
  assert.deepEqual(parseInvite('https://vpn.example.com/#k=SECRET'), { url: 'https://vpn.example.com', enrollKey: 'SECRET' });
  assert.deepEqual(parseInvite('https://vpn.example.com:8443'), { url: 'https://vpn.example.com:8443', enrollKey: null });
  assert.deepEqual(parseInvite('vpn.example.com:8443'), { url: 'https://vpn.example.com:8443', enrollKey: null });
  assert.deepEqual(parseInvite('http://192.168.1.10:8080/#k=abc-123'), { url: 'http://192.168.1.10:8080', enrollKey: 'abc-123' });
  assert.deepEqual(
    parseInvite('strekoza://connect?server=https%3A%2F%2Fvpn.example.com%3A8443&key=K%2B1'),
    { url: 'https://vpn.example.com:8443', enrollKey: 'K+1' },
  );
  assert.deepEqual(parseInvite('strekoza://connect?server=vpn.example.com'), { url: 'https://vpn.example.com', enrollKey: null });
});

test('invite: rejects what it does not understand', () => {
  for (const bad of [
    'strekoza://launch?server=vpn.example.com', 'strekoza://connect', 'strekoza://connect?server=ftp%3A%2F%2Fx',
    'https://vpn.example.com/#k=with space', `https://vpn.example.com/#k=${'x'.repeat(300)}`, '', null,
  ]) {
    assert.throws(() => parseInvite(bad), ValidationError, String(bad));
  }
});
