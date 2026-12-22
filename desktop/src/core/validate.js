'use strict';

// Validators for everything that crosses a trust boundary: server responses,
// data read back from disk, IPC payloads. Values accepted here end up in a
// WireGuard config owned by root/SYSTEM, so each check is an allow-list.

const net = require('node:net');

const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const HOST_LABEL_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// C0 controls, DEL, C1 controls, and the Unicode line/paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

function fail(message) {
  throw new ValidationError(message);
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
  };
}

/** Validate an untrusted /api/v1/info body. */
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
  };
}

module.exports = {
  ValidationError,
  isPlainObject,
  isKey,
  isCleanString,
  isEndpoint,
  isCidr,
  normalizeServerUrl,
  normalizeEnrollment,
  normalizeInfo,
};
