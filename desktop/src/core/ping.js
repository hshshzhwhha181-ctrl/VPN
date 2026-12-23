'use strict';

// Round trips, measured as the time a TCP connection takes to open: one packet
// there, one back. No privileges are needed for that (an ICMP echo needs them),
// and nothing is sent over the connection.
//
// A sample counts only when it went the way it is meant to describe. The local
// address of a connection shows which way the system chose for it: one of the
// tunnel's own addresses means "through the tunnel".

const dns = require('node:dns/promises');
const net = require('node:net');
const { DNS_PORT, isOneOf } = require('./network');

/** The best of so many connections is the round trip: whatever disturbs one only ever makes it longer. */
const SAMPLES = 3;
const SERVER_TIMEOUT_MS = 4000;
const TUNNEL_TIMEOUT_MS = 3000;

/** Whole milliseconds for display; nothing is 0 ms away. */
const whole = (ms) => Math.max(1, Math.round(ms));

/** Open one TCP connection and close it again. Resolves { ms, from, to }, or null when it did not open in time. */
function connectOnce({ timeoutMs, ...target }) {
  return new Promise((resolve) => {
    let socket = null;
    const finish = (sample) => {
      clearTimeout(deadline);
      socket?.destroy();
      resolve(sample);
    };
    const deadline = setTimeout(() => finish(null), timeoutMs);
    const startedAt = performance.now();
    try {
      socket = net.connect(target);
    } catch {
      finish(null);
      return;
    }
    socket.on('error', () => finish(null));
    socket.once('connect', () => finish({ ms: performance.now() - startedAt, from: socket.localAddress, to: socket.remoteAddress }));
  });
}

/**
 * The round trip to a server, outside the tunnel. Never rejects.
 *
 * Neither Windows nor Linux lets an ordinary program connect past a tunnel that
 * takes everything: on Linux that takes a socket mark or a device binding, on
 * Windows the engine's own firewall rules are in the way. So with such a tunnel
 * up there is nothing to measure, and the result is null rather than the length
 * of a detour.
 *
 * @param {object} options
 * @param {string} options.url                 the server's base URL; its host and port are what is connected to
 * @param {string[]} [options.avoid]           this device's addresses inside tunnels
 * @param {(bestMs: number) => void} [options.onSample]  the best round trip so far, after each sample
 * @param {number} [options.timeoutMs]         for all samples together
 * @param {Function} [options.lookup]          dns.lookup stand-in (tests)
 * @returns {Promise<number|null>} milliseconds, or null when nothing was measured
 */
async function pingServer({ url, avoid = [], onSample = () => {}, timeoutMs = SERVER_TIMEOUT_MS, lookup = dns.lookup }) {
  const { protocol, hostname, port } = new URL(url);
  const host = hostname.replace(/^\[(.*)\]$/, '$1');
  const target = { port: Number(port) || (protocol === 'https:' ? 443 : 80) };
  const deadline = performance.now() + timeoutMs;
  let addresses;
  try {
    // Beforehand, so that the resolver's time is not taken for the server's.
    addresses = await lookup(host, { all: true });
  } catch {
    return null;
  }
  // The first connection finds out which of the addresses works from here.
  let to = { host, autoSelectFamily: true, lookup: (_host, _options, callback) => callback(null, addresses) };
  let best = null;
  for (let i = 0; i < SAMPLES; i += 1) {
    const sample = await connectOnce({ ...target, ...to, timeoutMs: Math.max(0, deadline - performance.now()) });
    if (sample === null) break;
    if (isOneOf(sample.from, avoid)) return null;
    best = Math.min(best ?? Infinity, whole(sample.ms));
    onSample(best);
    to = { host: sample.to };
  }
  return best;
}

/**
 * The round trip through the running tunnel, to a host behind it. Never rejects.
 *
 * @param {object} options
 * @param {string} options.target             address of the DNS server the tunnel's config names
 * @param {string[]} options.tunnelAddresses  this device's addresses inside the tunnel
 * @param {number} [options.port]             (tests)
 * @returns {Promise<number|null>} milliseconds, or null: no answer in time, or it did not go through the tunnel
 */
async function pingTunnel({ target, tunnelAddresses, timeoutMs = TUNNEL_TIMEOUT_MS, port = DNS_PORT }) {
  const sample = await connectOnce({ host: target, port, timeoutMs });
  return sample !== null && isOneOf(sample.from, tunnelAddresses) ? whole(sample.ms) : null;
}

module.exports = { pingServer, pingTunnel, SAMPLES };
