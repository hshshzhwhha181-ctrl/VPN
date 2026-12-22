import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  AwgProfileError,
  awgInterfaceLines,
  generateAwgProfile,
  isAwgSignature,
  maxMtuFor,
  paddingsOk,
  validateAwgProfile,
} from '../src/awg.js';

const SAMPLE = Object.freeze({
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
  h4: '119074661-286572083',
});

const rejects = (value, pattern, options) =>
  assert.throws(
    () => validateAwgProfile(value, options),
    (err) => {
      assert.ok(err instanceof AwgProfileError, `unexpected error type for ${JSON.stringify(value)}`);
      if (pattern) assert.match(err.message, pattern);
      return true;
    },
    `accepted ${JSON.stringify(value)}`,
  );

test('generated profiles satisfy every rule, over many draws', () => {
  const seen = { jc: new Set(), s4: new Set(), firstHeader: new Set() };
  for (let i = 0; i < 20000; i += 1) {
    const profile = generateAwgProfile();
    // Shape: exactly the twelve keys, integers and range strings.
    assert.deepEqual(Object.keys(profile), ['v', 'jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4', 'h1', 'h2', 'h3', 'h4']);
    // The shared validation rules, including the MTU rule at the default MTU
    // and at the largest MTU the generator's S4 range leaves room for.
    assert.deepEqual({ ...validateAwgProfile(profile, { mtu: 1280 }) }, profile);
    validateAwgProfile(profile, { mtu: 1396 });

    // Generator ranges.
    const { jc, jmin, jmax, s1, s2, s3, s4 } = profile;
    assert.ok(jc >= 4 && jc <= 8);
    assert.ok(jmin >= 8 && jmin <= 40);
    assert.ok(jmax - jmin >= 40 && jmax - jmin <= 120 && jmax <= 160);
    assert.ok(s1 >= 15 && s1 <= 150 && s2 >= 15 && s2 <= 150);
    assert.ok(s3 >= 15 && s3 <= 64);
    assert.ok(s4 >= 12 && s4 <= 24);

    // Handshake lengths: pairwise different, never a stock WireGuard length,
    // and never the length of a transport packet (32 + S4 + 16k).
    assert.ok(paddingsOk(profile));
    const sizes = [148 + s1, 92 + s2, 64 + s3];
    assert.equal(new Set(sizes).size, 3);
    assert.notEqual(s1 + 56, s2);
    for (const size of sizes) {
      assert.ok(![148, 92, 64].includes(size));
      assert.notEqual((size - 32 - s4) % 16, 0);
    }

    // Headers: four ranges inside 5..2^31-1, each 2^24..2^28 values wide,
    // pairwise disjoint, never the stock type values 1..4.
    const ranges = ['h1', 'h2', 'h3', 'h4'].map((key) => {
      assert.match(profile[key], /^[1-9][0-9]{0,9}-[1-9][0-9]{0,9}$/);
      const [low, high] = profile[key].split('-').map(Number);
      assert.ok(low >= 5 && high <= 2147483647 && low < high);
      const width = high - low + 1;
      assert.ok(width >= 2 ** 24 && width <= 2 ** 28);
      return [low, high];
    });
    const ordered = [...ranges].sort((a, b) => a[0] - b[0]);
    for (let k = 1; k < 4; k += 1) assert.ok(ordered[k][0] > ordered[k - 1][1]);

    seen.jc.add(jc);
    seen.s4.add(s4);
    seen.firstHeader.add(ranges.indexOf(ordered[0]));
  }
  // The draws actually vary, and H1..H4 are not issued in ascending order.
  assert.equal(seen.jc.size, 5);
  assert.equal(seen.s4.size, 13);
  assert.equal(seen.firstHeader.size, 4);
});

test('paddingsOk implements the three length rules', () => {
  assert.equal(paddingsOk({ s1: 123, s2: 22, s3: 40, s4: 12 }), true);
  // 148 + 20 = 92 + 76: initiation and response would be the same length.
  assert.equal(paddingsOk({ s1: 20, s2: 76, s3: 41, s4: 13 }), false);
  // 92 + 56 = 148: the response would look like a stock initiation.
  assert.equal(paddingsOk({ s1: 41, s2: 56, s3: 40, s4: 12 }), false);
  // 64 + 28 = 92: the cookie reply would look like a stock response.
  assert.equal(paddingsOk({ s1: 41, s2: 23, s3: 28, s4: 12 }), false);
  // 148 + 40 = 188 = 32 + 12 + 16 * 9: a data packet can be that long.
  assert.equal(paddingsOk({ s1: 40, s2: 22, s3: 41, s4: 12 }), false);
  assert.equal(paddingsOk({ s1: 41, s2: 22, s3: 41, s4: 12 }), true);
  // Zero paddings reproduce the stock lengths.
  assert.equal(paddingsOk({ s1: 0, s2: 0, s3: 0, s4: 0 }), false);
});

