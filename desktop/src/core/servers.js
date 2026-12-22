'use strict';

// The fleet as the client sees it: which servers it knows, and which of them
// recently let it down.
//
//   roots     the servers baked in at build time, or - in a build with nothing
//             baked in - the one server the user entered
//   learned   servers advertised in the "servers" list of /api/v1/info by a
//             known server. Only an answer that arrived over HTTPS is believed,
//             only https:// entries are taken, and roots + learned never exceed
//             16. Learned servers get no special trust: the enroll key and the
//             build-time key pins apply to them exactly as to the roots.

const { MAX_KNOWN_SERVERS } = require('./validate');

const COOLDOWN_BASE_MS = 2 * 60000;
const COOLDOWN_MAX_MS = 30 * 60000;

const isHttps = (url) => typeof url === 'string' && url.startsWith('https://');

/** Roots first, then learned servers; de-duplicated and capped. */
function knownServers(roots, learned) {
  const known = [];
  for (const url of [...roots, ...learned.filter(isHttps)]) {
    if (!known.includes(url) && known.length < MAX_KNOWN_SERVERS) known.push(url);
  }
  return known;
}

/**
 * Work out the learned list after a round of probes.
 *
 * The new list is what the servers that answered over HTTPS advertise between
 * them, plus the learned servers that answered themselves (a server need not
 * name itself). So a server the operator retired disappears once it is silent
 * and nobody names it. With no usable answer at all (offline, or a developer
 * build on plain http) nothing can be concluded and the list stays as it was.
 *
 * @param {object} options
 * @param {string[]} options.roots
 * @param {string[]} options.learned                           the current list
 * @param {Array<{url: string, servers: string[]}>} options.answers  usable info answers of this round
 * @param {string[]} [options.keep]                            learned servers to keep in any case (the one in use)
 * @returns {string[]} previously learned servers first (order kept), then new ones
 */
function learnServers({ roots, learned, answers, keep = [] }) {
  const known = knownServers(roots, learned);
  const trusted = answers.filter((answer) => isHttps(answer.url) && known.includes(answer.url));
  if (trusted.length === 0) return learned.filter(isHttps);
  const advertised = [];
  for (const { servers } of trusted) {
    for (const url of servers) {
      if (isHttps(url) && !roots.includes(url) && !advertised.includes(url)) advertised.push(url);
    }
  }
  const answered = trusted.map((answer) => answer.url);
  const stays = (url) => isHttps(url) && (advertised.includes(url) || answered.includes(url) || keep.includes(url));
  const next = [...learned.filter(stays), ...advertised.filter((url) => !learned.includes(url))];
  return next.slice(0, Math.max(0, MAX_KNOWN_SERVERS - roots.length));
}

/**
 * Per-server cooldowns, kept in memory only: a server that failed is left
 * alone for 2 minutes, twice as long after every further failure in a row, at
 * most 30 minutes. One success clears its record.
 *
 * @param {object} [options]
 * @param {() => number} [options.now]
 */
function createCooldowns({ now = () => Date.now(), baseMs = COOLDOWN_BASE_MS, maxMs = COOLDOWN_MAX_MS } = {}) {
  /** @type {Map<string, {failures: number, at: number, until: number}>} */
  const records = new Map();
  return {
    /**
     * Record a failure. `forMs` replaces the computed pause (a server's Retry-After).
     * @returns {number} the pause in milliseconds
     */
    fail(url, forMs = null) {
      const failures = (records.get(url)?.failures ?? 0) + 1;
      const pause = forMs ?? Math.min(maxMs, baseMs * 2 ** (failures - 1));
      records.set(url, { failures, at: now(), until: now() + pause });
      return pause;
    },
    succeed(url) {
      records.delete(url);
    },
    /** Is the server being left alone right now? */
    active(url) {
      return (records.get(url)?.until ?? 0) > now();
    },
    /** Milliseconds until the server may be tried again (0 when it may). */
    remaining(url) {
      return Math.max(0, (records.get(url)?.until ?? 0) - now());
    },
    failures(url) {
      return records.get(url)?.failures ?? 0;
    },
    /** When the server last failed, or null. */
    failedAt(url) {
      return records.get(url)?.at ?? null;
    },
    /** Drop the records of servers that are no longer known. */
    retain(urls) {
      for (const url of records.keys()) {
        if (!urls.includes(url)) records.delete(url);
      }
    },
    clear() {
      records.clear();
    },
  };
}

module.exports = { knownServers, learnServers, createCooldowns, COOLDOWN_BASE_MS, COOLDOWN_MAX_MS };
