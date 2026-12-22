'use strict';

// Validators for everything that crosses a trust boundary: server responses,
// data read back from disk, IPC payloads. Values accepted here end up in a
// tunnel config owned by root/SYSTEM, so each check is an allow-list.

const net = require('node:net');

const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const HOST_LABEL_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// C0 controls, DEL, C1 controls, and the Unicode line/paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

// The AmneziaWG parameter generation this client understands ("awg.v").
// 1 = the AWG 2.0 subset: Jc, Jmin, Jmax, S1-S4, H1-H4, optional I1-I5.
const AWG_GENERATION = 1;
const AWG_PROTOCOL = 'amneziawg';
const AWG_NUMBERS = ['jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4'];
const AWG_HEADERS = ['h1', 'h2', 'h3', 'h4'];
const AWG_SIGNATURES = ['i1', 'i2', 'i3', 'i4', 'i5'];
const AWG_KEYS = new Set(['v', ...AWG_NUMBERS, ...AWG_HEADERS, ...AWG_SIGNATURES]);
// A message type: one u32 or an inclusive "lo-hi" range.
const AWG_HEADER_RE = /^(0|[1-9][0-9]{0,9})(-(0|[1-9][0-9]{0,9}))?$/;
// A signature datagram: the tags every AmneziaWG implementation understands.
const AWG_SIGNATURE_RE = /^(<b 0x([0-9a-f]{2}){1,256}>|<t>|<r [1-9][0-9]{0,2}>|<rc [1-9][0-9]{0,2}>|<rd [1-9][0-9]{0,2}>)+$/;
const AWG_SIGNATURE_MAX_LENGTH = 600;
const AWG_SIGNATURE_MAX_BYTES = 1200;
const U32_MAX = 4294967295;
// Handshake initiation / response / cookie reply sizes of the protocol.
const WG_MESSAGE_SIZES = [148, 92, 64];
const MAX_KNOWN_SERVERS = 16;

class ValidationError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]  'update_required' when the data is well-formed but newer than this client
   */
  constructor(message, code = 'invalid') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

