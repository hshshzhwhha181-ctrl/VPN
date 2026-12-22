'use strict';

// Build-time client configuration, written by scripts/write-build-config.js.
// A missing file is a developer build: the app starts in the "setup" state.
//
//   { serverUrls: string[], enrollKey: string|null, serverPublicKeys: string[] }
//
// serverUrls are the servers of one fleet (they share the enroll key); the
// client picks among them by itself. A non-empty serverPublicKeys makes the
// client refuse every server whose public key is not listed.

const fs = require('node:fs');
const path = require('node:path');
const { normalizeServerUrl, isKey, isPlainObject, MAX_KNOWN_SERVERS } = require('../core/validate');
const { cleanKey } = require('../core/invite');

const BUILD_CONFIG_FILE = path.resolve(__dirname, '..', '..', 'build-config.json');

/** A comma-separated string or an array -> trimmed, non-empty entries. */
function listOf(value) {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return items.map((item) => (typeof item === 'string' ? item.trim() : item)).filter((item) => item !== '');
}

const unique = (items) => items.filter((item, index) => items.indexOf(item) === index);

/**
 * Validate raw values; throws on anything malformed. Accepted fields:
 * serverUrls / serverUrl (list first, then the single-server alias),
 * enrollKey, serverPublicKeys / serverPublicKey. Lists may be arrays or
 * comma-separated strings, which is how they arrive from the environment.
 */
function normalizeBuildConfig(raw) {
  if (!isPlainObject(raw)) return {};
  const serverUrls = unique([...listOf(raw.serverUrls), ...listOf(raw.serverUrl)].map((url) => normalizeServerUrl(url)));
  if (serverUrls.length === 0) return {};
  if (serverUrls.length > MAX_KNOWN_SERVERS) throw new Error(`at most ${MAX_KNOWN_SERVERS} servers can be baked in`);
  const serverPublicKeys = unique([...listOf(raw.serverPublicKeys), ...listOf(raw.serverPublicKey)]);
  if (!serverPublicKeys.every(isKey)) throw new Error('VPN_SERVER_PUBKEYS holds something that is not a server public key');
  return {
    serverUrls,
    enrollKey: cleanKey(raw.enrollKey ?? null),
    serverPublicKeys,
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
