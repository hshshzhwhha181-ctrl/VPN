'use strict';

// Detects network changes by watching the set of local addresses. Electron has
// no main-process event for this, and comparing a short string every few
// seconds costs nothing.

const os = require('node:os');
const { isUsable } = require('../core/network');

/**
 * @param {object} options
 * @param {() => void} options.onChange
 * @param {string} options.ignore            interface to leave out (the tunnel itself)
 * @param {number} [options.intervalMs]
 * @param {() => object} [options.read]      os.networkInterfaces stand-in (tests)
 * @returns {() => void} stop function
 */
function watchNetwork({ onChange, ignore, intervalMs = 5000, read = os.networkInterfaces }) {
  const fingerprint = () => Object.entries(read())
    .filter(([name]) => name !== ignore)
    .flatMap(([name, addresses]) => (addresses ?? [])
      // Link-local addresses come and go with virtual adapters (containers).
      .filter(isUsable)
      .map((entry) => `${name}=${entry.address}`))
    .sort()
    .join(' ');

  let last = fingerprint();
  const timer = setInterval(() => {
    const current = fingerprint();
    if (current === last) return;
    last = current;
    onChange();
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { watchNetwork };
