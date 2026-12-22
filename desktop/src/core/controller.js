'use strict';

// The connection state machine. It owns the user's intent ("the tunnel should be
// up"), chooses a server, drives enrollment and the tunnel driver, watches the
// link and produces the State objects described by the UI <-> native bridge
// contract.
//
// Servers. The client knows a list of servers (servers.js) and holds one
// enrollment per server. In 'auto' mode a connection cycle probes them all at
// once, ranks the reachable ones by latency and tries them in that order until
// one completes a handshake; a server that fails is put into a cooldown. In
// 'manual' mode only the server the user pinned is tried. Once connected the
// client stays where it is: it re-probes only at launch, when it has to switch,
// or when asked to (refreshServers).
//
// Rule for every switch: the old tunnel goes down before anything else happens.
// Probes and enrollments are plain HTTPS requests, and with a full tunnel up
// they would be routed into it - into a dead one, when the reason for switching
// is that the tunnel stopped working.
//
// It imports nothing from Electron and reads the clock only through Date.now /
// setTimeout, so tests run it with the mock driver and fake timers.

const { generateKeyPair, publicKeyFromPrivate } = require('./keys');
const { renderConfig, configFingerprint } = require('./config');
const { cleanKey } = require('./invite');
const { normalizeServerUrl, normalizeEnrollment, isKey } = require('./validate');
const { DriverError } = require('./drivers/errors');
const { probeServers, rankByLatency, PROBE_TIMEOUT_MS } = require('./probe');
const { knownServers, learnServers, createCooldowns } = require('./servers');

const POLL_MS = 2000;
// How long a freshly started tunnel gets to prove that the peer answers. The
// server's HTTPS port answering says little about its UDP port (one may be
// filtered while the other is not), so this wait is the real test of a server.
const CONFIRM_TIMEOUT_MS = 12000;
const CONFIRM_STEP_MS = 1000;
// A healthy session re-keys about every 120 s; silence beyond this means the link is dead.
const STALE_MS = 180000;
// Grace given to the engine to recover by itself after a network change or wake-up.
const KICK_GRACE_MS = 20000;
// When handshakes cannot be observed, liveness is inferred from received bytes;
// an idle link is poked so that silence is not mistaken for death.
const POKE_AFTER_MS = 60000;
const POKE_EVERY_MS = 30000;
// Pause before the whole cycle is repeated after every server failed.
const BACKOFF_BASE_MS = 5000;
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
const ALL_DOWN = { code: 'all_servers_down', message: 'Ни один сервер сейчас не отвечает. Приложение попробует снова само.', retryable: true };
const DISCONNECT_FAILED = { code: 'disconnect_failed', message: 'Не удалось отключить туннель.', retrying: false };
const UNKNOWN_SERVER_MESSAGE = 'Такого сервера нет в списке.';