function fail(message, code) {
  throw new ValidationError(message, code);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A WireGuard key: canonical base64 of exactly 32 bytes. */
function isKey(value) {
  if (typeof value !== 'string' || !KEY_RE.test(value)) return false;
  const raw = Buffer.from(value, 'base64');
  return raw.length === 32 && raw.toString('base64') === value;
}

function isCleanString(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength && !CONTROL_RE.test(value);
}

function isHostname(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false;
  return value.split('.').every((label) => HOST_LABEL_RE.test(label));
}

function isPort(value) {
  return /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= 65535;
}

/** "host:port" where host is a DNS name, an IPv4 literal or a bracketed IPv6 literal. */
function isEndpoint(value) {
  if (typeof value !== 'string' || value.length > 270) return false;
  const v6 = /^\[([0-9A-Fa-f:.]+)\]:([0-9]+)$/.exec(value);
  if (v6) return net.isIPv6(v6[1]) && isPort(v6[2]);
  const split = value.lastIndexOf(':');
  if (split <= 0) return false;
  const host = value.slice(0, split);
  if (host.includes(':')) return false;
  return (net.isIPv4(host) || isHostname(host)) && isPort(value.slice(split + 1));
}

/** "address/prefix" for the given IP family (4 or 6), or either family when omitted. */
function isCidr(value, family) {
  if (typeof value !== 'string' || value.length > 49) return false;
  const match = /^([0-9A-Fa-f:.]+)\/([0-9]{1,3})$/.exec(value);
  if (!match) return false;
  const actual = net.isIP(match[1]);
  if (actual === 0 || (family && actual !== family)) return false;
  return Number(match[2]) <= (actual === 4 ? 32 : 128) && String(Number(match[2])) === match[2];
}

/** A display-only label: control characters are refused, anything beyond 64 characters is cut off. */
function label(value, field) {
  if (!isCleanString(value, 256)) fail(field);
  return Array.from(value).slice(0, 64).join('');
}

/**
 * Normalise a server base URL typed by a user or baked in at build time.
 * Only http and https are accepted; path, query, fragment and credentials are dropped.
 */
function normalizeServerUrl(input) {
  if (!isCleanString(input, 2048) || input.trim() === '') fail('empty server url');
  let text = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    fail('malformed server url');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') fail('unsupported url scheme');
  if (url.username || url.password) fail('credentials in url are not allowed');
  if (!url.hostname) fail('missing host');
  return url.origin;
}

function intBetween(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

/** Bytes a signature datagram ("I1".."I5") puts on the wire. */
function signatureBytes(text) {
  let total = 0;
  for (const [, hex, , count] of text.matchAll(/<b 0x([0-9a-f]+)>|<t>|<(r|rc|rd) ([0-9]+)>/g)) {
    if (hex !== undefined) total += hex.length / 2;
    else if (count !== undefined) total += Number(count);
    else total += 4;
  }
  return total;
}

/**
 * Validate the obfuscation profile of an enrollment (the "awg" object) and
 * return a fresh copy. These values are written into a config file and, on
 * other platforms, into the engine's line-based control protocol, so every
 * string is matched against a pattern that admits no line break, "=" or "#".
 *
 * A profile of any generation other than the one this client knows is reported
 * with the code 'update_required': the client must ask for an update, never
 * connect without obfuscation.
 *
 * @param {unknown} awg
 * @param {number} mtu  tunnel MTU of the same enrollment
 */
function normalizeAwg(awg, mtu) {
  if (!isPlainObject(awg)) fail('awg');
  if (!Number.isSafeInteger(awg.v)) fail('awg.v');
  if (awg.v !== AWG_GENERATION) fail('awg.v is a generation this client does not know', 'update_required');
  if (!Object.keys(awg).every((key) => AWG_KEYS.has(key))) fail('awg has unknown keys');

  if (!intBetween(awg.jc, 1, 16)) fail('awg.jc');
  if (!intBetween(awg.jmin, 1, 1280) || !intBetween(awg.jmax, 1, 1280) || awg.jmin >= awg.jmax) fail('awg.jmin/jmax');
  if (!intBetween(awg.s1, 0, 150)) fail('awg.s1');
  if (!intBetween(awg.s2, 0, 150)) fail('awg.s2');
  if (!intBetween(awg.s3, 0, 64)) fail('awg.s3');
  if (!intBetween(awg.s4, 0, 32)) fail('awg.s4');

  const ranges = AWG_HEADERS.map((key) => {
    const value = awg[key];
    if (typeof value !== 'string' || !AWG_HEADER_RE.test(value)) fail(`awg.${key}`);
    const [lo, hi = lo] = value.split('-').map(Number);
    if (lo > U32_MAX || hi > U32_MAX || lo > hi) fail(`awg.${key}`);
    return [lo, hi];
  }).sort((a, b) => a[0] - b[0]);
  if (ranges.some(([lo], i) => i > 0 && lo <= ranges[i - 1][1])) fail('awg headers overlap');

  const out = { v: AWG_GENERATION };
  for (const key of [...AWG_NUMBERS, ...AWG_HEADERS]) out[key] = awg[key];
  for (const key of AWG_SIGNATURES) {
    const value = awg[key];
    // Absent means "not configured"; an explicit null is malformed, as on every other client.
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > AWG_SIGNATURE_MAX_LENGTH || !AWG_SIGNATURE_RE.test(value)
      || signatureBytes(value) > AWG_SIGNATURE_MAX_BYTES) {
      fail(`awg.${key}`);
    }
    out[key] = value;
  }

  // Padded handshake messages must stay distinguishable by length, and the
  // padded transport packet must still fit the outer MTU.
  const sizes = WG_MESSAGE_SIZES.map((size, i) => size + awg[`s${i + 1}`]);
  if (new Set(sizes).size !== sizes.length) fail('awg padded sizes collide');
  if (mtu + awg.s4 > 1420) fail('awg.s4 does not fit the mtu');
  return out;
}

/** Validate an untrusted enrollment and return a fresh object holding only known fields. */
function normalizeEnrollment(body) {
  if (!isPlainObject(body) || !isPlainObject(body.peer) || !isPlainObject(body.server)) {
    fail('enrollment is not an object');
  }
  const { peer, server } = body;

  if (!isCidr(peer.address, 4)) fail('peer.address');
  if (peer.address6 != null && !isCidr(peer.address6, 6)) fail('peer.address6');
  if (!Array.isArray(peer.dns) || peer.dns.length > 4 || !peer.dns.every((ip) => typeof ip === 'string' && net.isIP(ip) !== 0)) {
    fail('peer.dns');
  }
  if (!Number.isInteger(peer.mtu) || peer.mtu < 1280 || peer.mtu > 1500) fail('peer.mtu');

  if (!isKey(server.publicKey)) fail('server.publicKey');
  if (!isEndpoint(server.endpoint)) fail('server.endpoint');
  if (!Array.isArray(server.allowedIPs) || server.allowedIPs.length === 0 || server.allowedIPs.length > 16
    || !server.allowedIPs.every((cidr) => isCidr(cidr))) {
    fail('server.allowedIPs');
  }
  const keepalive = server.persistentKeepalive;
  if (!Number.isInteger(keepalive) || keepalive < 0 || keepalive > 65535) fail('server.persistentKeepalive');
  const name = label(server.name, 'server.name');
  const location = label(server.location, 'server.location');

  if (body.presharedKey != null && !isKey(body.presharedKey)) fail('presharedKey');
  // No profile, no connection: a plain WireGuard tunnel is never an option.
  const awg = normalizeAwg(body.awg, peer.mtu);

  return {
    peer: {
      address: peer.address,
      address6: peer.address6 ?? null,
      dns: [...peer.dns],
      mtu: peer.mtu,
    },
    server: {
      publicKey: server.publicKey,
      endpoint: server.endpoint,
      allowedIPs: [...server.allowedIPs],
      persistentKeepalive: keepalive,
      name,
      location,
    },
    presharedKey: body.presharedKey ?? null,
    awg,
  };
}

/**
 * The "servers" list of /api/v1/info: other servers of the same fleet, as
 * origins. Entries that are not plain http(s) origins are dropped; what may be
 * done with the rest is decided by core/servers.js.
 */
function advertisedServers(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) fail('info.servers');
  const out = [];
  for (const entry of list.slice(0, 2 * MAX_KNOWN_SERVERS)) {
    if (!isCleanString(entry, 2048) || !/^https?:\/\//i.test(entry)) continue;
    let origin;
    try {
      origin = normalizeServerUrl(entry);
    } catch {
      continue;
    }
    // "Origin only": anything carrying a path or a query is not a base URL.
    if (entry.replace(/\/$/, '').toLowerCase() !== origin.toLowerCase() || out.includes(origin)) continue;
    out.push(origin);
  }
  return out;
}

/**
 * Validate an untrusted /api/v1/info body. `protocol` and `awg` are passed on
 * as found (null when absent, as on servers that predate AmneziaWG); whether
 * the server is usable is decided by the caller.
 */
function normalizeInfo(body) {
  if (!isPlainObject(body)) fail('info is not an object');
  const name = label(body.name, 'info.name');
  const location = label(body.location, 'info.location');
  if (!isCleanString(body.version, 32)) fail('info.version');
  if (typeof body.enrollKeyRequired !== 'boolean') fail('info.enrollKeyRequired');
  if (!isEndpoint(body.endpoint)) fail('info.endpoint');
  if (!isKey(body.publicKey)) fail('info.publicKey');
  return {
    name,
    location,
    version: body.version,
    enrollKeyRequired: body.enrollKeyRequired,
    endpoint: body.endpoint,
    publicKey: body.publicKey,
    protocol: isCleanString(body.protocol, 32) ? body.protocol : null,
    awg: Number.isSafeInteger(body.awg) ? body.awg : null,
    servers: advertisedServers(body.servers),
  };
}

module.exports = {
  AWG_GENERATION,
  AWG_PROTOCOL,
  MAX_KNOWN_SERVERS,
  ValidationError,
  isPlainObject,
  isKey,
  isCleanString,
  isEndpoint,
  isCidr,
  normalizeServerUrl,
  normalizeAwg,
  normalizeEnrollment,
  normalizeInfo,
};
