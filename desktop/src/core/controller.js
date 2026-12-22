'use strict';

// The connection state machine. It owns the user's intent ("the tunnel should be
// up"), drives enrollment and the tunnel driver, watches the link and produces
// the State objects described by the UI <-> native bridge contract.
//
// It imports nothing from Electron and reads the clock only through Date.now /
// setTimeout, so tests run it with the mock driver and fake timers.

const { generateKeyPair, publicKeyFromPrivate } = require('./keys');
const { renderConfig, configFingerprint } = require('./config');
const { cleanKey } = require('./invite');
const { normalizeServerUrl, normalizeEnrollment, isKey } = require('./validate');
const { DriverError } = require('./drivers/errors');

const POLL_MS = 2000;
// How long a freshly started tunnel gets to prove that the peer answers.
const CONFIRM_TIMEOUT_MS = 15000;
const CONFIRM_STEP_MS = 1000;
// A healthy session re-keys about every 120 s; silence beyond this means the link is dead.
const STALE_MS = 180000;
// Grace given to WireGuard to recover by itself after a network change or wake-up.
const KICK_GRACE_MS = 20000;
// When handshakes cannot be observed, liveness is inferred from received bytes;
// an idle link is poked so that silence is not mistaken for death.
const PROBE_AFTER_MS = 60000;
const PROBE_EVERY_MS = 30000;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60000;
const RETRY_AFTER_MAX_MS = 10 * 60000;

const CANCELLED = Symbol('cancelled');

/** The tunnel came up but the peer never answered. */
class LinkError extends Error {
  code = 'no_handshake';
  retryable = true;

  constructor() {
    super('Не удалось установить защищённое соединение с сервером.');
    this.name = 'LinkError';
  }
}

const UNKNOWN = { code: 'internal', message: 'Что-то пошло не так. Попробуйте ещё раз.', retryable: true };
const DISCONNECT_FAILED = { code: 'disconnect_failed', message: 'Не удалось отключить туннель.' };

class Controller {
  #store;
  #driver;
  #createEnrollClient;
  #build;
  #platform;
  #appVersion;
  #deviceName;
  #promptOnLaunch;
  #random;
  #log;

  #listeners = new Set();
  #data = null;
  #status = 'disconnected';
  #error = null;
  #connectedSince = null;
  #rx = 0;
  #tx = 0;
  #lastHandshake = null;

  /** The user's (or auto-connect's) intent: keep the tunnel up. */
  #wantUp = false;
  /** Bumped by every action that supersedes the running flow. */
  #epoch = 0;
  #attempt = 0;
  #retryTimer = null;
  #pollTimer = null;
  /** Serialises driver calls so that flows never overlap inside the OS. */
  #queue = Promise.resolve();
  #liveAt = 0;
  #lastRx = 0;
  #lastProbeAt = 0;

  /**
   * @param {object} deps
   * @param {object} deps.store               see store.js
   * @param {object} deps.driver              tunnel driver (drivers/)
   * @param {Function} deps.createEnrollClient factory from enroll.js
   * @param {{serverUrl?: string, enrollKey?: string, serverPublicKey?: string}} [deps.buildConfig]
   * @param {'windows'|'linux'} deps.platform
   * @param {string} deps.appVersion
   * @param {string} [deps.deviceName]
   * @param {boolean} [deps.promptOnLaunch]   may auto-connect at launch show the one-time OS prompt
   */
  constructor({
    store, driver, createEnrollClient, buildConfig = {}, platform, appVersion,
    deviceName = '', promptOnLaunch = true, random = Math.random, log = () => {},
  }) {
    this.#store = store;
    this.#driver = driver;
    this.#createEnrollClient = createEnrollClient;
    this.#build = buildConfig;
    this.#platform = platform;
    this.#appVersion = appVersion;
    this.#deviceName = deviceName;
    this.#promptOnLaunch = promptOnLaunch;
    this.#random = random;
    this.#log = log;
    this.#data = store.get();
  }

  // ---- public API -------------------------------------------------------

