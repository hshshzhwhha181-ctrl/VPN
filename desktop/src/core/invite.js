'use strict';

// Invite forms accepted by the product:
//   https://host[:port]/#k=KEY      https://host[:port]      host[:port]
//   strekoza://connect?server=<urlencoded url>&key=KEY

const { normalizeServerUrl, isCleanString, ValidationError } = require('./validate');

const MAX_ENROLL_KEY_LENGTH = 256;

function cleanKey(value) {
  if (value == null || value === '') return null;
  // The key travels in an HTTP header, so keep it to visible ASCII.
  if (!isCleanString(value, MAX_ENROLL_KEY_LENGTH) || !/^[\x21-\x7e]+$/.test(value)) {
    throw new ValidationError('invalid enroll key');
  }
  return value;
}

/** Turn any accepted invite form into { url, enrollKey }. Throws ValidationError. */
function parseInvite(input) {
  if (!isCleanString(input, 4096)) throw new ValidationError('invalid invite');
  const text = input.trim();

  if (/^strekoza:/i.test(text)) {
    let link;
    try {
      link = new URL(text);
    } catch {
      throw new ValidationError('malformed invite link');
    }
    // "strekoza://connect?..." parses with host "connect"; "strekoza:connect?..." with that as the path.
    const action = link.hostname || link.pathname.replace(/^\/+/, '');
    if (action !== 'connect') throw new ValidationError('unknown invite action');
    return {
      url: normalizeServerUrl(link.searchParams.get('server') ?? ''),
      enrollKey: cleanKey(link.searchParams.get('key')),
    };
  }

  const hashAt = text.indexOf('#');
  const fragment = hashAt === -1 ? '' : text.slice(hashAt + 1);
  const base = hashAt === -1 ? text : text.slice(0, hashAt);
  return {
    url: normalizeServerUrl(base),
    enrollKey: cleanKey(new URLSearchParams(fragment).get('k')),
  };
}

module.exports = { parseInvite, cleanKey };
