// Run: node --test "tests/web/**/*.test.js"
// The expected texts come from the AmneziaWG contract: section 6.1 (config
// layout), 8.1 (example enroll answer) and 8.2 (validation of "awg").
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WgConf = require('../../../web/setup/wgconf.js');

const PRIVATE = 'OLUAoQyr1fVI3aZ6t7n0wGq1EyqpuE6Qgktc0Yl3fGs=';
const SERVER = 'hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo=';
const PSK = '3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=';

const awg = () => ({
  v: 1,
  jc: 4,
  jmin: 24,
  jmax: 87,
  s1: 123,
  s2: 22,
  s3: 40,
  s4: 12,
  h1: '722277631-946167158',
  h2: '1678580771-1828181429',
  h3: '1459572522-1563351361',
  h4: '119074661-286572083'
});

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
  presharedKey: PSK,
  awg: awg()
});

const withAwg = (change) => {
  const raw = response();
  change(raw.awg, raw);
  return raw;
};

/* ---- Config text ------------------------------------------------------------ */

test('builds the config of the contract example, line for line', () => {
  const text = WgConf.build(PRIVATE, WgConf.validateEnrollment(response()));
  assert.equal(text, [
    '[Interface]',
    'PrivateKey = ' + PRIVATE,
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
    'PublicKey = ' + SERVER,
    'PresharedKey = ' + PSK,
    'Endpoint = vpn.example.com:51820',
    'AllowedIPs = 0.0.0.0/0, ::/0',
    'PersistentKeepalive = 25',
    ''
  ].join('\n'));
  assert.ok(!text.includes('\r'), 'LF line endings only');
  assert.ok(!text.includes('#'), 'no comments');
});

test('omits optional lines and numbers that are 0', () => {
  const raw = response();
  raw.peer.address6 = null;
  raw.peer.dns = [];
  raw.presharedKey = null;
  raw.server.persistentKeepalive = 0;
  raw.server.endpoint = '[2001:db8::1]:51820';
  Object.assign(raw.awg, { s1: 0, s2: 0, s3: 0, s4: 0, h1: '5', h2: '6', h3: '7', h4: '8' });
  const text = WgConf.build(PRIVATE, WgConf.validateEnrollment(raw));
  assert.equal(text, [
    '[Interface]',
    'PrivateKey = ' + PRIVATE,
    'Address = 10.66.0.7/32',
    'MTU = 1280',
    'Jc = 4',
    'Jmin = 24',
    'Jmax = 87',
    'H1 = 5',
    'H2 = 6',
    'H3 = 7',
    'H4 = 8',
    '',
    '[Peer]',
    'PublicKey = ' + SERVER,
    'Endpoint = [2001:db8::1]:51820',
    'AllowedIPs = 0.0.0.0/0, ::/0',
    ''
  ].join('\n'));
});

test('signature packets go right after H4, in order, unchanged', () => {
  const i1 = '<b 0x858000010001000000000669636c6f756403636f6d0000010001><r 16><t>';
  const i3 = '<rc 8><rd 4><b 0x00ff>';
  const enrollment = WgConf.validateEnrollment(withAwg((a) => { a.i3 = i3; a.i1 = i1; }));
  const lines = WgConf.build(PRIVATE, enrollment).split('\n');
  const at = lines.indexOf('H4 = 119074661-286572083');
  assert.deepEqual(lines.slice(at + 1, at + 5), ['I1 = ' + i1, 'I3 = ' + i3, '', '[Peer]']);
});

test('numbers are written in plain decimal', () => {
  const text = WgConf.build(PRIVATE, WgConf.validateEnrollment(withAwg((a) => { a.jc = 16; a.jmin = 1000; a.jmax = 1280; a.h4 = '4294967295'; a.h1 = '0'; })));
  assert.match(text, /\nJc = 16\nJmin = 1000\nJmax = 1280\n/);
  assert.match(text, /\nH1 = 0\n/);
  assert.match(text, /\nH4 = 4294967295\n/);
});

test('normalises labels and keeps names out of the config', () => {
  const raw = response();
  raw.server.name = '  Дом\n[Peer]\u0007 ';
  const enrollment = WgConf.validateEnrollment(raw);
  assert.equal(enrollment.serverName, 'Дом[Peer]');
  assert.ok(!WgConf.build(PRIVATE, enrollment).includes('Дом'));
});

test('build refuses to work without a validated awg profile', () => {
  const enrollment = WgConf.validateEnrollment(response());
  assert.throws(() => WgConf.build('nope', enrollment), TypeError);
  assert.throws(() => WgConf.build(PRIVATE, Object.assign({}, enrollment, { awg: undefined })), TypeError);
  assert.throws(() => WgConf.build(PRIVATE, Object.assign({}, enrollment, { awg: Object.assign({}, enrollment.awg, { v: 2 }) })), TypeError);
});

/* ---- Enroll answer ---------------------------------------------------------- */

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
    assert.throws(() => WgConf.validateEnrollment(raw), /^Error: invalid_response$/);
  }
});

