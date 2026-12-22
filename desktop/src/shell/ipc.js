'use strict';

// Validation of everything the renderer may ask for. The renderer is treated
// as untrusted: unknown methods and malformed payloads are rejected here,
// before any of it reaches the controller.

const { isPlainObject, isCleanString, normalizeServerUrl } = require('../core/validate');
const { cleanKey } = require('../core/invite');

const MAX_URL_LENGTH = 2048;

class IpcError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IpcError';
  }
}

function externalUrl(value) {
  if (!isCleanString(value, MAX_URL_LENGTH)) throw new IpcError('Некорректная ссылка.');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new IpcError('Некорректная ссылка.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new IpcError('Открыть можно только веб-ссылку.');
  return url.href;
}

/**
 * Check one renderer request and return { method, args } with normalised
 * arguments. Throws IpcError (Russian message) on anything unexpected.
 */
function parseRequest(method, payload) {
  switch (method) {
    case 'getState':
    case 'connect':
    case 'disconnect':
      return { method, args: [] };
    case 'setAutoConnect':
      if (!isPlainObject(payload) || typeof payload.enabled !== 'boolean') throw new IpcError('Некорректный запрос.');
      return { method, args: [payload.enabled] };
    case 'setServer': {
      if (!isPlainObject(payload)) throw new IpcError('Некорректный запрос.');
      try {
        return { method, args: [normalizeServerUrl(payload.url), cleanKey(payload.enrollKey ?? null)] };
      } catch {
        throw new IpcError('Не получилось разобрать адрес сервера.');
      }
    }
    case 'openExternal':
      if (!isPlainObject(payload)) throw new IpcError('Некорректный запрос.');
      return { method, args: [externalUrl(payload.url)] };
    default:
      throw new IpcError('Неизвестная команда.');
  }
}

module.exports = { parseRequest, externalUrl, IpcError };
