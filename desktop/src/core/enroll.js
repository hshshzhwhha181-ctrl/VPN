'use strict';

// HTTP(S) client for the Strekoza server API (/api/v1/info, /api/v1/enroll).
// Everything the server sends is untrusted: bodies are size-limited, parsed,
// validated against strict shapes and copied field by field.

const http = require('node:http');
const https = require('node:https');
const {
  normalizeEnrollment, normalizeInfo, normalizeServerUrl, isKey, isPlainObject, ValidationError, AWG_GENERATION, AWG_PROTOCOL,
} = require('./validate');
const { isOneOf } = require('./network');

const MAX_BODY_BYTES = 64 * 1024;
const MAX_RETRY_AFTER_SECONDS = 3600;

// code -> [Russian user message, worth retrying automatically]
const ERRORS = {
  network: ['Нет связи с сервером. Проверьте подключение к интернету.', true],
  timeout: ['Сервер не ответил вовремя.', true],
  tls: ['Не удалось проверить сертификат сервера.', false],
  bad_response: ['Сервер прислал некорректный ответ.', true],
  pin_mismatch: ['Ключ сервера не совпадает с ожидаемым. Подключение отменено.', false],
  update_required: ['Эта версия приложения устарела. Обновите приложение, чтобы подключиться.', false],
  unsupported_server: ['Этот сервер не поддерживает защищённый протокол приложения.', false],
  bad_request: ['Сервер отклонил запрос этого устройства.', false],
  invalid_public_key: ['Сервер отклонил ключ этого устройства.', false],
  enroll_key_required: ['Для этого сервера нужна ссылка-приглашение с ключом.', false],
  enroll_key_invalid: ['Ключ приглашения не подошёл.', false],
  rate_limited: ['Слишком много попыток. Подождите немного.', true],
  pool_exhausted: ['На сервере закончились свободные места.', true],
  internal: ['Сервер временно недоступен.', true],
};

const TLS_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_NOT_YET_VALID',
]);

// Codes that describe this client's own findings; a server cannot claim them.
const LOCAL_CODES = new Set(['network', 'timeout', 'tls', 'bad_response', 'pin_mismatch', 'update_required', 'unsupported_server']);

class EnrollError extends Error {
  /**
   * @param {string} code
   * @param {object} [details]
   * @param {number|null} [details.retryAfterMs]  the server's Retry-After, if any
   * @param {number|null} [details.status]        HTTP status of the refusal, if there was a response
   */
  constructor(code, { retryAfterMs = null, status = null, cause } = {}) {
    const [message, retryable] = ERRORS[code];
    super(message, { cause });
    this.name = 'EnrollError';
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function parseRetryAfter(header) {
  if (typeof header !== 'string' || !/^[0-9]{1,6}$/.test(header.trim())) return null;
  return Math.min(Number(header.trim()), MAX_RETRY_AFTER_SECONDS) * 1000;
}

/** One request with a hard deadline and a bounded body. Resolves { status, headers, body }. */
function requestOnce(url, { method, headers, body, timeoutMs, from }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let deadline = null;
    const failWith = (err) => {
      clearTimeout(deadline);
      if (err instanceof EnrollError) reject(err);
      else if (TLS_ERROR_CODES.has(err.code)) reject(new EnrollError('tls', { cause: err }));
      else reject(new EnrollError('network', { cause: err }));
    };
    const req = transport.request(url, { method, headers, agent: false }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) req.destroy(new EnrollError('bad_response'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        clearTimeout(deadline);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', failWith);
    });
    if (from !== null) {
      req.on('socket', (socket) => socket.once('connect', () => {
        if (!isOneOf(socket.localAddress, from)) req.destroy(new EnrollError('network'));
      }));
    }
    deadline = setTimeout(() => req.destroy(new EnrollError('timeout')), timeoutMs);
    req.on('error', failWith);
    req.end(body);
  });
}

function parseJsonObject(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new EnrollError('bad_response', { cause });
  }
  if (!isPlainObject(value)) throw new EnrollError('bad_response');
  return value;
}

