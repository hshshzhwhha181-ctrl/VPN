// Run: node --test web/setup/test/*.test.js
// The round-trip tests decode our symbols with the independent decoder `jsqr`.
// It is not a dependency of the repo: install it anywhere and point NODE_PATH
// at it (NODE_PATH=/some/dir/node_modules node --test web/setup/test/*.test.js).
// Without it those tests are reported as skipped.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const QR = require('../qr.js');
const WgConf = require('../wgconf.js');

let jsQR = null;
try {
  jsQR = require('jsqr');
} catch {
  jsQR = null;
}
const decoderMissing = jsQR ? false : 'jsqr is not installed (see the header of this file)';

// Second, optional decoder (@zxing/library, resolved the same way). Needed for
// one case only: jsqr 1.4.0 lists the version 23 alignment centres as
// 6, 30, 54, 74, 102 (the standard says 78), which corrupts more codewords
// than level L can repair, so it cannot read any valid 23-L symbol.
let zxing = null;
try {
  zxing = require('@zxing/library');
} catch {
  zxing = null;
}
const JSQR_BLIND_SPOT = '23-L';

// Renders the symbol dark-on-white with a quiet zone, `scale` pixels per module.
function rasterise(qr, scale = 4, border = 4) {
  const side = (qr.size + border * 2) * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.get(x, y)) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const at = (((y + border) * scale + dy) * side + (x + border) * scale + dx) * 4;
          pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
        }
      }
    }
  }
  return { pixels, side };
}

function decode(qr) {
  const { pixels, side } = rasterise(qr);
  return jsQR(pixels, side, side, { inversionAttempts: 'dontInvert' });
}

function decodeWithZxing(qr) {
  const scale = 4;
  const border = 4;
  const side = (qr.size + border * 2) * scale;
  const luminance = new Uint8ClampedArray(side * side).fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.get(x, y)) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          luminance[((y + border) * scale + dy) * side + (x + border) * scale + dx] = 0;
        }
      }
    }
  }
  const bitmap = new zxing.BinaryBitmap(new zxing.HybridBinarizer(new zxing.RGBLuminanceSource(luminance, side, side)));
  return new zxing.QRCodeReader().decode(bitmap).getText();
}

const sampleConfig = WgConf.build('OLUAoQyr1fVI3aZ6t7n0wGq1EyqpuE6Qgktc0Yl3fGs=', {
  address: '10.66.0.214/32',
  address6: 'fd66:6666:6666::d6/128',
  dns: ['1.1.1.1', '1.0.0.1'],
  mtu: 1280,
  serverPublicKey: 'hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo=',
  endpoint: 'vpn.example.com:51820',
  allowedIPs: ['0.0.0.0/0', '::/0'],
  persistentKeepalive: 25,
  presharedKey: '3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08='
});

test('picks the smallest version and rejects oversized input', () => {
  assert.equal(QR.encode('a', { ecc: 'L' }).version, 1);
  assert.equal(QR.encode('a'.repeat(17), { ecc: 'L' }).version, 1);
  assert.equal(QR.encode('a'.repeat(18), { ecc: 'L' }).version, 2);
  assert.equal(QR.encode('a'.repeat(14), { ecc: 'M' }).version, 1);
  assert.equal(QR.encode('a'.repeat(15), { ecc: 'M' }).version, 2);
  assert.equal(QR.encode('a'.repeat(450), { ecc: 'M' }).version, 16);
  assert.equal(QR.encode('a'.repeat(451), { ecc: 'M' }).version, 17);
  assert.equal(QR.encode('a'.repeat(2331), { ecc: 'M' }).version, 40);
  assert.equal(QR.encode('a'.repeat(2953), { ecc: 'L' }).version, 40);
  assert.throws(() => QR.encode('a'.repeat(2332), { ecc: 'M' }), RangeError);
  assert.throws(() => QR.encode('a', { ecc: 'Q' }), RangeError);
  assert.throws(() => QR.encode(42), TypeError);
  assert.equal(QR.encode('a').ecc, 'M');
});