test('validation accepts the documented shapes and returns a frozen canonical copy', () => {
  const shuffled = { h4: SAMPLE.h4, i2: '<t><r 10>', s1: 123, ...SAMPLE, i1: '<b 0xc0ffee>' };
  const profile = validateAwgProfile(shuffled, { mtu: 1280 });
  assert.deepEqual(Object.keys(profile), ['v', 'jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4', 'h1', 'h2', 'h3', 'h4', 'i1', 'i2']);
  assert.ok(Object.isFrozen(profile));
  assert.notEqual(profile, shuffled);

  // Boundaries of every numeric rule.
  validateAwgProfile({ ...SAMPLE, jc: 1, jmin: 1, jmax: 2 });
  validateAwgProfile({ ...SAMPLE, jc: 16, jmin: 1279, jmax: 1280 });
  validateAwgProfile({ ...SAMPLE, s1: 0, s2: 150, s3: 1, s4: 0 });
  validateAwgProfile({ ...SAMPLE, s1: 150, s2: 0, s3: 64, s4: 32 });
  // Single values, zero and the top of the u32 range are fine for headers.
  validateAwgProfile({ ...SAMPLE, h1: '0', h2: '1', h3: '2-2', h4: '4294967295' });
  validateAwgProfile({ ...SAMPLE, h1: '0-9', h2: '10-19', h3: '20-4294967294', h4: '4294967295' });
  // The MTU rule is mtu + s4 <= 1420.
  validateAwgProfile(SAMPLE, { mtu: 1408 });
  assert.equal(maxMtuFor(SAMPLE), 1408);
});

test('validation rejects wrong types, ranges and unknown keys', () => {
  rejects(null);
  rejects(undefined);
  rejects('{}');
  rejects([]);
  rejects([SAMPLE]);
  rejects({}, /нет параметра v/);
  for (const key of Object.keys(SAMPLE)) {
    const { [key]: _, ...rest } = SAMPLE;
    rejects(rest, new RegExp(`нет параметра ${key}`));
  }
  rejects({ ...SAMPLE, extra: 1 }, /неизвестный параметр/);
  rejects({ ...SAMPLE, PostUp: 'x' }, /неизвестный параметр/);
  rejects({ ...SAMPLE, headerProtectionKey: 'x' }, /неизвестный параметр/);
  rejects({ ...SAMPLE, i6: '<t>' }, /неизвестный параметр/);

  for (const v of [0, 2, '1', 1.5, null, true]) rejects({ ...SAMPLE, v }, /^v:/);

  for (const key of ['jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4']) {
    for (const bad of ['4', 4.5, -1, NaN, Infinity, null, true, [4], { valueOf: () => 4 }, 2 ** 53, 1e21]) {
      rejects({ ...SAMPLE, [key]: bad }, new RegExp(`^${key}:`));
    }
  }
  rejects({ ...SAMPLE, jc: 0 }, /^jc:/);
  rejects({ ...SAMPLE, jc: 17 }, /^jc:/);
  rejects({ ...SAMPLE, jmin: 0 }, /^jmin:/);
  rejects({ ...SAMPLE, jmax: 1281 }, /^jmax:/);
  rejects({ ...SAMPLE, jmin: 87, jmax: 87 }, /jmin должен быть меньше jmax/);
  rejects({ ...SAMPLE, jmin: 88, jmax: 87 }, /jmin должен быть меньше jmax/);
  rejects({ ...SAMPLE, s1: 151 }, /^s1:/);
  rejects({ ...SAMPLE, s2: 151 }, /^s2:/);
  rejects({ ...SAMPLE, s3: 65 }, /^s3:/);
  rejects({ ...SAMPLE, s4: 33 }, /^s4:/);

  // 148 + s1 = 92 + s2 and 92 + s2 = 64 + s3 (148 + s1 = 64 + s3 needs s3 > 64).
  rejects({ ...SAMPLE, s1: 20, s2: 76 }, /должны быть разными/);
  rejects({ ...SAMPLE, s2: 12, s3: 40 }, /должны быть разными/);
  rejects({ ...SAMPLE, s1: 0, s2: 56 }, /должны быть разными/);

  rejects(SAMPLE, /MTU 1409 слишком велик.*не больше 1408/, { mtu: 1409 });
  rejects({ ...SAMPLE, s4: 32 }, /MTU/, { mtu: 1389 });
});

test('validation rejects malformed, overlapping and injected header values', () => {
  const badHeaders = [
    5, 5.5, null, undefined, true, ['5'], {},
    '', ' ', '-', '5-', '-5', '5--6', '5-6-7', '05', '00', '5-06', '+5', '5.0', '5e3', '0x10', '1_000',
    ' 5', '5 ', '5 - 6', '5,6', '５',
    '4294967296', '5-4294967296', '99999999999', '10-9',
    // Attempts to smuggle extra lines or keys into a config file / UAPI text.
    '5\n', '5\nprivate_key=00', '5\r\nPrivateKey = x', '5\rx', '5#6', '5 # c', '5=6', 'h2=5', '5\u0000', '5\u2028', '5;6',
  ];
  for (const key of ['h1', 'h2', 'h3', 'h4']) {
    for (const bad of badHeaders) rejects({ ...SAMPLE, [key]: bad }, new RegExp(`^${key}:`));
  }

  const overlap = /пересекаются/;
  rejects({ ...SAMPLE, h1: '5', h2: '5' }, overlap);
  rejects({ ...SAMPLE, h4: SAMPLE.h1 }, overlap);
  rejects({ ...SAMPLE, h1: '10-20', h2: '20-30' }, overlap);
  rejects({ ...SAMPLE, h1: '10-20', h2: '15' }, overlap);
  rejects({ ...SAMPLE, h1: '0-4294967295', h2: '7' }, overlap);
  rejects({ ...SAMPLE, h1: '100-200', h2: '300-400', h3: '500-600', h4: '150-550' }, overlap);
  // Touching ranges do not overlap.
  validateAwgProfile({ ...SAMPLE, h1: '10-20', h2: '21-30', h3: '31', h4: '32-40' });
});