/* ---- "awg" object ----------------------------------------------------------- */

test('awg: the contract example passes and comes back value for value', () => {
  const enrollment = WgConf.validateEnrollment(response());
  assert.deepEqual(enrollment.awg, awg());
  assert.deepEqual(WgConf.validateAwg(awg(), 1280), awg());
});

test('awg: a missing object is its own error, not a plain-WireGuard config', () => {
  for (const value of [undefined, null]) {
    const raw = response();
    raw.awg = value;
    assert.throws(() => WgConf.validateEnrollment(raw), /^Error: awg_missing$/);
  }
  const raw = response();
  delete raw.awg;
  assert.throws(() => WgConf.validateEnrollment(raw), /^Error: awg_missing$/);
});

test('awg: an unknown generation asks for an update', () => {
  for (const v of [2, 0, 99]) {
    assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.v = v; })), /^Error: update_required$/, 'v = ' + v);
  }
  // ...even when the rest of the object is from the future
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.v = 2; a.hpk = 'x'; delete a.jc; })), /^Error: update_required$/);
  // A generation that is not an integer at all is a broken answer
  for (const v of ['1', 1.5, null, undefined, true, [1], NaN]) {
    assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.v = v; })), /^Error: invalid_response$/, 'v = ' + String(v));
  }
});

test('awg: wrong container types', () => {
  for (const value of ['v=1', 1, true, [], [awg()]]) {
    const raw = response();
    raw.awg = value;
    assert.throws(() => WgConf.validateEnrollment(raw), /^Error: invalid_response$/, JSON.stringify(value));
  }
});

test('awg: unknown and missing keys', () => {
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.s5 = 1; })), /invalid_response/);
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.J1 = '<t>'; })), /invalid_response/);
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.Jc = 4; })), /invalid_response/);
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.i6 = '<t>'; })), /invalid_response/);
  for (const key of ['jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4', 'h1', 'h2', 'h3', 'h4']) {
    assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { delete a[key]; })), /invalid_response/, 'without ' + key);
  }
});

test('awg: numbers must be JSON integers inside their ranges', () => {
  const bad = {
    jc: [0, 17, -1, 4.5, '4', null, true, [4], NaN, Infinity, 1e21],
    jmin: [0, -1, 87, 88, 1280, 24.5, '24', null],
    jmax: [24, 23, 1281, 86.5, '87', null],
    s1: [-1, 151, 1.5, '123', null, false],
    s2: [-1, 151, '22', null],
    s3: [-1, 65, '40', null],
    s4: [-1, 33, '12', null]
  };
  for (const key of Object.keys(bad)) {
    for (const value of bad[key]) {
      assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a[key] = value; })), /^Error: invalid_response$/, key + ' = ' + String(value));
    }
  }
  // Edges that are allowed
  WgConf.validateEnrollment(withAwg((a) => { a.jc = 1; a.jmin = 1; a.jmax = 2; }));
  WgConf.validateEnrollment(withAwg((a) => { a.jc = 16; a.jmin = 1279; a.jmax = 1280; }));
  WgConf.validateEnrollment(withAwg((a) => { a.s1 = 150; a.s2 = 0; a.s3 = 64; a.s4 = 32; }));
});

test('awg: padding sizes must keep the three packet lengths apart', () => {
  // 148 + s1, 92 + s2 and 64 + s3 must all differ
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.s1 = 0; a.s2 = 56; })), /invalid_response/);
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.s2 = 0; a.s3 = 28; })), /invalid_response/);
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.s1 = 0; a.s3 = 84; a.s2 = 100; })), /invalid_response/);   // s3 out of range too
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.s1 = 10; a.s2 = 66; })), /invalid_response/);
  WgConf.validateEnrollment(withAwg((a) => { a.s1 = 0; a.s2 = 0; a.s3 = 0; }));
});

test('awg: transport padding must fit under the outer MTU', () => {
  assert.throws(() => WgConf.validateEnrollment(withAwg((a, r) => { r.peer.mtu = 1420; a.s4 = 1; })), /invalid_response/);
  assert.throws(() => WgConf.validateEnrollment(withAwg((a, r) => { r.peer.mtu = 1400; a.s4 = 21; })), /invalid_response/);
  WgConf.validateEnrollment(withAwg((a, r) => { r.peer.mtu = 1400; a.s4 = 20; }));
  WgConf.validateEnrollment(withAwg((a, r) => { r.peer.mtu = 1420; a.s4 = 0; }));
});

test('awg: header values that could break out of their line are refused', () => {
  const bad = [
    '5-6\nPostUp = id',            // newline
    '5-6\r\nPostUp = id',
    '5 # comment',                 // comment
    '5#',
    '5 = 6',                       // a second assignment
    'H2=7',
    '5-6 ',                        // spaces
    ' 5',
    '5 - 6',
    '5-',
    '-5',
    '5-6-7',
    '05',                          // leading zero
    '5-06',
    '0x10',
    '1e3',
    '5,6',
    '',
    '4294967296',                  // above uint32
    '5-4294967296',
    '12345678901',
    '9-5',                         // reversed range
    5,                             // wrong types
    null,
    true,
    ['5'],
    { lo: 5, hi: 6 }
  ];
  for (const key of ['h1', 'h2', 'h3', 'h4']) {
    for (const value of bad) {
      assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a[key] = value; })), /^Error: invalid_response$/, key + ' = ' + JSON.stringify(value));
    }
  }
});