  /** Load persisted state and, when configured to, start connecting. */
  async start() {
    this.#data = this.#store.load();
    this.#discardDamagedState();
    if (!this.#server()) {
      this.#set({ status: 'setup' });
      return;
    }
    if (this.#data.autoConnect) this.#set({ status: 'connecting' });

    let running = false;
    try {
      running = (await this.#exclusive(() => this.#driver.status({ fresh: true }))).running;
    } catch (err) {
      this.#log('status check failed', err);
    }
    // A tunnel that is already up (started at boot, or left up by a previous
    // run) is adopted without any prompt, whatever the auto-connect setting.
    const adopt = running && this.#data.enrollment !== null;
    if (!adopt && !this.#data.autoConnect) {
      this.#set({ status: 'disconnected' });
      return;
    }
    this.#wantUp = true;
    this.#epoch += 1;
    await this.#establish({ allowPrompt: !adopt && this.#promptOnLaunch, restart: false });
  }

  /** Cancel timers and in-flight flows. The tunnel itself is left as it is. */
  stop() {
    this.#epoch += 1;
    this.#clearTimers();
  }

  getState() {
    const server = this.#server();
    const enrolled = this.#data.enrollment?.server;
    return {
      status: this.#status,
      error: this.#error,
      autoConnect: this.#data.autoConnect,
      connectedSince: this.#connectedSince,
      rxBytes: this.#rx,
      txBytes: this.#tx,
      lastHandshake: this.#lastHandshake,
      server: {
        url: server?.url ?? null,
        name: enrolled?.name ?? null,
        location: enrolled?.location ?? null,
        endpoint: enrolled?.endpoint ?? null,
      },
      assignedIp: this.#status === 'connected' ? this.#data.enrollment.peer.address.split('/')[0] : null,
      appVersion: this.#appVersion,
      platform: this.#platform,
    };
  }

  /** Subscribe to state changes; returns the unsubscribe function. */
  onState(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** User asked to connect. This is the only path allowed to show an OS prompt later on. */
  async connect() {
    if (!this.#server()) return;
    if (this.#wantUp && (this.#status === 'connecting' || this.#status === 'connected')) return;
    this.#wantUp = true;
    this.#attempt = 0;
    this.#epoch += 1;
    await this.#establish({ allowPrompt: true, restart: false });
  }

  /** User asked to disconnect: nothing reconnects until they connect again (or the app restarts). */
  async disconnect() {
    if (!this.#server()) return;
    this.#wantUp = false;
    this.#attempt = 0;
    this.#epoch += 1;
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#set({ status: 'disconnecting', error: null });
    try {
      await this.#drive(epoch, () => this.#driver.down({ interactive: true }));
    } catch (err) {
      if (err === CANCELLED) return;
      this.#log('disconnect failed', err);
      this.#set({ status: 'error', error: DISCONNECT_FAILED });
      return;
    }
    this.#resetSession();
    this.#set({ status: 'disconnected' });
  }

  async setAutoConnect(enabled) {
    const previous = this.#data.autoConnect;
    this.#save({ autoConnect: enabled });
    this.#emit();
    try {
      await this.#exclusive(() => this.#driver.setAutostart(enabled));
    } catch (err) {
      // The OS still starts (or does not start) the tunnel at boot as before;
      // the switch goes back rather than claim otherwise.
      this.#log('autostart change failed', err);
      this.#save({ autoConnect: previous });
      this.#emit();
    }
  }

  /** Switch to another server (already split into url + enroll key) and connect to it. */
  async setServer(url, enrollKey) {
    const server = { url: normalizeServerUrl(url) };
    const key = cleanKey(enrollKey);
    this.#wantUp = true;
    this.#attempt = 0;
    this.#epoch += 1;
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#resetSession();
    this.#save({ server, enrollment: null, secrets: { enrollKey: key, presharedKey: null } });
    this.#set({ status: 'connecting', error: null });
    try {
      await this.#drive(epoch, () => this.#driver.down({ interactive: true }));
    } catch (err) {
      if (err === CANCELLED) return;
      this.#log('stopping the previous tunnel failed', err);
    }
    await this.#establish({ allowPrompt: true, restart: false });
  }

  /** The network changed or the machine woke up: re-check now instead of waiting. */
  kick() {
    if (!this.#wantUp) return;
    if (this.#status === 'error' && this.#retryTimer !== null) {
      this.#clearTimers();
      this.#attempt = 0;
      void this.#establish({ allowPrompt: false, restart: false });
    } else if (this.#status === 'connected') {
      this.#liveAt = Math.max(this.#liveAt, Date.now() - STALE_MS + KICK_GRACE_MS);
      this.#probe(true);
    }
  }

  // ---- flows ------------------------------------------------------------

  async #establish({ allowPrompt, restart }) {
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#set({ status: 'connecting', error: null });
    try {
      await this.#bringUp(epoch, { allowPrompt, restart });
    } catch (err) {
      if (err !== CANCELLED) await this.#fail(epoch, err);
      return;
    }
    this.#attempt = 0;
    this.#connectedSince = Date.now();
    this.#liveAt = Date.now();
    this.#lastRx = this.#rx;
    this.#set({ status: 'connected', error: null });
    this.#schedulePoll(epoch);
  }

  async #bringUp(epoch, { allowPrompt, restart }) {
    const privateKey = this.#identity();
    const fresh = this.#data.enrollment === null;
    if (fresh) await this.#enroll(epoch, privateKey);
    await this.#install(epoch, privateKey, allowPrompt);
    const options = { interactive: allowPrompt };
    if (restart) await this.#drive(epoch, () => this.#driver.down(options));
    await this.#drive(epoch, () => this.#driver.up(options));
    if (await this.#confirm(epoch)) return;
    if (fresh) throw new LinkError();

    // The server may have forgotten this peer: enroll again and rebuild the
    // config. The tunnel goes down first so that the request is not routed
    // into a dead tunnel.
    await this.#drive(epoch, () => this.#driver.down(options));
    await this.#enroll(epoch, privateKey);
    await this.#install(epoch, privateKey, allowPrompt);
    await this.#drive(epoch, () => this.#driver.up(options));
    if (!(await this.#confirm(epoch))) throw new LinkError();
  }

  /**
   * What was read from disk is checked like any other input: a server address
   * or an enrollment that no longer validates is dropped (and obtained again)
   * instead of failing every connection attempt.
   */
  #discardDamagedState() {
    const { server, enrollment, secrets } = this.#data;
    if (server !== null) {
      try {
        normalizeServerUrl(server.url);
      } catch {
        this.#save({ server: null, enrollment: null, secrets: { enrollKey: null } });
      }
    }
    if (enrollment !== null) {
      try {
        normalizeEnrollment({ ...enrollment, presharedKey: secrets.presharedKey });
      } catch {
        this.#save({ enrollment: null, installedConfig: null, secrets: { presharedKey: null } });
      }
    }
  }

  /** Return the device private key, creating the identity on first use. */
  #identity() {
    const stored = this.#data.secrets.privateKey;
    if (isKey(stored)) return stored;
    const { privateKey } = generateKeyPair();
    this.#save({ enrollment: null, secrets: { privateKey, presharedKey: null } });
    return privateKey;
  }

  async #enroll(epoch, privateKey) {
    const { presharedKey, ...enrollment } = await this.#client().enroll({
      publicKey: publicKeyFromPrivate(privateKey),
      deviceName: this.#deviceName.slice(0, 64),
      platform: this.#platform,
    });
    this.#check(epoch);
    this.#save({ enrollment, secrets: { presharedKey } });
    this.#emit();
  }

  /** Make the OS hold the current config. A no-op when it already does. */
  async #install(epoch, privateKey, allowPrompt) {
    const text = renderConfig({
      privateKey,
      enrollment: { ...this.#data.enrollment, presharedKey: this.#data.secrets.presharedKey },
    });
    const fingerprint = configFingerprint(text);
    const driver = this.#driver;
    await this.#drive(epoch, async () => {
      const needsSetup = !(await driver.isEngineInstalled()) || await driver.needsFirstTimeSetup();
      if (!needsSetup && fingerprint === this.#data.installedConfig) return;
      if (needsSetup) {
        if (!allowPrompt) {
          // A tunnel that already runs this very config (its privileged part is
          // merely outdated after an app update) is left alone rather than torn
          // down; the refresh happens the next time the user connects.
          const current = fingerprint === this.#data.installedConfig && (await driver.status({ fresh: true })).running;
          if (current) return;
          throw new DriverError('permission_required');
        }
        await driver.setup(text, { autostart: this.#data.autoConnect });
      } else {
        await driver.down({ interactive: allowPrompt });
        await driver.writeConfig(text, { interactive: allowPrompt });
      }
      this.#save({ installedConfig: fingerprint });
    });
  }

  /** Wait until the peer demonstrably answers. Resolves false on timeout. */
  async #confirm(epoch) {
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    for (let round = 0; ; round += 1) {
      const st = await this.#drive(epoch, () => this.#driver.status({ fresh: true }));
      this.#absorb(st);
      const linked = st.handshakeKnown
        ? st.lastHandshake !== null && Date.now() - st.lastHandshake < STALE_MS
        : st.rx > 0;
      if (st.running && linked) return true;
      if (Date.now() >= deadline) return false;
      // WireGuard handshakes only when there is something to send.
      if (round === 0) this.#probe(true);
      await this.#sleep(epoch, CONFIRM_STEP_MS);
    }
  }

  async #poll(epoch) {
    let st;
    try {
      st = await this.#drive(epoch, () => this.#driver.status({ fresh: false }));
    } catch (err) {
      if (err === CANCELLED) return;
      this.#log('status poll failed', err);
      this.#schedulePoll(epoch);
      return;
    }
    const now = Date.now();
    if (st.running) {
      if (st.handshakeKnown && st.lastHandshake !== null) this.#liveAt = Math.max(this.#liveAt, st.lastHandshake);
      else if (!st.handshakeKnown && st.rx > this.#lastRx) this.#liveAt = now;
      this.#lastRx = st.rx;
      this.#absorb(st);
      const quiet = now - this.#liveAt;
      if (quiet <= STALE_MS) {
        if (!st.handshakeKnown && quiet > PROBE_AFTER_MS) this.#probe(false);
        this.#schedulePoll(epoch);
        return;
      }
    }
    // The tunnel went away or the peer fell silent: reconnect.
    this.#log(st.running ? 'link is stale, reconnecting' : 'tunnel is down, reconnecting');
    this.#epoch += 1;
    await this.#establish({ allowPrompt: false, restart: true });
  }

  async #fail(epoch, err) {
    const known = typeof err?.code === 'string' && typeof err?.retryable === 'boolean';
    if (!known) this.#log('unexpected failure', err);
    const { code, message, retryable, retryAfterMs = null } = known ? err : UNKNOWN;
    try {
      // Never leave a dead full-tunnel up: it would cut the user off the internet.
      await this.#drive(epoch, () => this.#driver.down({ interactive: false }));
    } catch (downErr) {
      if (downErr === CANCELLED) return;
    }
    this.#resetSession();
    if (code === 'permission_required') {
      this.#set({ status: 'permission', error: null });
      return;
    }
    if (code === 'permission_denied') {
      this.#set({ status: 'permission', error: { code, message } });
      return;
    }
    this.#set({ status: 'error', error: { code, message } });
    if (!this.#wantUp || !retryable) return;
    const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.#attempt) * (0.75 + 0.25 * this.#random());
    const delay = Math.max(backoff, Math.min(retryAfterMs ?? 0, RETRY_AFTER_MAX_MS));
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#attempt += 1;
      void this.#establish({ allowPrompt: false, restart: false });
    }, delay);
  }

  /** Send a little traffic towards the server; the answer itself does not matter. */
  #probe(force) {
    const now = Date.now();
    if (!force && now - this.#lastProbeAt < PROBE_EVERY_MS) return;
    this.#lastProbeAt = now;
    this.#client({ retries: 0, timeoutMs: 5000 }).info().catch(() => {});
  }

  // ---- helpers ----------------------------------------------------------

  /** Effective server: the user's choice, else the one baked in at build time. */
  #server() {
    if (this.#data.server) return { url: this.#data.server.url, enrollKey: this.#data.secrets.enrollKey };
    if (this.#build.serverUrl) return { url: this.#build.serverUrl, enrollKey: this.#build.enrollKey ?? null };
    return null;
  }

  #client(overrides = {}) {
    const server = this.#server();
    return this.#createEnrollClient({
      serverUrl: server.url,
      enrollKey: server.enrollKey,
      // The pin describes the baked-in server only.
      pinnedPublicKey: server.url === this.#build.serverUrl ? this.#build.serverPublicKey ?? null : null,
      ...overrides,
    });
  }

  #check(epoch) {
    if (epoch !== this.#epoch) throw CANCELLED;
  }

  /** Queue a driver call; it is dropped if the flow was superseded in the meantime. */
  #drive(epoch, fn) {
    return this.#exclusive(() => {
      this.#check(epoch);
      return fn();
    });
  }

  #exclusive(fn) {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #sleep(epoch, ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); }).then(() => this.#check(epoch));
  }

  #schedulePoll(epoch) {
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = null;
      void this.#poll(epoch);
    }, POLL_MS);
  }

  #clearTimers() {
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#pollTimer);
    this.#retryTimer = null;
    this.#pollTimer = null;
  }

  #resetSession() {
    this.#connectedSince = null;
    this.#rx = 0;
    this.#tx = 0;
    this.#lastHandshake = null;
  }

  #absorb(st) {
    this.#rx = st.rx;
    this.#tx = st.tx;
    this.#lastHandshake = st.handshakeKnown ? st.lastHandshake : null;
    this.#emit();
  }

  #save(patch) {
    this.#data = this.#store.update(patch);
  }

  #set(patch) {
    if (patch.status !== undefined) this.#status = patch.status;
    if (patch.error !== undefined) this.#error = patch.error;
    this.#emit();
  }

  #emit() {
    const state = this.getState();
    for (const listener of this.#listeners) listener(state);
  }
}

module.exports = { Controller };
