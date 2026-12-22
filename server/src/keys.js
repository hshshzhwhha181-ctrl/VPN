// WireGuard key helpers: Curve25519 keys as standard base64 of 32 raw bytes.

import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';

// 32 bytes encode to 43 significant characters plus one '='; the last
// significant character carries only 4 bits, hence the restricted alphabet.
const KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const KEY_BYTES = 32;
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const ZERO_KEY = Buffer.alloc(KEY_BYTES).toString('base64');

export function isValidKey(value) {
  return (
    typeof value === 'string' &&
    KEY_RE.test(value) &&
    Buffer.from(value, 'base64').length === KEY_BYTES
  );
}

export function isUsablePublicKey(value) {
  return isValidKey(value) && value !== ZERO_KEY;
}

export function generatePrivateKey() {
  const key = randomBytes(KEY_BYTES);
  // Same clamping as `wg genkey`, so the stored key is in canonical form.
  key[0] &= 248;
  key[31] = (key[31] & 127) | 64;
  return key.toString('base64');
}

export function publicKeyFromPrivate(privateKey) {
  if (!isValidKey(privateKey)) throw new TypeError('invalid private key');
  const der = Buffer.concat([PKCS8_X25519_PREFIX, Buffer.from(privateKey, 'base64')]);
  const publicKey = createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
  return Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
}

export function generatePresharedKey() {
  return randomBytes(KEY_BYTES).toString('base64');
}