test('awg: header ranges must not overlap', () => {
  const overlapping = [
    ['722277631-946167158', '722277631-946167158'],     // identical
    ['100-200', '200-300'],                             // share an end
    ['100-200', '150'],                                 // a point inside a range
    ['100-300', '150-160'],                             // one inside the other
    ['7', '7']
  ];
  for (const [first, second] of overlapping) {
    for (const [x, y] of [['h1', 'h2'], ['h1', 'h4'], ['h3', 'h2'], ['h4', 'h3']]) {
      const others = { h1: '1000', h2: '2000', h3: '3000', h4: '4000' };
      others[x] = first;
      others[y] = second;
      assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { Object.assign(a, others); })), /^Error: invalid_response$/, x + '=' + first + ' ' + y + '=' + second);
    }
  }
  WgConf.validateEnrollment(withAwg((a) => { Object.assign(a, { h1: '100-200', h2: '201-300', h3: '0-99', h4: '4294967295' }); }));
});

test('awg: signature packets follow the tag grammar', () => {
  const good = [
    '<t>',
    '<b 0x00>',
    '<r 1>',
    '<rc 999>',
    '<rd 12><t><b 0xdeadbeef>',
    '<b 0x' + 'ab'.repeat(256) + '>',
    '<r 999><rc 197>'                                   // 1196 bytes
  ];
  for (const value of good) {
    assert.equal(WgConf.validateEnrollment(withAwg((a) => { a.i1 = value; })).awg.i1, value);
  }
  const bad = [
    '',
    'hello',
    '<t>\nPostUp = id',
    '<t> # note',
    '<t>=1',
    '<t> ',
    ' <t>',
    '<T>',
    '<b 0xAB>',                                         // upper-case hex
    '<b 0xabc>',                                        // odd number of digits
    '<b 0x>',
    '<b abcd>',
    '<b 0x' + 'ab'.repeat(257) + '>',                   // one tag too long
    '<r 0>',
    '<r 01>',
    '<r 1000>',
    '<r>',
    '<c>',                                              // tags of older AmneziaWG versions
    '<wt 10>',
    '<t><t',
    '<r 999><rc 999>',                                  // 1998 bytes on the wire
    '<t>'.repeat(201),                                  // longer than 600 characters
    7,
    null,
    true,
    ['<t>']
  ];
  for (const key of ['i1', 'i2', 'i3', 'i4', 'i5']) {
    for (const value of bad) {
      assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a[key] = value; })), /^Error: invalid_response$/, key + ' = ' + JSON.stringify(value).slice(0, 60));
    }
  }
  // The datagram limit is 1200 bytes: 4 per <t>, N per <r N>/<rc N>/<rd N>, one per hex pair
  WgConf.validateEnrollment(withAwg((a) => { a.i1 = '<r 999><rc 201>'; }));
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.i1 = '<r 999><rc 202>'; })), /invalid_response/);
  WgConf.validateEnrollment(withAwg((a) => { a.i1 = '<r 999><rc 197><t>'; }));
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.i1 = '<r 999><rc 198><t>'; })), /invalid_response/);
  WgConf.validateEnrollment(withAwg((a) => { a.i1 = '<r 999><rd 199><b 0xabcd>'; }));
  assert.throws(() => WgConf.validateEnrollment(withAwg((a) => { a.i1 = '<r 999><rd 199><b 0xabcdef>'; })), /invalid_response/);
});

// The same list is run by the server, desktop and Android suites: one truth
// for what a valid profile is.
test('awg: shared contract vectors (tests/contract/awg-vectors.json)', () => {
  const cases = require('../../contract/awg-vectors.json').cases;
  assert.ok(cases.length > 150);
  cases.forEach((item) => {
    const raw = response();
    raw.peer.mtu = item.mtu;
    if ('awg' in item) {
      raw.awg = item.awg;
    } else {
      delete raw.awg;
    }
    let verdict = 'ok';
    try {
      WgConf.validateEnrollment(raw);
    } catch (error) {
      // 'awg_missing' is this page's own wording of a malformed answer
      verdict = error.message === 'update_required' ? 'update_required' : 'invalid';
      assert.match(error.message, /^(invalid_response|awg_missing|update_required)$/, item.name);
    }
    assert.equal(verdict, item.expect, item.name);
  });
});

test('awg: nothing of a rejected answer reaches a config', () => {
  const raw = withAwg((a) => { a.h1 = '5-6\nPostUp = touch /tmp/pwned'; });
  let enrollment = null;
  assert.throws(() => { enrollment = WgConf.validateEnrollment(raw); });
  assert.equal(enrollment, null);
});