test('function patterns are in place', () => {
  const qr = QR.encode(sampleConfig);
  assert.equal(qr.size, 17 + 4 * qr.version);
  const finderRow = [1, 1, 1, 1, 1, 1, 1];
  const middleRow = [1, 0, 1, 1, 1, 0, 1];
  for (const [ox, oy] of [[0, 0], [qr.size - 7, 0], [0, qr.size - 7]]) {
    assert.deepEqual(finderRow.map((_, i) => Number(qr.get(ox + i, oy))), finderRow);
    assert.deepEqual(middleRow.map((_, i) => Number(qr.get(ox + i, oy + 3))), middleRow);
  }
  for (let i = 8; i < qr.size - 8; i++) {
    assert.equal(qr.get(i, 6), i % 2 === 0, 'timing row');
    assert.equal(qr.get(6, i), i % 2 === 0, 'timing column');
  }
  assert.equal(qr.get(8, qr.size - 8), true, 'dark module');
  assert.equal(qr.get(-1, 0), false);
  assert.equal(qr.get(0, qr.size), false);
});

test('toPath covers exactly the dark modules', () => {
  const qr = QR.encode('strekoza', { ecc: 'M' });
  const path = QR.toPath(qr, 2);
  let dark = 0;
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) dark += qr.get(x, y) ? 1 : 0;
  let covered = 0;
  for (const match of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
    const [x, y, width] = [Number(match[1]) - 2, Number(match[2]) - 2, Number(match[3])];
    for (let i = 0; i < width; i++) assert.equal(qr.get(x + i, y), true);
    covered += width;
  }
  assert.equal(covered, dark);
  assert.equal(path.replace(/M\d+ \d+h\d+v1h-\d+z/g, ''), '');
});

test('a WireGuard config decodes back to the exact text', { skip: decoderMissing }, () => {
  for (const ecc of ['M', 'L']) {
    const qr = QR.encode(sampleConfig, { ecc });
    const result = decode(qr);
    assert.ok(result, 'decoder found the symbol');
    assert.equal(result.data, sampleConfig);
    assert.equal(result.version, qr.version);
  }
});

test('every version 1-40 at levels L and M decodes back', { skip: decoderMissing }, () => {
  for (const ecc of ['L', 'M']) {
    let length = 1;
    for (let version = 1; version <= 40; version++) {
      // Grow the payload until it needs exactly this version
      while (QR.encode('x'.repeat(length), { ecc }).version < version) length++;
      const payload = nodeCrypto.randomBytes(length).toString('base64').slice(0, length);
      const qr = QR.encode(payload, { ecc });
      assert.equal(qr.version, version);
      if (`${version}-${ecc}` === JSQR_BLIND_SPOT) continue; // covered by the next test
      const result = decode(qr);
      assert.ok(result, `version ${version}-${ecc} was found`);
      assert.equal(result.data, payload, `version ${version}-${ecc}`);
    }
  }
});

test('version 23-L decodes back (second decoder)', { skip: zxing ? false : '@zxing/library is not installed' }, () => {
  // Fixed payload: this decoder's locator is not reliable on every random symbol
  let payload = '';
  for (let i = 0; payload.length < 1091; i++) {
    payload += nodeCrypto.createHash('sha256').update('strekoza-' + i).digest('base64');
  }
  payload = payload.slice(0, 1091);
  const qr = QR.encode(payload, { ecc: 'L' });
  assert.equal(qr.version, 23);
  assert.equal(decodeWithZxing(qr), payload);
});

test('binary and UTF-8 payloads survive, and every mask is exercised', { skip: decoderMissing }, () => {
  const masks = new Set();
  for (let i = 0; i < 160; i++) {
    const bytes = Uint8Array.from(nodeCrypto.randomBytes(1 + (i * 7) % 300));
    const qr = QR.encode(bytes, { ecc: i % 2 ? 'M' : 'L' });
    masks.add(qr.mask);
    const result = decode(qr);
    assert.ok(result, `payload ${i} was found`);
    assert.deepEqual(Uint8Array.from(result.binaryData), bytes);
  }
  assert.equal(masks.size, 8, 'all eight masks chosen at least once: ' + [...masks].sort());

  const text = 'Стрекоза VPN: ключ создан на устройстве';
  const decoded = decode(QR.encode(text));
  assert.equal(Buffer.from(decoded.binaryData).toString('utf8'), text);
});
