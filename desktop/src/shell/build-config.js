'use strict';

// Build-time client configuration, written by scripts/write-build-config.js.
// A missing file is a developer build: the app starts in the "setup" state.
//
//   { serverUrls: string[], enrollKey: string|null, serverPublicKeys: string[],
//     serverLocations?: { [url]: string } }
//
// serverUrls are the servers of one fleet (they share the enroll key); the
// client picks among them by itself. A non-empty serverPublicKeys makes the
// client refuse every server whose public key is not listed. serverLocations say
// where the servers stand until they do so themselves.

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

/** The places of the servers, by URL; serverUrls as given, before repeated ones are dropped. */
function placesOf(value, serverUrls) {
  if (isPlainObject(value)) return value;
  const places = typeof value === 'string' && value ? value.split(',').map((place) => place.trim()) : [];
  if (places.length > serverUrls.length) throw new Error(`VPN_SERVER_LOCATIONS: ${places.length} places for ${serverUrls.length} servers`);
  // eslint-disable-next-line no-control-regex
  if (places.some((place) => place.length > 64 || /[\u0000-\u001f]/.test(place))) throw new Error('VPN_SERVER_LOCATIONS holds something that is not the name of a place');
  return Object.fromEntries(places.map((place, index) => [serverUrls[index], place]).filter(([, place]) => place));
}

/**
 * Validate raw values; throws on anything malformed. Accepted fields:
 * serverUrls / serverUrl (list first, then the single-server alias),
 * enrollKey, serverPublicKeys / serverPublicKey, serverLocations (places in the
 * order of the URLs, or an object). Lists may be arrays or comma-separated
 * strings, which is how they arrive from the environment.
 */
function normalizeBuildConfig(raw) {
  if (!isPlainObject(raw)) return {};
  const given = [...listOf(raw.serverUrls), ...listOf(raw.serverUrl)].map((url) => normalizeServerUrl(url));
  const serverUrls = unique(given);
  if (serverUrls.length === 0) return {};
  if (serverUrls.length > MAX_KNOWN_SERVERS) throw new Error(`at most ${MAX_KNOWN_SERVERS} servers can be baked in`);
  const serverPublicKeys = unique([...listOf(raw.serverPublicKeys), ...listOf(raw.serverPublicKey)]);
  if (!serverPublicKeys.every(isKey)) throw new Error('VPN_SERVER_PUBKEYS holds something that is not a server public key');
  const serverLocations = placesOf(raw.serverLocations, given);
  return {
    serverUrls,
    enrollKey: cleanKey(raw.enrollKey ?? null),
    serverPublicKeys,
    ...(Object.keys(serverLocations).length > 0 ? { serverLocations } : {}),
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
