'use strict';

// Bakes the server into the client at build time.
//
//   VPN_SERVER_URL=https://vpn.example.com [VPN_ENROLL_KEY=...] [VPN_SERVER_PUBKEY=...] \
//     node scripts/write-build-config.js
//
// Writes desktop/build-config.json (git-ignored, packaged with the app). Without
// VPN_SERVER_URL the file is removed: a developer build that starts in "setup".

const fs = require('node:fs');
const { BUILD_CONFIG_FILE, normalizeBuildConfig } = require('../src/shell/build-config');

const { VPN_SERVER_URL, VPN_ENROLL_KEY, VPN_SERVER_PUBKEY } = process.env;

if (!VPN_SERVER_URL) {
  fs.rmSync(BUILD_CONFIG_FILE, { force: true });
  console.log('VPN_SERVER_URL is not set: developer build, the app will ask for a server.');
} else {
  let config;
  try {
    config = normalizeBuildConfig({
      serverUrl: VPN_SERVER_URL,
      enrollKey: VPN_ENROLL_KEY || null,
      serverPublicKey: VPN_SERVER_PUBKEY || null,
    });
  } catch (err) {
    console.error(`Invalid build configuration: ${err.message}`);
    process.exit(1);
  }
  fs.writeFileSync(BUILD_CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`Server baked in: ${config.serverUrl}${config.enrollKey ? ' (with enroll key)' : ''}${config.serverPublicKey ? ' (public key pinned)' : ''}`);
}
