'use strict';

// Persistent client state (one JSON file in the app's userData directory).
//
// Secrets (device private key, enroll key, preshared keys) are kept together in
// one blob. When the host provides OS-backed encryption (Electron safeStorage)
// the blob is encrypted with it; otherwise it is stored as is and protected
// only by the 0600 file mode.
//
// Format history:
//   1  one server: { server, enrollment, secrets: { presharedKey } }
//   2  several servers: one enrollment (and preshared key) per server URL, the
//      servers learned from the fleet, and the user's server choice.
// A version 1 file is migrated on load. Cooldowns and probe results are not
// stored at all: they describe the network of the moment.

const fs = require('node:fs');
const path = require('node:path');
const { isPlainObject, MAX_KNOWN_SERVERS } = require('./validate');

const FILE_NAME = 'state.json';
const SCHEMA_VERSION = 2;

function defaults() {
  return {
    autoConnect: true,
    adblock: false, // resolve names through a filter that leaves out advertising hosts
    server: null, // { url }: the server the user entered; null = the list baked in at build time
    serverMode: 'auto', // 'auto' | 'manual'
    selectedServer: null, // manual mode: the URL the user pinned
    learnedServers: [], // URLs advertised by known servers (see servers.js)
    activeServer: null, // URL of the server whose config the OS currently holds
    enrollments: {}, // server URL -> validated enrollment without the preshared key
    installedConfig: null, // fingerprint of the config currently installed in the OS
    secrets: { privateKey: null, enrollKey: null, presharedKeys: {} },
  };
}

const stringOrNull = (value) => (typeof value === 'string' ? value : null);

/**
 * Turn a version 1 state into the version 2 shape. The old format did not say
 * which server its enrollment came from when that server was the baked-in one,
 * hence `legacyServerUrl`; without any URL the enrollment is dropped and the
 * client simply enrolls again.
 *
 * @returns {{ state: object, secrets: object }} plain (unencoded) secrets
 */
function migrateV1(old, secrets, legacyServerUrl) {
  const url = (isPlainObject(old.server) && stringOrNull(old.server.url)) || legacyServerUrl || null;
  const hasEnrollment = url !== null && isPlainObject(old.enrollment);
  const { presharedKey = null, ...identity } = secrets ?? {};
  return {
    state: {
      autoConnect: old.autoConnect,
      server: old.server,
      enrollments: hasEnrollment ? { [url]: old.enrollment } : {},
      activeServer: hasEnrollment ? url : null,
      installedConfig: hasEnrollment ? old.installedConfig : null,
    },
    secrets: secrets === null ? null : {
      ...identity,
      presharedKeys: hasEnrollment && typeof presharedKey === 'string' ? { [url]: presharedKey } : {},
    },
  };
}

/**
 * @param {object} options
 * @param {string} options.dir                       directory for the state file
 * @param {(plain: string) => Buffer} [options.encrypt]  OS-backed encryption, if available
 * @param {(data: Buffer) => string} [options.decrypt]
 * @param {string|null} [options.legacyServerUrl]    the first baked-in server, for migrating version 1 files
 */
function createStore({ dir, encrypt = null, decrypt = null, legacyServerUrl = null }) {
  const file = path.join(dir, FILE_NAME);
  let state = defaults();

  function decodeSecrets(blob) {
    if (!isPlainObject(blob) || typeof blob.data !== 'string') return null;
    let json;
    if (blob.scheme === 'os') {
      if (!decrypt) return null;
      json = decrypt(Buffer.from(blob.data, 'base64'));
    } else if (blob.scheme === 'plain') {
      json = blob.data;
    } else {
      return null;
    }
    const secrets = JSON.parse(json);
    return isPlainObject(secrets) ? secrets : null;
  }

  function encodeSecrets(secrets) {
    const json = JSON.stringify(secrets);
    return encrypt
      ? { scheme: 'os', data: encrypt(json).toString('base64') }
      : { scheme: 'plain', data: json };
  }

  function persist() {
    const { secrets, ...rest } = state;
    const text = JSON.stringify({ version: SCHEMA_VERSION, ...rest, secrets: encodeSecrets(secrets) }, null, 2);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Write-then-rename, so a crash never leaves a half-written state file.
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  /** Wrong types (a hand-edited or damaged file) fall back to the defaults. */
  function sanitize() {
    if (typeof state.autoConnect !== 'boolean') state.autoConnect = true;
    if (typeof state.adblock !== 'boolean') state.adblock = false;
    if (!isPlainObject(state.server) || typeof state.server.url !== 'string') state.server = null;
    if (state.serverMode !== 'manual') state.serverMode = 'auto';
    state.selectedServer = stringOrNull(state.selectedServer);
    state.learnedServers = Array.isArray(state.learnedServers)
      ? state.learnedServers.filter((url) => typeof url === 'string').slice(0, MAX_KNOWN_SERVERS)
      : [];
    state.activeServer = stringOrNull(state.activeServer);
    state.enrollments = isPlainObject(state.enrollments)
      ? Object.fromEntries(Object.entries(state.enrollments).filter(([, value]) => isPlainObject(value)).slice(0, MAX_KNOWN_SERVERS))
      : {};
    if (typeof state.installedConfig !== 'string') state.installedConfig = null;
  }

  return {
    /** Read the state file. Unreadable or foreign content is set aside and replaced by defaults. */
    load() {
      state = defaults();
      let text;
      let migrated = false;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return this.get();
        throw err;
      }
      try {
        const parsed = JSON.parse(text);
        if (!isPlainObject(parsed) || (parsed.version !== SCHEMA_VERSION && parsed.version !== 1)) throw new Error('unknown state format');
        const { version, secrets, ...stored } = parsed;
        let decoded = null;
        try {
          decoded = decodeSecrets(secrets);
        } catch {
          // The OS key changed or the blob is damaged.
        }
        let rest = stored;
        if (version === 1) ({ state: rest, secrets: decoded } = migrateV1(stored, decoded, legacyServerUrl));

        const known = Object.fromEntries(Object.entries(rest).filter(([key]) => Object.hasOwn(state, key)));
        state = { ...state, ...known };
        sanitize();
        if (decoded) {
          state.secrets = { ...state.secrets, ...decoded };
          if (!isPlainObject(state.secrets.presharedKeys)) state.secrets.presharedKeys = {};
        } else {
          // Without the private key the old identity and its enrollments are useless.
          state.enrollments = {};
          state.activeServer = null;
          state.installedConfig = null;
        }
        migrated = version === 1;
      } catch {
        fs.renameSync(file, `${file}.corrupt`);
        state = defaults();
      }
      if (migrated) {
        try {
          // Best effort: the next update() writes the new format anyway.
          persist();
        } catch {
          // An unwritable directory is reported by the first real update().
        }
      }
      return this.get();
    },

    get() {
      return structuredClone(state);
    },

    /** Merge a shallow patch (secrets are merged one level deeper) and write it to disk. */
    update(patch) {
      const { secrets, ...rest } = patch;
      state = { ...state, ...structuredClone(rest) };
      if (secrets) state.secrets = { ...state.secrets, ...structuredClone(secrets) };
      persist();
      return this.get();
    },
  };
}

module.exports = { createStore };
