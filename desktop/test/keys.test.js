'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPair, publicKeyFromPrivate } = require('../src/core/keys');
const { isKey } = require('../src/core/validate');

test('derives the public key of the RFC 7748 section 6.1 vector', () => {
  const alicePrivate = Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a', 'hex').toString('base64');
  const alicePublic = Buffer.from('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a', 'hex').toString('base64');
  assert.equal(publicKeyFromPrivate(alicePrivate), alicePublic);
});

test('derives the public key of a key made by wg(8)', () => {
  // The pair shown in wg(8); the expected value was confirmed here with "wg pubkey".
  assert.equal(
    publicKeyFromPrivate('yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk='),
    'HIgo9xNzJMWLKASShiTqIybxZ0U3wGLiUeJ1PKf8ykw=',
  );
});

test('generates distinct, well-formed keypairs', () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  assert.ok(isKey(a.privateKey) && isKey(a.publicKey));
  assert.notEqual(a.privateKey, b.privateKey);
  assert.equal(publicKeyFromPrivate(a.privateKey), a.publicKey);
});

test('rejects malformed private keys', () => {
  for (const bad of ['', 'short', 'A'.repeat(44), `${'A'.repeat(43)}=\n`, null, 42]) {
    assert.throws(() => publicKeyFromPrivate(bad), TypeError);
  }
});
