'use strict';

// Measures the known servers: one GET /api/v1/info each, all at once. The
// latency of a server is the time until its valid answer arrived; a server
// that answers with something this client cannot use counts as unreachable.
//
// Nothing here touches the network or the clock directly: the request and the
// time source are passed in, so tests run it with fake timers.

const { EnrollError } = require('./enroll');

const PROBE_TIMEOUT_MS = 4000;

/**
 * @typedef {object} ProbeResult
 * @property {string} url
 * @property {boolean} ok
 * @property {number|null} latencyMs   set when ok
 * @property {object|null} info        the validated info body, when ok
 * @property {Error|null} error        why the server is unusable, when not ok
 */

/**
 * @param {object} options
 * @param {string[]} options.urls
 * @param {(url: string) => Promise<object>} options.fetchInfo  resolves a validated info body
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]  hard deadline per server, whatever fetchInfo does
 * @returns {Promise<ProbeResult[]>} one result per URL, in the order given
 */
function probeServers({ urls, fetchInfo, now = () => Date.now(), timeoutMs = PROBE_TIMEOUT_MS }) {
  return Promise.all(urls.map((url) => new Promise((resolve) => {
    const startedAt = now();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve({ url, ok: false, latencyMs: null, info: null, error: null, ...result });
    };
    const deadline = setTimeout(() => finish({ error: new EnrollError('timeout') }), timeoutMs);
    // A synchronous throw from fetchInfo is a failed probe like any other.
    Promise.resolve().then(() => fetchInfo(url)).then(
      (info) => finish({ ok: true, latencyMs: Math.max(0, now() - startedAt), info }),
      (error) => finish({ error }),
    );
  })));
}

/** The reachable servers, fastest first. Equal latencies keep the order they were given in. */
function rankByLatency(results) {
  return results
    .filter((result) => result.ok)
    .map((result, index) => ({ result, index }))
    .sort((a, b) => a.result.latencyMs - b.result.latencyMs || a.index - b.index)
    .map(({ result }) => result);
}

module.exports = { probeServers, rankByLatency, PROBE_TIMEOUT_MS };