test('signature packets: grammar, size limits and injection attempts', () => {
  const good = [
    '<t>',
    '<b 0x00>',
    '<b 0xc0ffee>',
    '<r 1>',
    '<rc 999>',
    '<rd 16>',
    '<r 2><b 0x858000010001000000000669636c6f756403636f6d0000010001>',
    '<b 0x0102><t><rc 8><rd 4><r 16>',
    `<b 0x${'ab'.repeat(256)}>`,
    // Exactly 1200 bytes: 256 + 944.
    `<b 0x${'00'.repeat(256)}><r 944>`,
  ];
  for (const value of good) {
    assert.equal(isAwgSignature(value), true, value.slice(0, 40));
    assert.equal(validateAwgProfile({ ...SAMPLE, i1: value, i5: value }).i5, value);
  }

  const bad = [
    7, null, undefined, true, ['<t>'], {},
    '', ' ', '<t> ', ' <t>', '<t> <t>', '<t>\n', '<t>\n<t>', '<t>\r\n', '<T>',
    '<b>', '<b 0x>', '<b 0xa>', '<b 0xabc>', '<b c0ffee>', '<b 0xC0FFEE>', '<b 0xzz>', '<b  0x00>', '<b 0x00 >',
    `<b 0x${'ab'.repeat(257)}>`,
    '<r>', '<r 0>', '<r 01>', '<r 1000>', '<r -1>', '<r 1.5>', '<rc>', '<rd 0>', '<t 4>',
    // The kernel-only tag and the Go-only tags are outside the common subset.
    '<c>', '<d>', '<ds>', '<dz 4>',
    '<x 1>', '<r 1', 'r 1>', '<<t>>', 'plain',
    // Injection attempts.
    '<t>\nprivate_key=00', '<b 0x00>\nI2 = <t>', '<t>#', '<t>=', '<r 1>=x', '<t>\u0000', '<t>\u2028<t>', '<b 0xаб>',
    // Longer than 600 characters.
    '<t>'.repeat(201),
    // Grammatical, but the datagram would be 1201 bytes.
    `<b 0x${'00'.repeat(256)}><r 945>`,
    '<r 999><r 202>',
    '<t>'.repeat(100) + '<r 801>',
  ];
  for (const value of bad) {
    assert.equal(isAwgSignature(value), false, `accepted ${JSON.stringify(value)}`);
    for (const key of ['i1', 'i2', 'i3', 'i4', 'i5']) rejects({ ...SAMPLE, [key]: value }, new RegExp(`^${key}:`));
  }
  // Exactly at the limits: 600 characters, 1200 bytes.
  assert.equal(isAwgSignature('<t>'.repeat(200)), true);
  assert.equal(isAwgSignature('<r 999><r 201>'), true);
});

test('interface lines: canonical order, zero means absent, numbers as plain decimals', () => {
  assert.deepEqual(awgInterfaceLines(SAMPLE), [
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
  ]);
  const sparse = validateAwgProfile({ ...SAMPLE, s1: 0, s3: 0, s4: 0, i1: '<t>' });
  assert.deepEqual(awgInterfaceLines(sparse).slice(0, 4), ['Jc = 4', 'Jmin = 24', 'Jmax = 87', 'S2 = 22']);
  // Signature packets are for clients; the server interface does not get them.
  assert.ok(awgInterfaceLines(sparse).every((line) => !line.startsWith('I')));
  for (let i = 0; i < 200; i += 1) {
    for (const line of awgInterfaceLines(generateAwgProfile())) assert.match(line, /^[A-Z][a-z0-9]{1,3} = [0-9-]+$/);
  }
});

// The same list is run by the web, desktop and Android suites: one truth for
// what a valid profile is.
test('awg: shared contract vectors (tests/contract/awg-vectors.json)', () => {
  const { cases } = JSON.parse(readFileSync(new URL('../../tests/contract/awg-vectors.json', import.meta.url), 'utf8'));
  assert.ok(cases.length > 150);
  for (const { name, awg, mtu, expect } of cases) {
    const check = () => validateAwgProfile(awg, { mtu });
    if (expect === 'ok') assert.doesNotThrow(check, name);
    else assert.throws(check, AwgProfileError, name);
  }
});
