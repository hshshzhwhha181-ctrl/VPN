// HTTP API and static site. One request handler, explicit routing.

import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { AWG_PROTOCOL } from '../awg.js';
import { isEndpointHost } from '../config.js';
import { isUsablePublicKey } from '../keys.js';
import { PoolExhaustedError } from '../peers.js';
import { RateLimiter, rateLimitKey } from '../ratelimit.js';
import { HttpError, notFound } from './errors.js';
import { listDownloads, serveDownload, serveStatic } from './files.js';

const MAX_BODY_BYTES = 8 * 1024;
const MAX_DEVICE_NAME = 64;
const ADMIN_FAILURES_PER_MIN = 10;
const PLATFORMS = new Set(['android', 'windows', 'linux', 'macos', 'ios', 'other']);
const ADMIN_PEERS = '/api/v1/admin/peers';

const COMMON_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
// The site is self-contained: same-origin resources only. No page carries an
// inline script or an inline event handler, so scripts are limited to files
// of this origin; inline styles stay allowed.
// Its pages may frame each other (the landing page embeds the app demo), but
// no other origin may frame them.
const SITE_HEADERS = {
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'",
};
const API_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export function createHttpServer({ config, store, peers, awg, log, version, now = Date.now }) {
  const enrollLimiter = new RateLimiter({ perMinute: config.rateLimitPerMin, now });
  const adminFailureLimiter = new RateLimiter({ perMinute: ADMIN_FAILURES_PER_MIN, now });

  const server = http.createServer((req, res) => {
    const startedAt = now();
    const rawPath = req.url.split('?')[0];
    // Client addresses are deliberately not logged; health probes would only add noise.
    res.on('finish', () => {
      if (rawPath === '/healthz' && res.statusCode === 200) return;
      log.info('request', { method: req.method, path: rawPath.slice(0, 200), status: res.statusCode, ms: now() - startedAt });
    });
    for (const [name, value] of Object.entries(COMMON_HEADERS)) res.setHeader(name, value);

    route(req, res, rawPath).catch((err) => {
      const failure = toHttpError(err, log);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(req, res, failure.status, { error: { code: failure.code, message: failure.message } }, failure.headers);
    });
  });

  // Slowloris resistance: bounded time for headers, the whole request and idle sockets.
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.timeout = 120000;
  server.maxHeadersCount = 64;

  async function route(req, res, rawPath) {
    if (!rawPath.startsWith('/')) throw new HttpError(400, 'bad_request', 'Некорректный запрос.');
    const { method } = req;
    const isRead = method === 'GET' || method === 'HEAD';

    if (rawPath === '/healthz') {
      requireMethod(isRead);
      return sendJson(req, res, 200, { ok: true });
    }
    if (rawPath === '/api/v1/info') {
      requireMethod(isRead);
      return sendJson(req, res, 200, {
        name: config.serverName,
        location: config.serverLocation,
        version,
        enrollKeyRequired: config.enrollKey !== null,
        endpoint: endpointFor(req),
        publicKey: store.server.publicKey,
        releasesUrl: config.releasesUrl,
        // Lets a client tell before enrolling whether it can speak to this
        // server: the tunnel protocol and the generation of its parameters.
        protocol: AWG_PROTOCOL,
        awg: awg.v,
        // Every server of the fleet, for automatic failover in the clients.
        servers: config.serverList,
      });
    }
    if (rawPath === '/api/v1/enroll') {
      requireMethod(method === 'POST');
      return enroll(req, res);
    }
    if (rawPath === '/api/v1/downloads') {
      requireMethod(isRead);
      return sendJson(req, res, 200, { files: await listDownloads(config.downloadsDir) });
    }
    if (rawPath === ADMIN_PEERS || rawPath.startsWith(`${ADMIN_PEERS}/`)) {
      if (!isPrivateChannel(req)) throw notFound();
      return admin(req, res, rawPath.slice(ADMIN_PEERS.length + 1));
    }
    if (rawPath.startsWith('/api/')) throw notFound();

    requireMethod(isRead);
    if (isAdminPage(rawPath) && !isPrivateChannel(req)) throw notFound();
    if (rawPath.startsWith('/downloads/')) {
      return serveDownload(req, res, config.downloadsDir, rawPath.slice('/downloads/'.length));
    }
    for (const [name, value] of Object.entries(SITE_HEADERS)) res.setHeader(name, value);
    return serveStatic(req, res, config.webDir, rawPath);
  }

  async function enroll(req, res) {
    const retryAfter = enrollLimiter.take(rateLimitKey(clientAddress(req)));
    if (retryAfter > 0) {
      throw new HttpError(429, 'rate_limited', 'Слишком много запросов. Повторите попытку позже.', {
        'Retry-After': retryAfter,
      });
    }
    if (config.enrollKey !== null) {
      const provided = req.headers['x-enroll-key'];
      if (!provided) throw new HttpError(401, 'enroll_key_required', 'Для подключения нужен ключ приглашения.');
      if (!secretsEqual(provided, config.enrollKey)) {
        throw new HttpError(401, 'enroll_key_invalid', 'Ключ приглашения не подходит.');
      }
    }

    const body = await readJsonBody(req);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'bad_request', 'Тело запроса должно быть JSON-объектом.');
    }
    const { publicKey, deviceName = null, platform = 'other' } = body;
    if (typeof publicKey !== 'string') throw new HttpError(400, 'bad_request', 'Не указан публичный ключ.');
    if (!isUsablePublicKey(publicKey) || publicKey === store.server.publicKey) {
      throw new HttpError(400, 'invalid_public_key', 'Некорректный публичный ключ.');
    }
    if ((deviceName !== null && typeof deviceName !== 'string') || typeof platform !== 'string') {
      throw new HttpError(400, 'bad_request', 'Некорректные параметры устройства.');
    }

    const endpoint = endpointFor(req);
    const peer = await peers.enroll({
      publicKey,
      deviceName: deviceName === null ? null : sanitizeDeviceName(deviceName),
      platform: PLATFORMS.has(platform) ? platform : 'other',
    });
    sendJson(req, res, 200, {
      peer: { address: peer.address, address6: peer.address6, dns: config.dns, mtu: config.mtu },
      server: {
        publicKey: store.server.publicKey,
        endpoint,
        allowedIPs: ['0.0.0.0/0', '::/0'],
        persistentKeepalive: 25,
        name: config.serverName,
        location: config.serverLocation,
      },
      presharedKey: peer.presharedKey,
      awg,
    });
  }

  async function admin(req, res, rawKey) {
    // Without a token the admin API does not exist at all.
    if (config.adminToken === null) throw notFound();
    const address = rateLimitKey(clientAddress(req));
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !secretsEqual(token, config.adminToken)) {
      const retryAfter = adminFailureLimiter.take(address);
      if (retryAfter > 0) {
        throw new HttpError(429, 'rate_limited', 'Слишком много попыток. Повторите позже.', { 'Retry-After': retryAfter });
      }
      throw new HttpError(401, 'unauthorized', 'Неверный токен администратора.', { 'WWW-Authenticate': 'Bearer' });
    }

    if (rawKey === '') {
      requireMethod(req.method === 'GET' || req.method === 'HEAD');
      return sendJson(req, res, 200, {
        peers: await peers.list(),
        limits: { maxPeers: config.maxPeers, used: peers.count },
      });
    }

    requireMethod(req.method === 'DELETE');
    let publicKey;
    try {
      publicKey = decodeURIComponent(rawKey);
    } catch {
      throw new HttpError(400, 'invalid_public_key', 'Некорректный публичный ключ.');
    }
    if (!isUsablePublicKey(publicKey)) throw new HttpError(400, 'invalid_public_key', 'Некорректный публичный ключ.');
    if (!(await peers.revoke(publicKey))) throw new HttpError(404, 'not_found', 'Устройство не найдено.');
    log.info('peer_revoked', { by: 'admin' });
    res.writeHead(204);
    res.end();
  }

  // host:port clients should dial. Without PUBLIC_ENDPOINT it is derived from
  // the Host header, which is only good enough for trying things out.
  function endpointFor(req) {
    if (config.publicEndpoint !== null) return config.publicEndpoint;
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (!isEndpointHost(host)) {
      throw new HttpError(400, 'bad_request', 'Не удалось определить адрес сервера. Задайте PUBLIC_ENDPOINT.');
    }
    return `${host}:${config.wgPort}`;
  }

  // Whether the admin token may travel on this connection. Behind the proxy a
  // site without a domain is plain HTTP, readable by anyone on the way: there
  // the admin panel does not exist. It is reached through the tunnel instead
  // (http://10.66.0.1:8080/admin/), or from inside the container (ctl.js).
  function isPrivateChannel(req) {
    if (!config.trustProxy || config.pool.contains(socketAddress(req))) return true;
    // The proxy always adds this header; a request without it was made locally.
    return req.headers['x-forwarded-for'] === undefined || req.headers['x-forwarded-proto'] === 'https';
  }

  function socketAddress(req) {
    return (req.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
  }

  function clientAddress(req) {
    const peer = socketAddress(req);
    // Tunnel clients can reach this port directly, past the reverse proxy,
    // so whatever X-Forwarded-For they send is theirs, not the proxy's.
    if (!config.trustProxy || config.pool.contains(peer)) return peer;
    // The right-most entry is the one appended by our own reverse proxy.
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
    return forwarded.replace(/^::ffff:/i, '') || peer;
  }

  return server;
}

