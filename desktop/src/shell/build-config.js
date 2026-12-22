'use strict';

// Build-time client configuration, written by scripts/write-build-config.js.
// A missing file is a developer build: the app starts in the "setup" state.

const fs = require('node:fs');
const path = require('node:path');
const { normalizeServerUrl, isKey, isPlainObject } = require('../core/validate');
const { cleanKey } = require('../core/invite');

const BUILD_CONFIG_FILE = path.resolve(__dirname, '..', '..', 'build-config.json');

/** Validate raw values ({ serverUrl, enrollKey, serverPublicKey }); throws on anything malformed. */
function normalizeBuildConfig(raw) {
  if (!isPlainObject(raw) || !raw.serverUrl) return {};
  if (raw.serverPublicKey && !isKey(raw.serverPublicKey)) throw new Error('VPN_SERVER_PUBKEY is not a WireGuard public key');
  return {
    serverUrl: normalizeServerUrl(raw.serverUrl),
    enrollKey: cleanKey(raw.enrollKey ?? null),
    serverPublicKey: raw.serverPublicKey || null,
  };
}

function loadBuildConfig(file = BUILD_CONFIG_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  return normalizeBuildConfig(JSON.parse(text));
}

module.exports = { BUILD_CONFIG_FILE, loadBuildConfig, normalizeBuildConfig };
