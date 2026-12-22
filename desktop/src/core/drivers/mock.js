'use strict';

// In-memory tunnel driver. Used by the unit tests and, with STREKOZA_DRIVER=mock,
// for running the app shell without touching the system.

const net = require('node:net');
const { DriverError } = require('./errors');

/** "Endpoint = host:port" of a rendered config -> { host, port }, or null. */
function endpointOf(configText) {
  const match = /^Endpoint = (?:\[([0-9a-f:.]+)\]|([^:\s]+)):([0-9]+)$/mi.exec(configText ?? '');
  return match ? { host: match[1] ?? match[2], port: Number(match[3]) } : null;
}

/**
 * A stand-in for "does the peer answer" that follows a real server process: a
 * TCP connection to the endpoint named in the config. With
 * test/helpers/fake-server.js, whose enrollments name the server's own port,
 * stopping a server makes "its tunnel" fall silent, which is what fail-over
 * needs to be tried by hand (STREKOZA_DRIVER=mock-tcp).
 */
function tcpPeerCheck(configText) {
  const endpoint = endpointOf(configText);
  if (endpoint === null) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.connect({ ...endpoint, timeout: 1000 });
    const done = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * @param {object} [options]
 * @param {boolean} [options.installed]        engine + tunnel already set up
 * @param {boolean} [options.handshakeKnown]   whether status() can report handshakes
 * @param {(configText: string) => boolean|Promise<boolean>} [options.peerCheck]
 *        decides per status() call whether the peer of the installed config answers;
 *        without it the `peerResponds` knob does
 * @param {() => number} [options.now]
 */
function createMockDriver({ installed = false, handshakeKnown = true, peerCheck = null, now = () => Date.now() } = {}) {
  const driver = {
    // Knobs for tests.
    calls: [],
    engineInstalled: installed,
    setUp: installed,
    running: false,
    config: null,
    autostart: null,
    handshakeKnown,
    /** When false the tunnel comes up but the peer never answers. */
    peerResponds: true,
    /** 'accept' | 'deny' - outcome of the simulated OS prompt. */
    prompt: 'accept',
    upAt: null,
    /** Can the engine send at all; false = this machine has no way out. */
    canSend: true,
    /** User traffic flows (and is answered while the peer responds); false = an idle tunnel. */
    traffic: true,
    lastHandshake: null,
    /** What status() reports; reset by up(). Tests may add single packets here. */
    counters: { rx: 0, tx: 0, peerRx: 0, peerTx: 0 },
    countedAt: null,

    async isEngineInstalled() {
      return driver.engineInstalled;
    },

    async needsFirstTimeSetup() {
      return !driver.setUp;
    },

    async setup(configText, { autostart }) {
      driver.calls.push('setup');
      if (driver.prompt === 'deny') throw new DriverError('permission_denied');
      driver.engineInstalled = true;
      driver.setUp = true;
      driver.config = configText;
      driver.autostart = autostart;
    },

    async writeConfig(configText) {
      driver.calls.push('writeConfig');
      driver.config = configText;
    },

    async setAutostart(enabled) {
      driver.calls.push(`setAutostart:${enabled}`);
      driver.autostart = enabled;
    },

    async up() {
      driver.calls.push('up');
      if (driver.running) return;
      if (!driver.setUp) throw new DriverError('tunnel_failed');
      driver.running = true;
      driver.upAt = now();
      driver.lastHandshake = null;
      driver.counters = { rx: 0, tx: 1024, peerRx: 0, peerTx: 1024 };
      driver.countedAt = driver.upAt;
    },

    async down() {
      driver.calls.push('down');
      driver.running = false;
      driver.upAt = null;
    },

    async status() {
      const { handshakeKnown: known, counters } = driver;
      if (!driver.running) {
        return { running: false, handshakeKnown: known, lastHandshake: null, rx: 0, tx: 0, peerRx: null, peerTx: null };
      }
      const responds = peerCheck ? await peerCheck(driver.config) : driver.peerResponds;
      const seconds = driver.traffic ? (now() - driver.countedAt) / 1000 : 0;
      driver.countedAt = now();
      const sent = Math.floor(seconds * 9000);
      counters.tx += sent;
      if (driver.canSend) counters.peerTx += sent;
      if (responds) {
        // The first answer after "up", then the answers to the user's traffic.
        const received = (driver.lastHandshake === null ? 2048 : 0) + Math.floor(seconds * 48000);
        counters.rx += received;
        counters.peerRx += received;
        // A live session re-keys roughly every two minutes.
        driver.lastHandshake = now() - ((now() - driver.upAt) % 120000);
      }
      return {
        running: true,
        handshakeKnown: known,
        lastHandshake: known ? driver.lastHandshake : null,
        rx: counters.rx,
        tx: counters.tx,
        peerRx: known ? counters.peerRx : null,
        peerTx: known ? counters.peerTx : null,
      };
    },

    async remove() {
      driver.calls.push('remove');
      driver.running = false;
      driver.setUp = false;
      driver.config = null;
    },
  };
  return driver;
}

module.exports = { createMockDriver, endpointOf, tcpPeerCheck };
