'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isEndpoint, isCidr, isKey, normalizeServerUrl, normalizeEnrollment, ValidationError } = require('../src/core/validate');
const { parseInvite } = require('../src/core/invite');
const { enrollmentBody } = require('./helpers/fixtures');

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
