'use strict';

// WireGuard identity keys: Curve25519 (X25519), exchanged as base64 of the raw 32 bytes.

const crypto = require('node:crypto');
const { isKey } = require('./validate');

// DER prefix of a PKCS#8 PrivateKeyInfo wrapping a raw 32-byte X25519 private key (RFC 8410).
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

function rawPublicKey(keyObject) {
  // The SubjectPublicKeyInfo encoding ends with the raw 32-byte key.
  return keyObject.export({ format: 'der', type: 'spki' }).subarray(-32);
}

/** Derive the base64 public key from a base64 private key. */
function publicKeyFromPrivate(privateKey) {
  if (!isKey(privateKey)) throw new TypeError('invalid WireGuard private key');
  const der = Buffer.concat([PKCS8_PREFIX, Buffer.from(privateKey, 'base64')]);
  const keyObject = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  return rawPublicKey(crypto.createPublicKey(keyObject)).toString('base64');
}

/** Generate a fresh keypair: { privateKey, publicKey }, both base64. */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64'),
    publicKey: rawPublicKey(publicKey).toString('base64'),
  };
}

module.exports = { generateKeyPair, publicKeyFromPrivate };
