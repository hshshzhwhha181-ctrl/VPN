// Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const X25519 = require('../../../web/setup/x25519.js');

const hex = (text) => Uint8Array.from(Buffer.from(text, 'hex'));
const toHex = (bytes) => Buffer.from(bytes).toString('hex');

test('RFC 7748 section 5.2 test vectors', () => {
  assert.equal(
    toHex(X25519.scalarMult(
      hex('a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4'),
      hex('e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c')
    )),
    'c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552'
  );
  // The second vector has the top bit of u set; it must be ignored.
  assert.equal(
    toHex(X25519.scalarMult(
      hex('4b66e9d4d1b4673c5ad22691957d6af5c11b6421e0ea01d42ca4169e7918ba0d'),
      hex('e5210f12786811d3f4b7959d0538ae2c31dbe7106fc03c3efc4cd549c715a493')
    )),
    '95cbde9476e8907d7aade45cb4b873f88b595a68799fa152e6f8f7647aac7957'
  );
});

test('RFC 7748 section 5.2 iterated vectors (1 and 1000 rounds)', () => {
  let k = hex('0900000000000000000000000000000000000000000000000000000000000000');
  let u = k;
  for (let round = 1; round <= 1000; round++) {
    const next = X25519.scalarMult(k, u);
    u = k;
    k = next;
    if (round === 1) {
      assert.equal(toHex(k), '422c8e7a6227d7bca1350b3e2bb7279f7897b87bb6854b783c60e80311ae3079');
    }
  }
  assert.equal(toHex(k), '684cf59ba83309552800ef566f2f4d3c1c3887c49360e3875f2eb94d99532c51');
});

test('RFC 7748 section 6.1 Diffie-Hellman example', () => {
  const alicePrivate = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const bobPrivate = hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
  const alicePublic = X25519.publicKey(alicePrivate);
  const bobPublic = X25519.publicKey(bobPrivate);
  assert.equal(toHex(alicePublic), '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
  assert.equal(toHex(bobPublic), 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
  const shared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';
  assert.equal(toHex(X25519.scalarMult(alicePrivate, bobPublic)), shared);
  assert.equal(toHex(X25519.scalarMult(bobPrivate, alicePublic)), shared);
});

test('matches the platform implementation for random keys', () => {
  for (let i = 0; i < 64; i++) {
    const mine = nodeCrypto.generateKeyPairSync('x25519');
    const theirs = nodeCrypto.generateKeyPairSync('x25519');
    const myPrivate = Uint8Array.from(mine.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(16));
    const myPublic = Uint8Array.from(mine.publicKey.export({ format: 'der', type: 'spki' }).subarray(12));
    const theirPublic = Uint8Array.from(theirs.publicKey.export({ format: 'der', type: 'spki' }).subarray(12));
    assert.equal(toHex(X25519.publicKey(myPrivate)), toHex(myPublic));
    assert.equal(
      toHex(X25519.scalarMult(myPrivate, theirPublic)),
      toHex(nodeCrypto.diffieHellman({ privateKey: mine.privateKey, publicKey: theirs.publicKey }))
    );
  }
});

test('generateKeyPair: WebCrypto path yields a clamped key whose public half matches the pure-JS ladder', async () => {
  const pair = await X25519.generateKeyPair(nodeCrypto.webcrypto);
  assert.equal(pair.source, 'webcrypto');
  assert.equal(pair.privateKey.length, 32);
  assert.equal(pair.publicKey.length, 32);
  assert.equal(pair.privateKey[0] & 7, 0);
  assert.equal(pair.privateKey[31] & 0xc0, 0x40);
  assert.equal(toHex(X25519.publicKey(pair.privateKey)), toHex(pair.publicKey));
});

test('generateKeyPair: falls back to pure JS without WebCrypto X25519', async () => {
  const getRandomValues = (array) => nodeCrypto.webcrypto.getRandomValues(array);
  const noSubtle = await X25519.generateKeyPair({ getRandomValues });
  assert.equal(noSubtle.source, 'js');
  assert.equal(toHex(X25519.publicKey(noSubtle.privateKey)), toHex(noSubtle.publicKey));

  const rejecting = {
    getRandomValues,
    subtle: { generateKey: () => Promise.reject(new DOMException('no X25519', 'NotSupportedError')) }
  };
  const fallback = await X25519.generateKeyPair(rejecting);
  assert.equal(fallback.source, 'js');
  assert.equal(fallback.privateKey[0] & 7, 0);
  assert.equal(fallback.privateKey[31] & 0xc0, 0x40);
  // Cross-check the fallback pair against the platform implementation
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(fallback.privateKey)]);
  const key = nodeCrypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const expected = nodeCrypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(12);
  assert.equal(toHex(fallback.publicKey), toHex(expected));

  await assert.rejects(X25519.generateKeyPair({}), /random/);
});

test('base64 round trip and validation', () => {
  for (let length = 0; length <= 40; length++) {
    const bytes = nodeCrypto.randomBytes(length);
    const text = X25519.toBase64(Uint8Array.from(bytes));
    assert.equal(text, bytes.toString('base64'));
    assert.equal(toHex(X25519.fromBase64(text)), bytes.toString('hex'));
  }
  assert.throws(() => X25519.fromBase64('abc'), TypeError);
  assert.throws(() => X25519.fromBase64('ab!d'), TypeError);
  assert.throws(() => X25519.scalarMult(new Uint8Array(31), new Uint8Array(32)), TypeError);
});