// Every spelling the static file handler would accept: //admin/, /%61dmin/, /x/../admin/.
function isAdminPage(rawPath) {
  try {
    return /^\/+admin(\/|$)/i.test(path.posix.normalize(decodeURIComponent(rawPath)));
  } catch {
    return false; // Not decodable: serveStatic refuses it.
  }
}

function requireMethod(allowed) {
  if (!allowed) throw new HttpError(405, 'method_not_allowed', 'Метод не поддерживается.');
}

// Constant-time comparison: hashing first makes the lengths equal.
function secretsEqual(a, b) {
  const digest = (value) => createHash('sha256').update(String(value)).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function sanitizeDeviceName(name) {
  const cleaned = name
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MAX_DEVICE_NAME).join('').trim() || null;
}

function readJsonBody(req) {
  const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new HttpError(400, 'bad_request', 'Ожидается JSON (Content-Type: application/json).');
  }
  const tooLarge = () =>
    new HttpError(413, 'payload_too_large', 'Слишком большой запрос.', { Connection: 'close' });
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) throw tooLarge();

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.pause();
        reject(tooLarge());
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'bad_request', 'Тело запроса не является корректным JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(req, res, status, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...API_HEADERS,
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : payload);
}

function toHttpError(err, log) {
  if (err instanceof HttpError) return err;
  if (err instanceof PoolExhaustedError) {
    return new HttpError(503, 'pool_exhausted', 'Свободных мест на сервере нет. Попробуйте позже.');
  }
  log.error('request_failed', { error: err.message });
  return new HttpError(500, 'internal', 'Внутренняя ошибка сервера.');
}
