'use strict';

// Tunnel driver interface (all methods async):
//
//   isEngineInstalled()                    is the WireGuard engine present
//   needsFirstTimeSetup()                  is the privileged one-time setup still due
//   setup(configText, { autostart })       privileged setup; shows the one OS prompt
//   writeConfig(configText, { interactive }) replace the config without a prompt where possible
//   setAutostart(enabled)                  start the tunnel at boot, where the OS part controls that;
//                                          always a user's request, so it may show an OS prompt
//   up({ interactive }) / down({ interactive })
//   status({ fresh }) -> { running, handshakeKnown, lastHandshake, rx, tx }
//   remove()                               undo setup
//
// `interactive: false` marks unattended work: a driver must fail with
// DriverError('permission_required') rather than raise an OS prompt.
// Failures are DriverError (errors.js).

const { createMockDriver } = require('./mock');
const { createLinuxDriver } = require('./linux');
const { createWindowsDriver } = require('./windows');
const path = require('node:path');

/**
 * @param {object} options
 * @param {string} options.platform       process.platform
 * @param {string} options.resourcesDir   directory with linux/ and windows/ driver resources
 * @param {string} [options.override]     'mock' selects the in-memory driver
 */
function createDriver({ platform, resourcesDir, override }) {
  if (override === 'mock') return createMockDriver();
  if (platform === 'win32') return createWindowsDriver({ resourcesDir });
  if (platform === 'linux') return createLinuxDriver({ helperSource: path.join(resourcesDir, 'linux', 'strekoza-helper') });
  throw new Error(`unsupported platform: ${platform}`);
}

module.exports = { createDriver };
