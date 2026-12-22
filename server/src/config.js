// Reads and validates configuration from environment variables.
// Error messages are shown to the server owner, hence Russian.

import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAwgSignature, SIGNATURE_KEYS } from './awg.js';
import { AddressPool, parseSubnet4, parseSubnet6 } from './ipam.js';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const MAX_SERVERS = 16;
const MAX_DNS = 4;

export class ConfigError extends Error {}

export function loadConfig(env = process.env) {
  const read = (name) => {
    const value = env[name];
    return value === undefined || value.trim() === '' ? null : value.trim();
  };

  const integer = (name, fallback, min, max) => {
    const raw = read(name);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new ConfigError(`${name}: ожидается целое число от ${min} до ${max}, получено «${raw}».`);
    }
    return value;
  };

  const boolean = (name, fallback) => {
    const raw = read(name);
    if (raw === null) return fallback;
    if (/^(1|true|yes|on)$/i.test(raw)) return true;
    if (/^(0|false|no|off)$/i.test(raw)) return false;
    throw new ConfigError(`${name}: ожидается true или false, получено «${raw}».`);
  };

  const subnet = (name, raw, parse) => {
    try {
      return parse(raw);
    } catch (err) {
      throw new ConfigError(`${name}: некорректная подсеть «${raw}» (${err.message}).`);
    }
  };

  const wgInterface = read('WG_INTERFACE') ?? 'strekoza';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$/.test(wgInterface)) {
    throw new ConfigError('WG_INTERFACE: до 15 символов — латинские буквы, цифры, «_» и «-».');
  }

  const wgBackend = read('WG_BACKEND') ?? 'kernel';
  if (wgBackend !== 'kernel' && wgBackend !== 'mock') {
    throw new ConfigError('WG_BACKEND: допустимые значения — kernel или mock.');
  }

  const wgPort = integer('WG_PORT', 51820, 1, 65535);

  const publicEndpoint = read('PUBLIC_ENDPOINT');
  if (publicEndpoint !== null && !isEndpoint(publicEndpoint)) {
    throw new ConfigError('PUBLIC_ENDPOINT: ожидается адрес вида host:port, например vpn.example.com:51820.');
  }

  const rawSubnet6 = env.WG_SUBNET6 === undefined ? 'fd66:6666:6666::/64' : read('WG_SUBNET6');
  const pool = new AddressPool(
    subnet('WG_SUBNET4', read('WG_SUBNET4') ?? '10.66.0.0/22', parseSubnet4),
    rawSubnet6 === null ? null : subnet('WG_SUBNET6', rawSubnet6, parseSubnet6),
  );

  const dns = (read('DNS') ?? '1.1.1.1,1.0.0.1').split(',').map((entry) => entry.trim()).filter(Boolean);
  // The clients accept at most four resolvers in an enroll response.
  if (dns.length === 0 || dns.length > MAX_DNS || dns.some((entry) => net.isIP(entry) === 0)) {
    throw new ConfigError(`DNS: укажите от одного до ${MAX_DNS} IP-адресов через запятую.`);
  }

  const releasesUrl = read('RELEASES_URL');
  if (releasesUrl !== null && !isHttpUrl(releasesUrl)) {
    throw new ConfigError('RELEASES_URL: ожидается ссылка, начинающаяся с http:// или https://.');
  }

  const rawServerList = read('SERVER_LIST');

  // Optional signature packets for clients; the rest of the AmneziaWG profile
  // is generated once and lives in the state file.
  const awgSignatures = {};
  for (const key of SIGNATURE_KEYS) {
    const name = `AWG_${key.toUpperCase()}`;
    const value = read(name);
    if (value === null) continue;
    if (!isAwgSignature(value)) {
      throw new ConfigError(
        `${name}: ожидается цепочка тегов <b 0x…>, <t>, <r N>, <rc N>, <rd N> без пробелов между ними ` +
          '(шестнадцатеричные цифры строчные, чётное число; N от 1 до 999; пакет не длиннее 1200 байт).',
      );
    }
    awgSignatures[key] = value;
  }

  return Object.freeze({
    port: integer('PORT', 8080, 0, 65535),
    host: read('HOST') ?? '0.0.0.0',
    publicEndpoint,
    wgInterface,
    wgPort,
    wgBackend,
    pool,
    dns: Object.freeze(dns),
    // The upper bound is lowered further by the S4 padding of the profile (see app.js).
    mtu: integer('MTU', 1280, 1280, 1420),
    awgSignatures: Object.freeze(awgSignatures),
    serverName: read('SERVER_NAME') ?? 'Стрекоза',
    serverLocation: read('SERVER_LOCATION') ?? '',
    enrollKey: read('ENROLL_KEY'),
    adminToken: read('ADMIN_TOKEN'),
    maxPeers: integer('MAX_PEERS', pool.capacity, 1, pool.capacity),
    peerTtlDays: integer('PEER_TTL_DAYS', 60, 0, 36500),
    rateLimitPerMin: integer('RATE_LIMIT_PER_MIN', 10, 1, 100000),
    trustProxy: boolean('TRUST_PROXY', false),
    usePsk: boolean('USE_PSK', true),
    dataDir: path.resolve(SERVER_ROOT, read('DATA_DIR') ?? '/data'),
    webDir: path.resolve(SERVER_ROOT, read('WEB_DIR') ?? '../web'),
    downloadsDir: path.resolve(SERVER_ROOT, read('DOWNLOADS_DIR') ?? './downloads'),
    releasesUrl,
    serverList: rawServerList === null ? Object.freeze([]) : parseServerList(rawServerList),
  });
}

// SERVER_LIST: public base URLs of every server of the fleet, as origins.
function parseServerList(raw) {
  const origins = [];
  for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    const origin = serverOrigin(entry);
    if (origin === null) {
      // Shown in the log: a login and password typed into the address stay out of it.
      const shown = entry.replace(/\/\/[^/@]*@/, '//…@').slice(0, 80);
      throw new ConfigError(
        `SERVER_LIST: «${shown}» не подходит. Ожидаются адреса серверов через запятую, например ` +
          'https://vpn1.example.com,https://vpn2.example.com — только http:// или https://, без пути, параметров, логина и пароля.',
      );
    }
    if (!origins.includes(origin)) origins.push(origin);
  }
  if (origins.length > MAX_SERVERS) {
    throw new ConfigError(`SERVER_LIST: не больше ${MAX_SERVERS} серверов, указано ${origins.length}.`);
  }
  return Object.freeze(origins);
}

function serverOrigin(value) {
  if (!/^https?:\/\/[^\s\\/?#@]+\/?$/i.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  return isEndpointHost(url.hostname) ? url.origin : null;
}

// Accepts "host", "1.2.3.4" or "[v6]" as produced by a Host header or config.
export function isEndpointHost(host) {
  if (host.startsWith('[') && host.endsWith(']')) return net.isIPv6(host.slice(1, -1));
  return HOSTNAME_RE.test(host);
}

function isEndpoint(value) {
  const separator = value.lastIndexOf(':');
  if (separator < 1) return false;
  const port = value.slice(separator + 1);
  return isEndpointHost(value.slice(0, separator)) && /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

function isHttpUrl(value) {
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
}
