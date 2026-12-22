'use strict';

// Tunnel driver interface (all methods async):
//
//   isEngineInstalled()                    is the tunnel engine (AmneziaWG) present in the OS
//   needsFirstTimeSetup()                  is the privileged one-time setup still due
//   setup(configText, { autostart })       privileged setup; shows the one OS prompt
//   writeConfig(configText, { interactive }) replace the config without a prompt where possible
//   setAutostart(enabled)                  start the tunnel at boot, where the OS part controls that;
//                                          always a user's request, so it may show an OS prompt
//   up({ interactive }) / down({ interactive })
//   status({ fresh }) -> { running, handshakeKnown, lastHandshake, rx, tx, peerRx, peerTx }
//                                          rx/tx: current byte counters for display. peerRx/peerTx: the
//                                          engine's own count of what it exchanged with the server,
//                                          handshakes and keepalives included; null when it cannot be
//                                          read. They and lastHandshake may be up to 30 s old unless
//                                          `fresh` is asked for, which may cost a process start.
//   remove()                               undo setup
//
// `interactive: false` marks unattended work: a driver must fail with
// DriverError('permission_required') rather than raise an OS prompt.
// Failures are DriverError (errors.js).

const { createMockDriver, tcpPeerCheck } = require('./mock');
const { createLinuxDriver } = require('./linux');
const { createWindowsDriver } = require('./windows');
const path = require('node:path');

/**
 * @param {object} options
 * @param {string} options.platform       process.platform
 * @param {string} options.resourcesDir   directory with the linux/, windows/ and vendor/ driver resources
 * @param {string} [options.override]     'mock' selects the in-memory driver; 'mock-tcp' the same
 *                                        driver with a peer that answers only while the config's
 *                                        endpoint accepts TCP connections (see mock.js)
 */
function createDriver({ platform, resourcesDir, override }) {
  if (override === 'mock') return createMockDriver();
  if (override === 'mock-tcp') return createMockDriver({ peerCheck: tcpPeerCheck });
  if (platform === 'win32') return createWindowsDriver({ resourcesDir });
  if (platform === 'linux') {
    return createLinuxDriver({
      helperSource: path.join(resourcesDir, 'linux', 'strekoza-helper'),
      // Built by scripts/build-awg-linux.sh, one directory per CPU architecture.
      engineSource: path.join(resourcesDir, 'vendor', 'linux', process.arch),
    });
  }
  throw new Error(`unsupported platform: ${platform}`);
}

module.exports = { createDriver };
