'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPair } = require('../../src/core/keys');

const serverKeys = generateKeyPair();
const presharedKey = generateKeyPair().privateKey;

/** A response body exactly as the server contract describes it. */
function enrollmentBody(overrides = {}) {
  return {
    peer: { address: '10.66.0.7/32', address6: 'fd66:6666:6666::7/128', dns: ['1.1.1.1', '1.0.0.1'], mtu: 1280, ...overrides.peer },
    server: {
      publicKey: serverKeys.publicKey,
      endpoint: 'vpn.example.com:51820',
      allowedIPs: ['0.0.0.0/0', '::/0'],
      persistentKeepalive: 25,
      name: 'Стрекоза',
      location: 'Амстердам',
      ...overrides.server,
    },
    presharedKey: 'presharedKey' in overrides ? overrides.presharedKey : presharedKey,
  };
}

function tempDir(t, prefix = 'strekoza-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

module.exports = { enrollmentBody, serverKeys, presharedKey, tempDir };