/** Reduce any thrown value to { code, message, retryable, retryAfterMs }. */
function describeError(err) {
  const known = typeof err?.code === 'string' && typeof err?.retryable === 'boolean';
  const { code, message, retryable, retryAfterMs = null } = known ? err : UNKNOWN;
  return { code, message, retryable, retryAfterMs };
}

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
  /** Consecutive cycles in which every server failed. */
  #failedCycles = 0;
  #retryTimer = null;
  #pollTimer = null;
  /** Serialises driver calls so that flows never overlap inside the OS. */
  #queue = Promise.resolve();
  #liveAt = 0;
  #lastRx = 0;
  #lastPokeAt = 0;

  /** The server in use, or the one being tried right now. */
  #activeUrl = null;
  /** url -> { ok, at, latencyMs, name, location }: what the last probe of each server found, and when. */
  #probes = new Map();
  #cooldowns = createCooldowns();

  /**
   * @param {object} deps
   * @param {object} deps.store               see store.js
   * @param {object} deps.driver              tunnel driver (drivers/)
   * @param {Function} deps.createEnrollClient factory from enroll.js
   * @param {{serverUrls?: string[], enrollKey?: string|null, serverPublicKeys?: string[]}} [deps.buildConfig]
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
    if (!this.#fleet()) {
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
    // run) is adopted without any prompt, whatever the auto-connect setting:
    // a healthy connection is never dropped just to measure the alternatives.
    const adopt = running ? this.#adoptable() : null;
    if (adopt === null && !this.#data.autoConnect) {
      this.#set({ status: 'disconnected' });
      return;
    }
    this.#wantUp = true;
    this.#epoch += 1;
    await this.#establish({ allowPrompt: adopt === null && this.#promptOnLaunch, first: adopt });
    // An adopted tunnel skipped the probes of a normal launch; run them now for
    // the server list. (They never make the client leave a working server.)
    if (adopt !== null && this.#status === 'connected' && this.#activeUrl === adopt) void this.refreshServers();
  }

  /** Cancel timers and in-flight flows. The tunnel itself is left as it is. */
  stop() {
    this.#epoch += 1;
    this.#clearTimers();
  }

  getState() {
    const known = this.#known();
    const current = this.#currentUrl(known);
    const enrolled = current === null ? null : this.#data.enrollments[current]?.server;
    const probed = current === null ? null : this.#probes.get(current);
    return {
      status: this.#status,
      error: this.#error,
      autoConnect: this.#data.autoConnect,
      connectedSince: this.#connectedSince,
      rxBytes: this.#rx,
      txBytes: this.#tx,
      lastHandshake: this.#lastHandshake,
      server: {
        url: current,
        name: enrolled?.name ?? probed?.name ?? null,
        location: enrolled?.location ?? probed?.location ?? null,
        endpoint: enrolled?.endpoint ?? null,
      },
      servers: this.#status === 'setup' ? [] : known.map((url) => this.#describeServer(url)),
      serverMode: this.#mode(known),
      assignedIp: this.#status === 'connected' ? this.#data.enrollments[this.#activeUrl]?.peer.address.split('/')[0] ?? null : null,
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
    if (!this.#fleet()) return;
    if (this.#wantUp && (this.#status === 'connecting' || this.#status === 'connected')) return;
    this.#wantUp = true;
    this.#failedCycles = 0;
    this.#epoch += 1;
    await this.#establish({ allowPrompt: true });
  }

  /** User asked to disconnect: nothing reconnects until they connect again (or the app restarts). */
  async disconnect() {
    if (!this.#fleet()) return;
    this.#wantUp = false;
    this.#failedCycles = 0;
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
    this.#activeUrl = null;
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

  /**
   * Point the client at a server the user entered (already split into url +
   * enroll key) and connect to it. It replaces the baked-in list; what was
   * learned from and enrolled with the previous servers is forgotten.
   */
  async setServer(url, enrollKey) {
    const server = { url: normalizeServerUrl(url) };
    const key = cleanKey(enrollKey);
    this.#wantUp = true;
    this.#failedCycles = 0;
    this.#epoch += 1;
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#resetSession();
    this.#activeUrl = null;
    this.#probes.clear();
    this.#cooldowns.clear();
    this.#save({
      server,
      serverMode: 'auto',
      selectedServer: null,
      learnedServers: [],
      activeServer: null,
      enrollments: {},
      secrets: { enrollKey: key, presharedKeys: {} },
    });
    this.#set({ status: 'connecting', error: null });
    try {
      await this.#drive(epoch, () => this.#driver.down({ interactive: true }));
    } catch (err) {
      if (err === CANCELLED) return;
      this.#log('stopping the previous tunnel failed', err);
    }
    await this.#establish({ allowPrompt: true });
  }

  /**
   * Pin one of the known servers (manual mode), or pass null to let the client
   * choose again (auto mode). An unknown URL is refused at once, by throwing;
   * the returned promise settles when the switch this may cause has run its course.
   *
   *   pin     connects to that server if the client is meant to be connected
   *           and is not on it already; it is then never left for another one
   *   auto    while connected it only clears the pin - a healthy connection is
   *           not dropped; while failing it starts a full cycle right away
   *
   * @param {string|null} url
   * @returns {Promise<void>}
   */
  selectServer(url) {
    if (url !== null && !this.#known().includes(url)) throw new Error(UNKNOWN_SERVER_MESSAGE);
    this.#save({ serverMode: url === null ? 'auto' : 'manual', selectedServer: url });
    this.#emit();
    return this.#applySelection(url);
  }

  /** Probe every known server now, for the list the UI shows. Never switches servers. */
  async refreshServers() {
    if (!this.#fleet()) return;
    try {
      // While connected these requests travel through the tunnel, so the
      // latencies then describe the detour, not the direct path.
      await this.#probeAll(null);
    } catch (err) {
      this.#log('server refresh failed', err);
    }
  }

  /** The network changed or the machine woke up: re-check now instead of waiting. */
  kick() {
    if (!this.#wantUp) return;
    if (this.#status === 'error' && this.#retryTimer !== null) {
      this.#clearTimers();
      this.#failedCycles = 0;
      void this.#establish({ allowPrompt: false });
    } else if (this.#status === 'connected') {
      this.#liveAt = Math.max(this.#liveAt, Date.now() - STALE_MS + KICK_GRACE_MS);
      this.#poke(true);
    }
  }

  // ---- flows ------------------------------------------------------------

  /**
   * One connection cycle: try servers until one completes a handshake.
   *
   * @param {object} options
   * @param {boolean} options.allowPrompt
   * @param {string|null} [options.first]   a server to try before anything is probed: the one
   *                                        already in use (adopted at launch, or the watchdog's
   *                                        "same server first" remedies)
   * @param {boolean} [options.restart]     restart the tunnel on `first` instead of adopting it
   */
  async #establish({ allowPrompt, first = null, restart = false }) {
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#set({ status: 'connecting', error: null });
    /** @type {Map<string, object>} url -> error description, for servers that failed in this cycle */
    const failures = new Map();
    try {
      if (first !== null) {
        if (await this.#attempt(epoch, first, { allowPrompt, restart }, failures)) return;
      } else {
        await this.#drive(epoch, () => this.#driver.down({ interactive: allowPrompt }));
      }
      for (const url of await this.#candidates(epoch, failures)) {
        if (url === first) continue;
        if (await this.#attempt(epoch, url, { allowPrompt, restart: false }, failures)) return;
      }
    } catch (err) {
      if (err !== CANCELLED) await this.#halt(epoch, err);
      return;
    }
    this.#exhausted(failures);
  }

  /**
   * The servers worth trying, best first.
   *
   *   manual   the pinned server, unprobed
   *   auto     the reachable servers by latency, without those in cooldown -
   *            unless that leaves none, in which case cooldowns are ignored
   *            (the client is never idle with something untried). After them,
   *            as a last resort, servers that did not answer the probe but for
   *            which an enrollment is cached: their tunnel may still work when
   *            only the HTTPS side is blocked. Those respect their cooldown.
   */
  async #candidates(epoch, failures) {
    const known = this.#known();
    if (this.#mode(known) === 'manual') return [this.#data.selectedServer];

    const cooling = new Set(known.filter((url) => this.#cooldowns.active(url)));
    const results = await this.#probeAll(epoch);
    const reachable = rankByLatency(results).map((result) => result.url);
    const lastResort = [];
    for (const result of results) {
      if (result.ok) continue;
      const error = describeError(result.error);
      this.#log(`server ${result.url} did not answer the probe (${error.code})`);
      // A server that already failed in this cycle has its cooldown; one failure, one count.
      if (!failures.has(result.url)) this.#cooldowns.fail(result.url);
      failures.set(result.url, error);
      if (!cooling.has(result.url) && this.#enrollment(result.url) !== null) lastResort.push(result.url);
    }
    const rested = reachable.filter((url) => !cooling.has(url));
    return [...(rested.length > 0 ? rested : reachable), ...lastResort];
  }

  /** Try one server; resolves true when connected. A server-specific failure is recorded, not thrown. */
  async #attempt(epoch, url, options, failures) {
    try {
      this.#log(`trying server ${url}`);
      await this.#tryServer(epoch, url, options);
    } catch (err) {
      // Not about this server: the flow was superseded, or the OS part needs
      // the user (a prompt, a missing component). Other servers would not help.
      if (err === CANCELLED || (err instanceof DriverError && !err.retryable)) throw err;
      const error = describeError(err);
      if (error.code === UNKNOWN.code) this.#log('unexpected failure', err);
      this.#log(`server ${url} failed (${error.code})`);
      // A server that named its own pause (429 Retry-After) gets exactly that.
      if (!failures.has(url)) this.#cooldowns.fail(url, error.code === 'rate_limited' ? error.retryAfterMs : null);
      if (!failures.has(url)) failures.set(url, error);
      // Never leave a dead full tunnel up: it would cut the user off the
      // internet, and the next server's requests would be routed into it.
      await this.#drive(epoch, () => this.#driver.down({ interactive: false }));
      this.#activeUrl = null;
      this.#resetSession();
      this.#emit();
      return false;
    }
    this.#log(`connected through ${url}`);
    this.#failedCycles = 0;
    this.#cooldowns.succeed(url);
    this.#connectedSince = Date.now();
    this.#liveAt = Date.now();
    this.#lastRx = this.#rx;
    this.#set({ status: 'connected', error: null });
    this.#schedulePoll(epoch);
    return true;
  }

  /**
   * Bring the tunnel up on one server and wait for its first handshake.
   * Uses the cached enrollment when there is one; if the server then stays
   * silent it may have dropped this peer, so the device enrolls once more and
   * tries again. Throws when the server cannot be used.
   */
  async #tryServer(epoch, url, { allowPrompt, restart }) {
    const options = { interactive: allowPrompt };
    const privateKey = this.#identity();
    this.#activeUrl = url;
    this.#emit();

    const fresh = this.#enrollment(url) === null;
    if (fresh) {
      if (restart) await this.#drive(epoch, () => this.#driver.down(options));
      await this.#enroll(epoch, url, privateKey);
    }
    await this.#install(epoch, url, privateKey, allowPrompt);
    if (restart) await this.#drive(epoch, () => this.#driver.down(options));
    await this.#drive(epoch, () => this.#driver.up(options));
    if (await this.#confirm(epoch)) return;
    if (fresh) throw new LinkError();

    // The tunnel goes down first so that the request is not routed into it.
    await this.#drive(epoch, () => this.#driver.down(options));
    try {
      await this.#enroll(epoch, url, privateKey);
    } catch (err) {
      // 401: the enroll key no longer opens this server. The peer it issued
      // earlier may well still be valid, so the cached config stays in use.
      if (err === CANCELLED || err?.status !== 401) throw err;
      this.#log(`server ${url} refused a new enrollment (${err.code}); keeping the cached one`);
    }
    await this.#install(epoch, url, privateKey, allowPrompt);
    await this.#drive(epoch, () => this.#driver.up(options));
    if (!(await this.#confirm(epoch))) throw new LinkError();
  }

  /** Every server failed: report it and, where that can help, repeat the cycle later. */
  #exhausted(failures) {
    this.#activeUrl = null;
    this.#resetSession();
    const errors = [...failures.values()];
    const [only = UNKNOWN] = errors;
    // One server (or one shared reason that needs the user, such as a rejected
    // invite key) is reported as what it is; anything else as "all down".
    const same = errors.every((error) => error.code === only.code);
    const error = errors.length <= 1 || (same && !only.retryable) ? only : ALL_DOWN;
    const retrying = this.#wantUp && error.retryable;
    this.#set({ status: 'error', error: { code: error.code, message: error.message, retrying } });
    if (!retrying) return;
    // When every server asked for a pause, the shortest of them is honoured.
    const asked = errors.every((e) => e.retryAfterMs !== null) ? Math.min(...errors.map((e) => e.retryAfterMs)) : 0;
    this.#scheduleRetry(Math.min(asked, RETRY_AFTER_MAX_MS));
  }

  /** A failure that no other server can fix: the OS part needs the user, or something unexpected broke. */
  async #halt(epoch, err) {
    const error = describeError(err);
    if (error.code === UNKNOWN.code) this.#log('unexpected failure', err);
    try {
      await this.#drive(epoch, () => this.#driver.down({ interactive: false }));
    } catch (downErr) {
      if (downErr === CANCELLED) return;
    }
    this.#activeUrl = null;
    this.#resetSession();
    if (error.code === 'permission_required') {
      this.#set({ status: 'permission', error: null });
      return;
    }
    if (error.code === 'permission_denied') {
      this.#set({ status: 'permission', error: { code: error.code, message: error.message, retrying: false } });
      return;
    }
    const retrying = this.#wantUp && error.retryable;
    this.#set({ status: 'error', error: { code: error.code, message: error.message, retrying } });
    if (retrying) this.#scheduleRetry(0);
  }

  /** Repeat the cycle after 5 s, doubling up to 60 s (or after `atLeastMs`, if longer). */
  #scheduleRetry(atLeastMs) {
    const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.#failedCycles) * (0.75 + 0.25 * this.#random());
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#failedCycles += 1;
      void this.#establish({ allowPrompt: false });
    }, Math.max(backoff, atLeastMs));
  }

  async #applySelection(url) {
    if (!this.#wantUp) return;
    if (url === null) {
      // Only a client that is stuck gains anything from trying the others now.
      if (this.#status !== 'error') return;
    } else if (this.#activeUrl === url && (this.#status === 'connected' || this.#status === 'connecting')) {
      return;
    }
    this.#failedCycles = 0;
    this.#epoch += 1;
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#activeUrl = null;
    this.#resetSession();
    this.#set({ status: 'connecting', error: null });
    try {
      await this.#drive(epoch, () => this.#driver.down({ interactive: true }));
    } catch (err) {
      if (err === CANCELLED) return;
      this.#log('stopping the previous tunnel failed', err);
    }
    await this.#establish({ allowPrompt: true });
  }

  /**
   * What was read from disk is checked like any other input: a server address
   * or an enrollment that no longer validates is dropped (and obtained again)
   * instead of failing every connection attempt.
   */
  #discardDamagedState() {
    const { server } = this.#data;
    if (server !== null) {
      try {
        normalizeServerUrl(server.url);
      } catch {
        this.#save({
          server: null, learnedServers: [], enrollments: {}, activeServer: null, installedConfig: null,
          secrets: { enrollKey: null, presharedKeys: {} },
        });
      }
    }
    const learned = this.#data.learnedServers.filter((url) => {
      try {
        return url.startsWith('https://') && normalizeServerUrl(url) === url;
      } catch {
        return false;
      }
    });
    if (learned.length !== this.#data.learnedServers.length) this.#save({ learnedServers: learned });
    this.#prune();
  }

  /** Forget enrollments that are not usable any more (unknown server, invalid, or not matching the key pins). */
  #prune() {
    const known = this.#known();
    const { enrollments, secrets, activeServer, selectedServer } = this.#data;
    const pins = this.#pins();
    const kept = {};
    const keys = {};
    for (const [url, enrollment] of Object.entries(enrollments)) {
      const presharedKey = secrets.presharedKeys[url] ?? null;
      try {
        if (!known.includes(url)) continue;
        normalizeEnrollment({ ...enrollment, presharedKey });
        if (pins.length > 0 && !pins.includes(enrollment.server.publicKey)) continue;
      } catch {
        continue;
      }
      kept[url] = enrollment;
      if (presharedKey !== null) keys[url] = presharedKey;
    }
    const patch = {};
    if (Object.keys(kept).length !== Object.keys(enrollments).length) {
      patch.enrollments = kept;
      patch.secrets = { presharedKeys: keys };
    }
    // The OS may still hold the config of a server that was just dropped.
    if (activeServer !== null && !Object.hasOwn(kept, activeServer)) Object.assign(patch, { activeServer: null, installedConfig: null });
    if (selectedServer !== null && !known.includes(selectedServer)) Object.assign(patch, { serverMode: 'auto', selectedServer: null });
    if (Object.keys(patch).length > 0) this.#save(patch);
    this.#cooldowns.retain(known);
    for (const url of this.#probes.keys()) {
      if (!known.includes(url)) this.#probes.delete(url);
    }
  }

  /** Return the device private key, creating the identity on first use. */
  #identity() {
    const stored = this.#data.secrets.privateKey;
    if (isKey(stored)) return stored;
    const { privateKey } = generateKeyPair();
    this.#save({ enrollments: {}, activeServer: null, secrets: { privateKey, presharedKeys: {} } });
    return privateKey;
  }

  async #enroll(epoch, url, privateKey) {
    const { presharedKey, ...enrollment } = await this.#client(url).enroll({
      publicKey: publicKeyFromPrivate(privateKey),
      deviceName: this.#deviceName.slice(0, 64),
      platform: this.#platform,
    });
    this.#check(epoch);
    const presharedKeys = { ...this.#data.secrets.presharedKeys };
    if (presharedKey === null) delete presharedKeys[url];
    else presharedKeys[url] = presharedKey;
    this.#save({ enrollments: { ...this.#data.enrollments, [url]: enrollment }, secrets: { presharedKeys } });
    this.#emit();
  }

  /** Make the OS hold the config of this server. A no-op when it already does. */
  async #install(epoch, url, privateKey, allowPrompt) {
    const text = renderConfig({ privateKey, enrollment: this.#enrollment(url) });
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
      this.#save({ installedConfig: fingerprint, activeServer: url });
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
      // The engine handshakes only when there is something to send.
      if (round === 0) this.#poke(true);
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
        if (!st.handshakeKnown && quiet > POKE_AFTER_MS) this.#poke(false);
        this.#schedulePoll(epoch);
        return;
      }
    }
    // The tunnel went away or the peer fell silent. Remedies, in order: restart
    // the tunnel on the same server, enroll there again, then move on to the
    // next server (auto mode) or keep retrying this one (manual mode).
    this.#log(st.running ? 'link is stale, reconnecting' : 'tunnel is down, reconnecting');
    this.#epoch += 1;
    await this.#establish({ allowPrompt: false, first: this.#activeUrl, restart: true });
  }

  /** Probe all known servers, remember what they said and learn the servers they advertise. */
  async #probeAll(epoch) {
    const fetchInfo = (url) => this.#client(url, { retries: 0, timeoutMs: PROBE_TIMEOUT_MS }).info();
    const before = this.#known();
    let results = await probeServers({ urls: before, fetchInfo });
    if (epoch !== null) this.#check(epoch);
    this.#learn(results);
    // Servers heard of for the first time are measured in the same round.
    const added = this.#known().filter((url) => !before.includes(url));
    if (added.length > 0) {
      results = results.concat(await probeServers({ urls: added, fetchInfo }));
      if (epoch !== null) this.#check(epoch);
    }
    const known = this.#known();
    results = results.filter((result) => known.includes(result.url));
    for (const { url, ok, latencyMs, info } of results) {
      const previous = this.#probes.get(url);
      this.#probes.set(url, {
        ok,
        at: Date.now(),
        latencyMs,
        name: info?.name ?? previous?.name ?? null,
        location: info?.location ?? previous?.location ?? null,
      });
      if (ok) this.#log(`server ${url} answered in ${latencyMs} ms`);
    }
    this.#emit();
    return results;
  }

  #learn(results) {
    const fleet = this.#fleet();
    const answers = results.filter((result) => result.ok).map((result) => ({ url: result.url, servers: result.info.servers ?? [] }));
    // The server in use is never forgotten from under a live connection.
    const keep = this.#activeUrl === null ? [] : [this.#activeUrl];
    const learned = learnServers({ roots: fleet.roots, learned: this.#data.learnedServers, answers, keep });
    const current = this.#data.learnedServers;
    if (learned.length === current.length && learned.every((url, i) => url === current[i])) return;
    this.#save({ learnedServers: learned });
    this.#prune();
  }

  /** Send a little traffic towards the server; the answer itself does not matter. */
  #poke(force) {
    const now = Date.now();
    if (this.#activeUrl === null || (!force && now - this.#lastPokeAt < POKE_EVERY_MS)) return;
    this.#lastPokeAt = now;
    this.#client(this.#activeUrl, { retries: 0, timeoutMs: 5000 }).info().catch(() => {});
  }

  // ---- helpers ----------------------------------------------------------

  /** The servers this client starts from and the enroll key they share; null when there are none. */
  #fleet() {
    if (this.#data.server) return { roots: [this.#data.server.url], enrollKey: this.#data.secrets.enrollKey };
    if (this.#build.serverUrls?.length > 0) return { roots: this.#build.serverUrls, enrollKey: this.#build.enrollKey ?? null };
    return null;
  }

  #known() {
    const fleet = this.#fleet();
    return fleet ? knownServers(fleet.roots, this.#data.learnedServers) : [];
  }

  /** Build-time key pins. When there are any, they apply to every server, learned and user-entered included. */
  #pins() {
    return this.#build.serverPublicKeys ?? [];
  }

  #mode(known = this.#known()) {
    return this.#data.serverMode === 'manual' && known.includes(this.#data.selectedServer) ? 'manual' : 'auto';
  }

  /** The server State.server describes: the active one, else the one that would be used next. */
  #currentUrl(known) {
    if (this.#activeUrl !== null) return this.#activeUrl;
    if (this.#mode(known) === 'manual') return this.#data.selectedServer;
    if (known.includes(this.#data.activeServer)) return this.#data.activeServer;
    return known[0] ?? null;
  }

  #describeServer(url) {
    const probed = this.#probes.get(url);
    const enrolled = this.#data.enrollments[url]?.server;
    const inUse = url === this.#activeUrl && (this.#status === 'connected' || this.#status === 'connecting');
    // A server that failed is "down" until it answers a later probe. Answering
    // makes it "available" to look at and to pick by hand; its cooldown still
    // keeps the automatic choice away from it until the pause is over.
    const failedSince = this.#cooldowns.active(url) && !(probed?.ok === true && probed.at > this.#cooldowns.failedAt(url));
    let status = 'unknown';
    if (inUse) status = 'active';
    else if (failedSince || probed?.ok === false) status = 'down';
    else if (probed?.ok === true) status = 'available';
    return {
      url,
      name: probed?.name ?? enrolled?.name ?? null,
      location: probed?.location ?? enrolled?.location ?? null,
      latencyMs: probed?.latencyMs ?? null,
      status,
    };
  }

  /** The cached enrollment of a server, with its preshared key, or null. */
  #enrollment(url) {
    const enrollment = this.#data.enrollments[url];
    if (!enrollment || !Object.hasOwn(this.#data.enrollments, url)) return null;
    return { ...enrollment, presharedKey: this.#data.secrets.presharedKeys[url] ?? null };
  }

  /** The server whose tunnel may be taken over as it runs, or null. */
  #adoptable() {
    const known = this.#known();
    const url = this.#data.activeServer;
    if (url === null || !known.includes(url) || this.#enrollment(url) === null) return null;
    if (this.#mode(known) === 'manual' && url !== this.#data.selectedServer) return null;
    return url;
  }

  #client(url, overrides = {}) {
    return this.#createEnrollClient({
      serverUrl: url,
      enrollKey: this.#fleet().enrollKey,
      pinnedPublicKeys: this.#pins(),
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
