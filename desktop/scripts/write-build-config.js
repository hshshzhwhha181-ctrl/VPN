'use strict';

// Bakes the servers into the client at build time.
//
//   VPN_SERVER_URLS=https://a.example.com,https://b.example.com \
//     [VPN_SERVER_LOCATIONS=Stockholm,Frankfurt] \
//     [VPN_ENROLL_KEY=...] [VPN_SERVER_PUBKEYS=<base64>,<base64>] \
//     node scripts/write-build-config.js
//
// VPN_SERVER_URL and VPN_SERVER_PUBKEY are accepted as one-element aliases; when
// both forms are set the lists are joined, the plural one first.
//
// Writes desktop/build-config.json (git-ignored, packaged with the app). Without
// any server the file is removed: a developer build that starts in "setup".

const fs = require('node:fs');
const { BUILD_CONFIG_FILE, normalizeBuildConfig } = require('../src/shell/build-config');

const { VPN_SERVER_URLS, VPN_SERVER_URL, VPN_SERVER_LOCATIONS, VPN_ENROLL_KEY, VPN_SERVER_PUBKEYS, VPN_SERVER_PUBKEY } = process.env;

let config;
try {
  config = normalizeBuildConfig({
    serverUrls: VPN_SERVER_URLS || '',
    serverUrl: VPN_SERVER_URL || '',
    serverLocations: VPN_SERVER_LOCATIONS || '',
    enrollKey: VPN_ENROLL_KEY || null,
    serverPublicKeys: VPN_SERVER_PUBKEYS || '',
    serverPublicKey: VPN_SERVER_PUBKEY || '',
  });
} catch (err) {
  console.error(`Invalid build configuration: ${err.message}`);
  process.exit(1);
}

if (!config.serverUrls) {
  fs.rmSync(BUILD_CONFIG_FILE, { force: true });
  console.log('VPN_SERVER_URLS is not set: developer build, the app will ask for a server.');
} else {
  fs.writeFileSync(BUILD_CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`);
  const pins = config.serverPublicKeys.length;
  console.log(`Servers baked in: ${config.serverUrls.join(', ')}${config.enrollKey ? ' (with enroll key)' : ''}${pins ? ` (${pins} public key${pins > 1 ? 's' : ''} pinned)` : ''}`);
}
