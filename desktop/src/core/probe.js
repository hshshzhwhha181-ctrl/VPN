'use strict';

// Measures the known servers, all at once. Each gets one GET /api/v1/info, whose
// valid answer proves that this client can use it, and at the same time a ping
// (ping.js), which is its latency: a request also takes the time of a TLS
// handshake and of the server's own work, so it says little about the distance.
//
// Nothing here touches the network directly: the request and the ping are passed
// in, so tests run it with fake timers.

const { EnrollError } = require('./enroll');

const PROBE_TIMEOUT_MS = 4000;
// The valid answer is in and the ping still runs: it gets this long to end.
const PING_GRACE_MS = 300;

/**
 * @typedef {object} ProbeResult
 * @property {string} url
 * @property {boolean} ok
 * @property {number|null} latencyMs   round trip, when ok and it could be measured
 * @property {object|null} info        the validated info body, when ok
 * @property {Error|null} error        why the server is unusable, when not ok
 */

/**
 * @param {object} options
 * @param {string[]} options.urls
 * @param {(url: string) => Promise<object>} options.fetchInfo  resolves a validated info body
 * @param {(url: string, onSample: (bestMs: number) => void) => Promise<*>} options.ping
 *                                      settles when the measurement is over; its result is what onSample was told last
 * @param {(result: ProbeResult) => void} [options.onResult]  called for each server as soon as its result is there
 * @param {number} [options.timeoutMs]  hard deadline per server, whatever fetchInfo and ping do
 * @returns {Promise<ProbeResult[]>} one result per URL, in the order given
 */
function probeServers({ urls, fetchInfo, ping, onResult = () => {}, timeoutMs = PROBE_TIMEOUT_MS }) {
  return Promise.all(urls.map((url) => new Promise((resolve) => {
    let settled = false;
    let grace = null;
    let latencyMs = null;
    let info = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      const result = info === null
        ? { url, ok: false, latencyMs: null, info: null, error }
        : { url, ok: true, latencyMs, info, error: null };
      onResult(result);
      resolve(result);
    };
    const deadline = setTimeout(() => finish(new EnrollError('timeout')), timeoutMs);
    // A synchronous throw from ping or fetchInfo is a failure like any other.
    const measured = Promise.resolve().then(() => ping(url, (bestMs) => { latencyMs = bestMs; })).catch(() => {});
    Promise.resolve().then(() => fetchInfo(url)).then((answer) => {
      info = answer;
      grace = setTimeout(finish, PING_GRACE_MS);
      void measured.then(() => finish());
    }, finish);
  })));
}

/** The reachable servers, nearest first, those without a measurement last. Equal latencies keep the order they were given in. */
function rankByLatency(results) {
  return results
    .filter((result) => result.ok)
    .map((result, index) => ({ result, index, latencyMs: result.latencyMs ?? Number.MAX_VALUE }))
    .sort((a, b) => a.latencyMs - b.latencyMs || a.index - b.index)
    .map(({ result }) => result);
}

module.exports = { probeServers, rankByLatency, PROBE_TIMEOUT_MS };
