'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPair } = require('../../src/core/keys');

const serverKeys = generateKeyPair();
const presharedKey = generateKeyPair().privateKey;

/** The obfuscation profile of the example in the AmneziaWG spec (section 6.1). */
const awgProfile = Object.freeze({
  v: 1, jc: 4, jmin: 24, jmax: 87, s1: 123, s2: 22, s3: 40, s4: 12,
  h1: '722277631-946167158', h2: '1678580771-1828181429', h3: '1459572522-1563351361', h4: '119074661-286572083',
});

/** GET /api/v1/info exactly as the server contract describes it. */
function infoBody(overrides = {}) {
  return {
    name: 'Стрекоза', location: 'Амстердам', version: '1.2.1', enrollKeyRequired: false,
    endpoint: 'vpn.example.com:51820', publicKey: serverKeys.publicKey, releasesUrl: null,
    protocol: 'amneziawg', awg: 1, servers: [],
    ...overrides,
  };
}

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
    awg: 'awg' in overrides ? overrides.awg : { ...awgProfile },
  };
}

function tempDir(t, prefix = 'strekoza-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

module.exports = { awgProfile, enrollmentBody, infoBody, serverKeys, presharedKey, tempDir };