function errorFromResponse(response) {
  let code = null;
  try {
    const parsed = JSON.parse(response.body);
    if (isPlainObject(parsed) && isPlainObject(parsed.error) && typeof parsed.error.code === 'string') {
      code = parsed.error.code;
    }
  } catch {
    // Not JSON: classified by HTTP status below.
  }
  if (response.status === 429) code = 'rate_limited';
  if (!Object.hasOwn(ERRORS, code) || LOCAL_CODES.has(code)) {
    code = response.status >= 500 ? 'internal' : 'bad_response';
  }
  return new EnrollError(code, { retryAfterMs: parseRetryAfter(response.headers['retry-after']), status: response.status });
}

/**
 * @param {object} options
 * @param {string} options.serverUrl        base URL, http(s)
 * @param {string|null} [options.enrollKey] sent as X-Enroll-Key when set
 * @param {string[]} [options.pinnedPublicKeys] accepted server public keys; empty = no pinning
 * @param {number} [options.timeoutMs]      per-attempt deadline
 * @param {number} [options.retries]        extra attempts after the first one
 * @param {number} [options.backoffMs]      first retry delay; doubles each time, plus jitter
 * @param {string[]|null} [options.from]    accept only connections made from one of these addresses
 *                                          of this machine: the tunnel's, to be sure of the way taken
 */
function createEnrollClient({
  serverUrl,
  enrollKey = null,
  pinnedPublicKeys = [],
  timeoutMs = 8000,
  retries = 2,
  backoffMs = 500,
  from = null,
  wait = sleep,
  random = Math.random,
}) {
  const base = normalizeServerUrl(serverUrl);
  if (!Array.isArray(pinnedPublicKeys) || !pinnedPublicKeys.every(isKey)) throw new ValidationError('invalid pinned key');

  async function call(path, options) {
    const url = new URL(path, base);
    for (let attempt = 0; ; attempt += 1) {
      let error;
      try {
        const response = await requestOnce(url, { ...options, timeoutMs, from });
        if (response.status === 200) return parseJsonObject(response.body);
        error = errorFromResponse(response);
      } catch (err) {
        error = err;
      }
      // A long Retry-After is the caller's business (it owns the reconnect schedule).
      const serverDelay = error.retryAfterMs ?? 0;
      if (!error.retryable || attempt >= retries || serverDelay > 5000) throw error;
      const delay = backoffMs * 2 ** attempt;
      await wait(Math.max(serverDelay, delay + random() * delay));
    }
  }

  function checkPin(publicKey) {
    if (pinnedPublicKeys.length > 0 && !pinnedPublicKeys.includes(publicKey)) throw new EnrollError('pin_mismatch');
  }

  function validated(normalize, body) {
    try {
      return normalize(body);
    } catch (cause) {
      throw new EnrollError(cause?.code === 'update_required' ? 'update_required' : 'bad_response', { cause });
    }
  }

  return {
    /**
     * GET /api/v1/info. Resolves only for a server this client can use: one
     * that speaks AmneziaWG with a parameter generation known here.
     */
    async info() {
      const info = validated(normalizeInfo, await call('/api/v1/info', { method: 'GET', headers: { accept: 'application/json' } }));
      if (info.protocol !== AWG_PROTOCOL) throw new EnrollError('unsupported_server');
      if (info.awg !== AWG_GENERATION) throw new EnrollError(info.awg !== null && info.awg > AWG_GENERATION ? 'update_required' : 'unsupported_server');
      checkPin(info.publicKey);
      return info;
    },

    /** POST /api/v1/enroll; resolves a validated enrollment (see normalizeEnrollment). */
    async enroll({ publicKey, deviceName, platform }) {
      const body = JSON.stringify({ publicKey, deviceName, platform });
      const headers = {
        accept: 'application/json',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      };
      if (enrollKey) headers['x-enroll-key'] = enrollKey;
      const enrollment = validated(normalizeEnrollment, await call('/api/v1/enroll', { method: 'POST', headers, body }));
      checkPin(enrollment.server.publicKey);
      return enrollment;
    },
  };
}

module.exports = { createEnrollClient, EnrollError };
