import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  generatePresharedKey,
  generatePrivateKey,
  isUsablePublicKey,
  isValidKey,
  publicKeyFromPrivate,
} from '../src/keys.js';

const hexToKey = (hex) => Buffer.from(hex, 'hex').toString('base64');

// `awg` and stock `wg` derive keys identically; either one will do.
function keyTool() {
  for (const tool of ['awg', 'wg']) {
    try {
      execFileSync(tool, ['--version'], { stdio: 'ignore' });
      return tool;
    } catch {
      // Not installed.
    }
  }
  return null;
}

test('public key derivation matches the RFC 7748 X25519 vectors', () => {
  assert.equal(
    publicKeyFromPrivate(hexToKey('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a')),
    hexToKey('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a'),
  );
  assert.equal(
    publicKeyFromPrivate(hexToKey('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb')),
    hexToKey('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f'),
  );
});

test('generated keys are 32 bytes of canonical base64, clamped like wg genkey', () => {
  for (let i = 0; i < 50; i += 1) {
    const privateKey = generatePrivateKey();
    const raw = Buffer.from(privateKey, 'base64');
    assert.equal(privateKey.length, 44);
    assert.equal(raw.length, 32);
    assert.equal(raw[0] & 7, 0);
    assert.equal(raw[31] & 0xc0, 0x40);
    assert.ok(isValidKey(privateKey));
    assert.ok(isUsablePublicKey(publicKeyFromPrivate(privateKey)));
    assert.ok(isValidKey(generatePresharedKey()));
  }
  assert.notEqual(generatePrivateKey(), generatePrivateKey());
});

test('key validation rejects everything that is not a 32-byte base64 key', () => {
  const good = publicKeyFromPrivate(generatePrivateKey());
  assert.ok(isValidKey(good));
  const bad = [
    '',
    'short',
    good.slice(0, 43),
    `${good}A`,
    `${good.slice(0, 43)}!`,
    good.replace(/.$/, ''),
    `${good.slice(0, 42)}B=`, // non-canonical trailing bits
    Buffer.alloc(31).toString('base64'),
    Buffer.alloc(33).toString('base64'),
    Buffer.alloc(32, 1).toString('base64url'),
    ` ${good.slice(1)}`,
    `${good}\n`,
    null,
    undefined,
    42,
    {},
  ];
  for (const value of bad) assert.equal(isValidKey(value), false, `accepted ${JSON.stringify(value)}`);
  assert.equal(isUsablePublicKey(Buffer.alloc(32).toString('base64')), false);
  assert.throws(() => publicKeyFromPrivate('nope'), TypeError);
});

test('derivation agrees with `awg pubkey` / `wg pubkey`', { skip: keyTool() === null && 'neither awg nor wg is installed' }, () => {
  const tool = keyTool();
  for (let i = 0; i < 5; i += 1) {
    const privateKey = generatePrivateKey();
    const expected = execFileSync(tool, ['pubkey'], { input: `${privateKey}\n` }).toString().trim();
    assert.equal(publicKeyFromPrivate(privateKey), expected);
  }
});
