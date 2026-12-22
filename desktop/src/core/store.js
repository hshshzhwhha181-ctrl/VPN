'use strict';

// Persistent client state (one JSON file in the app's userData directory).
//
// Secrets (device private key, enroll key, preshared key) are kept together in
// one blob. When the host provides OS-backed encryption (Electron safeStorage)
// the blob is encrypted with it; otherwise it is stored as is and protected
// only by the 0600 file mode.

const fs = require('node:fs');
const path = require('node:path');
const { isPlainObject } = require('./validate');

const FILE_NAME = 'state.json';
const SCHEMA_VERSION = 1;

function defaults() {
  return {
    autoConnect: true,
    server: null, // { url }
    enrollment: null, // validated enrollment without the preshared key
    installedConfig: null, // fingerprint of the config currently installed in the OS
    secrets: { privateKey: null, enrollKey: null, presharedKey: null },
  };
}

/**
 * @param {object} options
 * @param {string} options.dir                       directory for the state file
 * @param {(plain: string) => Buffer} [options.encrypt]  OS-backed encryption, if available
 * @param {(data: Buffer) => string} [options.decrypt]
 */
function createStore({ dir, encrypt = null, decrypt = null }) {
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

  return {
    /** Read the state file. Unreadable or foreign content is set aside and replaced by defaults. */
    load() {
      state = defaults();
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return this.get();
        throw err;
      }
      try {
        const parsed = JSON.parse(text);
        if (!isPlainObject(parsed) || parsed.version !== SCHEMA_VERSION) throw new Error('unknown state format');
        const { version: _version, secrets, ...rest } = parsed;
        const known = Object.fromEntries(Object.entries(rest).filter(([key]) => Object.hasOwn(state, key)));
        state = { ...state, ...known };
        // Wrong types (a hand-edited or damaged file) fall back to the defaults.
        if (typeof state.autoConnect !== 'boolean') state.autoConnect = true;
        if (!isPlainObject(state.server) || typeof state.server.url !== 'string') state.server = null;
        if (!isPlainObject(state.enrollment)) state.enrollment = null;
        if (typeof state.installedConfig !== 'string') state.installedConfig = null;
        let decoded = null;
        try {
          decoded = decodeSecrets(secrets);
        } catch {
          // The OS key changed or the blob is damaged.
        }
        if (decoded) {
          state.secrets = { ...state.secrets, ...decoded };
        } else {
          // Without the private key the old identity and its enrollment are useless.
          state.enrollment = null;
          state.installedConfig = null;
        }
      } catch {
        fs.renameSync(file, `${file}.corrupt`);
        state = defaults();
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
      if (secrets) state.secrets = { ...state.secrets, ...secrets };
      persist();
      return this.get();
    },
  };
}

module.exports = { createStore };
