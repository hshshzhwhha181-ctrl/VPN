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
// or when asked to (testServers).
//
// While connected, the traffic counters are read every 2 s and liveness.js
// tells from them whether the path still works; a dead one is noticed about half
// a minute after the last answer to the user's traffic. What follows depends on
// who else answers (#plan): the server's own API does -> restart the tunnel
// there, then enroll again, then move on; only other servers do -> move on at
// once; nobody does -> it is this machine's network that is gone, so no server
// is blamed and the client keeps coming back to the one it was on.
//
// When no server answers, the error says why as far as that can be found out
// (#findCause): there is no internet, or the network lets only chosen sites
// through. Neither changes what is tried next, so the user need not wait for
// it: the explanation is shown while the attempts go on behind it (#explainLater).
//
// Rule for every switch: the old tunnel goes down before anything else happens.
// Probes and enrollments are plain HTTPS requests, and with a full tunnel up
// they would be routed into it - into a dead one, when the reason for switching
// is that the tunnel stopped working.
//
// It imports nothing from Electron and reads the clock only through Date.now /
// setTimeout, so tests run it with the mock driver and fake timers.

const { generateKeyPair, publicKeyFromPrivate } = require('./keys');
const { renderConfig, configFingerprint, AD_BLOCK_DNS } = require('./config');
const { cleanKey } = require('./invite');
const { normalizeServerUrl, normalizeEnrollment, isKey } = require('./validate');
const { DriverError } = require('./drivers/errors');
const { probeServers, rankByLatency, PROBE_TIMEOUT_MS } = require('./probe');
const { knownServers, learnServers, createCooldowns } = require('./servers');
const { createPathWatch, SILENCE_MS } = require('./liveness');
const diagnose = require('./diagnose');
const network = require('./network');
const ping = require('./ping');

const POLL_MS = 2000;
// The live ping: one round trip through the tunnel this often, while somebody is looking.
const PING_EVERY_MS = 2000;
// How long a freshly started tunnel gets to prove that the peer answers. The
// server's HTTPS port answering says little about its UDP port (one may be
// filtered while the other is not), so this wait is the real test of a server.
const CONFIRM_TIMEOUT_MS = 12000;
// The same for the server that was just in use: it is known to work with this
// very config, and every second here delays moving on. Long enough for the
// engine's second attempt, 5 s after the first.
const RECOVER_CONFIRM_MS = 6000;
const CONFIRM_STEP_MS = 1000;
// Safety net behind liveness.js. A healthy session re-keys about every 120 s;
// silence beyond this means the link is dead.
const STALE_MS = 180000;
// What a network change or a wake-up leaves of that time at least: enough for a
// trial (liveness.js) to come to its own verdict first.
const KICK_GRACE_MS = 45000;
// A timer that fires this late was not late, the machine was asleep.
const SLEEP_GAP_MS = 5000;
// Longer than a reading of the counters can take with every timeout inside it.
const READING_MAX_MS = 35000;
// After a restart brought the tunnel back on the same server at once, the next
// such restart there has to wait: 1 min, then 2 min; beyond that the safety net
// above acts anyway. Half an hour without one wipes the record.
const REVIVAL_BASE_MS = 60000;
const REVIVAL_FORGET_MS = 30 * 60000;
// The same with several servers. A connection that falls silent within this time
// of its handshake was of no use; after two rounds of nothing but such ones the
// client stops hurrying from one server to the next.
const FLEETING_MS = 15000;
const FLEETING_ROUNDS = 2;
// With no server reachable at all, this many cycles try only the server that
// was in use; after them also others whose tunnel config is at hand.
const HOLD_CYCLES = 5;
// Pause before the whole cycle is repeated after every server failed.
const BACKOFF_BASE_MS = 5000;
const BACKOFF_MAX_MS = 60000;
const RETRY_AFTER_MAX_MS = 10 * 60000;
// The sites that tell a white list from a missing internet are asked no more often than this.
const SITES_EVERY_MS = 60000;
// They are asked past the tunnel, so before it goes up. This long after the start
// of a probe without a word from any server they are asked next to the rest of it,
// which keeps them from holding up a tunnel that would work.
const SITES_AFTER_MS = 1500;
// How long the attempts that follow such a finding stay "connecting".
const EXPLAIN_AFTER_MS = 3000;
// What of the UI's optional features this client has.
const FEATURES = ['adblock'];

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
const OFFLINE = { code: 'offline', message: 'Нет интернета. Проверьте Wi-Fi или мобильную сеть.', retryable: true };
const WHITELIST = { code: 'whitelist', message: 'Сеть пропускает только избранные сайты. Наши серверы недоступны.', retryable: true };
const WHITELIST_MOBILE = {
  ...WHITELIST,
  message: 'Мобильный оператор сейчас пропускает только избранные российские сайты. Наши серверы недоступны.',
};
const DISCONNECT_FAILED = { code: 'disconnect_failed', message: 'Не удалось отключить туннель.', retrying: false };
const UNKNOWN_SERVER_MESSAGE = 'Такого сервера нет в списке.';

// Failures in which nothing at all was heard from the server.
const SILENT = new Set(['network', 'timeout', 'no_handshake']);

/** Reduce any thrown value to { code, message, retryable, retryAfterMs, silent }. */
function describeError(err) {
  const known = typeof err?.code === 'string' && typeof err?.retryable === 'boolean';
  const { code, message, retryable, retryAfterMs = null } = known ? err : UNKNOWN;
  return { code, message, retryable, retryAfterMs, silent: SILENT.has(code) };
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
  #hasNetwork;
  #networkType;
  #pokeTunnel;
  #pingServer;
  #pingTunnel;
  #checkSites;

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
  /** Judges the running tunnel by its counters. */
  #watch = createPathWatch();
  /** The last sign of life: a handshake or received bytes. */
  #liveAt = 0;
  /** When the next poll is supposed to run. */
  #pollDueAt = 0;
  /** Since when this machine has had no network, or null. */
  #offlineSince = null;
  /** The tunnel is up, nothing comes through it, and all there is to do is wait. */
  #holding = false;

  /** The server in use, or the one being tried right now. */
  #activeUrl = null;
  /**
   * url -> { ok, at, latencyMs, latencyAt, name, location }: what the last probe of each server found, and when.
   * latencyAt is when latencyMs was measured, or when the server last failed to answer.
   */
  #probes = new Map();
  #cooldowns = createCooldowns();
  /** The server that was in use when the connection broke, until it is given up or connected again. */
  #keep = null;
  /** How many more pokes than the first one the current trial has needed. */
  #insisted = 0;
  /** Servers whose tunnel came back by a mere restart: active = do not do that again yet. */
  #revivals = createCooldowns({ baseMs: REVIVAL_BASE_MS, maxMs: STALE_MS });
  /** When the tunnel in use got its first handshake, and how many before it in a row were of no use. */
  #linkedAt = 0;
  #fleeting = 0;

  /** Is the window on screen: the live ping runs only then. */
  #visible = false;
  /** The live ping: its latest sample, the run it belongs to (null = not running), the timer of the next one. */
  #ping = { ms: null, at: null };
  #pingRun = null;
  #pingTimer = null;
  /** @type {Promise<void>|null} the round of testServers() that is under way */
  #test = null;
  /** { at, finding, stop }: when the sites of diagnose.js were last asked, the promise of the finding, the way to call it off; null = never. */
  #sites = null;
  /** Why no server answers, found out while the attempts go on: { timer, shown }, or null. */
  #explanation = null;
  /** What the running attempt is doing: 'servers', 'key', 'handshake', or null for anything else. */
  #step = null;

  /**
   * @param {object} deps
   * @param {object} deps.store               see store.js
   * @param {object} deps.driver              tunnel driver (drivers/)
   * @param {Function} deps.createEnrollClient factory from enroll.js
   * @param {{serverUrls?: string[], enrollKey?: string|null, serverPublicKeys?: string[], serverLocations?: Record<string, string>}} [deps.buildConfig]
   * @param {'windows'|'linux'} deps.platform
   * @param {string} deps.appVersion
   * @param {string} [deps.deviceName]
   * @param {boolean} [deps.promptOnLaunch]   may auto-connect at launch show the one-time OS prompt
   * @param {() => boolean} [deps.hasNetwork] does this machine have any network besides the tunnel
   * @param {() => string|null} [deps.networkType] what kind of network that is (network.js)
   * @param {Function} [deps.pokeTunnel]      sends one small packet through the tunnel (network.js)
   * @param {Function} [deps.pingServer]      round trip to a server, outside the tunnel (ping.js)
   * @param {Function} [deps.pingTunnel]      round trip through the tunnel (ping.js)
   * @param {(options: {signal: AbortSignal}) => Promise<string>} [deps.checkSites] what is wrong when no server answers (diagnose.js)
   */
  constructor({
    store, driver, createEnrollClient, buildConfig = {}, platform, appVersion,
    deviceName = '', promptOnLaunch = true, random = Math.random, log = () => {},
    hasNetwork = network.hasNetwork, networkType = network.networkType, pokeTunnel = network.pokeTunnel,
    pingServer = ping.pingServer, pingTunnel = ping.pingTunnel, checkSites = diagnose.checkSites,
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
    this.#hasNetwork = () => hasNetwork();
    this.#networkType = () => networkType();
    this.#pokeTunnel = pokeTunnel;
    this.#pingServer = pingServer;
    this.#pingTunnel = pingTunnel;
    this.#checkSites = checkSites;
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
      running = (await this.#drive(this.#epoch, () => this.#driver.status({ fresh: true }))).running;
    } catch (err) {
      if (err === CANCELLED) return; // the user was quicker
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
    if (adopt !== null && this.#status === 'connected' && this.#activeUrl === adopt) void this.testServers();
  }

  /** Cancel timers and in-flight flows. The tunnel itself is left as it is. */
  stop() {
    this.#epoch += 1;
    this.#clearTimers();
    this.setVisible(false);
  }

  /** The window came on screen or left it. */
  setVisible(visible) {
    this.#visible = visible;
    this.#tendPing();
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
      pingMs: this.#ping.ms,
      pingAt: this.#ping.at,
      testing: this.#test !== null,
      step: this.#status === 'connecting' ? this.#step : null,
      server: {
        url: current,
        name: enrolled?.name ?? probed?.name ?? null,
        location: enrolled?.location ?? probed?.location ?? this.#build.serverLocations?.[current] ?? null,
        endpoint: enrolled?.endpoint ?? null,
      },
      servers: this.#status === 'setup' ? [] : known.map((url) => this.#describeServer(url)),
      serverMode: this.#mode(known),
      assignedIp: this.#status === 'connected' ? this.#data.enrollments[this.#activeUrl]?.peer.address.split('/')[0] ?? null : null,
      networkType: this.#networkType(),
      features: [...FEATURES],
      adblock: this.#data.adblock,
      bypassApps: null,
      bypassRoute: false,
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
    this.#fleeting = 0;
    this.#failedCycles = 0;
    this.#keep = null;
    this.#epoch += 1;
    await this.#establish({ allowPrompt: true });
  }

  /** User asked to disconnect: nothing reconnects until they connect again (or the app restarts). */
  async disconnect() {
    if (!this.#fleet()) return;
    this.#wantUp = false;
    this.#failedCycles = 0;
    this.#keep = null;
    this.#holding = false;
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
    this.#keep = null;
    this.#holding = false;
    this.#epoch += 1;
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#resetSession();
    this.#activeUrl = null;
    this.#probes.clear();
    this.#cooldowns.clear();
    this.#revivals.clear();
    this.#fleeting = 0;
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

  /**
   * Resolve names through a filter that leaves out advertising hosts, or stop
   * doing so. A tunnel in use is restarted for it, on the same server and with
   * the same enrollment. The promise settles when that is over.
   */
  async setAdblock(enabled) {
    if (enabled === this.#data.adblock) return;
    this.#save({ adblock: enabled });
    this.#emit();
    // Whatever connects next takes the setting along. Only a config that may
    // have been written already has to be replaced.
    const url = this.#activeUrl;
    if (!this.#wantUp || url === null || this.#enrollment(url) === null) return;
    this.#epoch += 1;
    // Where no server answers, nothing speaks for this one in particular.
    const restart = this.#explanation === null ? { first: url, restart: true } : {};
    await this.#establish({ allowPrompt: true, ...restart });
  }

  /**
   * Measure every known server now, for the list the UI shows. Works in every
   * state and never switches servers; the list is updated as the results come
   * in. Under a tunnel that takes all traffic only the server in use can be
   * measured (see ping.js); the others then keep their last figure, and what is
   * learned about them is whether they answer.
   */
  testServers() {
    if (!this.#fleet()) return Promise.resolve();
    if (this.#test === null) {
      this.#test = this.#probeAll(null)
        .catch((err) => this.#log('server test failed', err))
        .then(() => {
          this.#test = null;
          this.#emit();
        });
      this.#emit();
    }
    return this.#test;
  }

  /** The name of testServers() before there were pings. */
  refreshServers() {
    return this.testServers();
  }

  /** The network changed or the machine woke up: re-check now instead of waiting. */
  kick() {
    // Whatever was found out about the network may be over, or is being found out about two of them.
    if (this.#sites !== null) {
      this.#sites.stop.abort();
      this.#sites.finding = null;
    }
    this.#emit();
    if (!this.#wantUp) return;
    if (this.#status === 'error' && this.#retryTimer !== null) {
      this.#clearTimers();
      this.#failedCycles = 0;
      void this.#establish({ allowPrompt: false });
    } else if (this.#explanation !== null) {
      // The attempt under way goes on: a tunnel moves along to another network.
      this.#failedCycles = 0;
      if (this.#explanation.shown) this.#set({ status: 'connecting', error: null });
      else this.#dropExplanation();
      if (!this.#hasNetwork()) this.#explainLater(OFFLINE);
    } else if ((this.#status === 'connected' || this.#holding) && this.#watch.kick()) {
      this.#extendLife();
    }
  }

  // ---- flows ------------------------------------------------------------

  /**
   * One connection cycle: try servers until one completes a handshake.
   *
   * @param {object} options
   * @param {boolean} options.allowPrompt
   * @param {string|null} [options.first]    a server to try with its cached enrollment before anything
   *                                         is probed: the one whose tunnel runs already (adopted at
   *                                         launch) or ran until a moment ago
   * @param {boolean} [options.restart]      restart the tunnel on `first` instead of adopting it
   * @param {string|null} [options.suspect]  the server in use whose path was found dead
   */
  async #establish({ allowPrompt, first = null, restart = false, suspect = null }) {
    const epoch = this.#epoch;
    this.#clearTimers();
    this.#holding = false;
    if (first ?? suspect) this.#keep = first ?? suspect;
    this.#set({ status: 'connecting', error: null });
    const cycle = {
      suspect,
      /** The cached config of this server has been tried in this cycle already. */
      tried: null,
      /** Did any server answer anything, i.e. does this machine's network work. */
      online: false,
      /** Why no server answered the probe, if that was found out: OFFLINE or a WHITELIST. */
      cause: null,
      /** @type {Map<string, object>} url -> error description, for servers that failed in this cycle */
      failures: new Map(),
    };
    try {
      if (first !== null && this.#enrollment(first) !== null) {
        if (restart) await this.#drive(epoch, () => this.#driver.down({ interactive: allowPrompt }));
        cycle.tried = first;
        const step = { url: first, confirmMs: CONFIRM_TIMEOUT_MS, cached: true, renew: false };
        if (await this.#attempt(epoch, step, allowPrompt, cycle)) return;
      } else {
        await this.#drive(epoch, () => this.#driver.down({ interactive: allowPrompt }));
      }
      const plan = await this.#plan(epoch, cycle);
      if (cycle.cause !== null && plan.length > 0) this.#explainLater(cycle.cause);
      for (const step of plan) {
        // The user may have pinned the server that has just failed.
        if (this.#mode() === 'manual' && step.url !== this.#data.selectedServer) continue;
        if (await this.#attempt(epoch, step, allowPrompt, cycle)) return;
      }
    } catch (err) {
      if (err !== CANCELLED) await this.#halt(epoch, err);
      return;
    }
    await this.#exhausted(epoch, cycle);
  }

  /**
   * What to try in this cycle, best first. A step is one server together with
   * the ways to use it: the cached enrollment (`cached`), a new one (`renew`).
   *
   *   manual   the pinned server, whatever it answers: it is asked only so that
   *            the reason of its silence is known
   *   auto     the reachable servers by latency, without those in cooldown -
   *            unless that leaves none, in which case cooldowns are ignored
   *            (the client is never idle with something untried). After them,
   *            as a last resort, servers that did not answer the probe but for
   *            which an enrollment is cached: their tunnel may still work when
   *            only the HTTPS side is blocked. Those respect their cooldown.
   *
   * The server the connection broke on (#keep) comes before all others while
   * its API answers - there is an excellent chance that a restart or a new
   * enrollment is all it needs. When it is silent and others are not, it is
   * passed over. When nobody answers, this machine's network is the likely
   * cause, and it stays the one to try.
   */
  async #plan(epoch, cycle) {
    const known = this.#known();
    const manual = this.#mode(known) === 'manual';
    const { selectedServer } = this.#data;
    const keep = known.includes(this.#keep) && (!manual || this.#keep === selectedServer) ? this.#keep : null;
    if (manual && keep === null) {
      await this.#survey(epoch, cycle, { only: [selectedServer], patient: false });
      return [{ url: selectedServer, confirmMs: CONFIRM_TIMEOUT_MS, cached: true, renew: true }];
    }

    const cooling = new Set(known.filter((url) => this.#cooldowns.active(url)));
    const results = await this.#survey(epoch, cycle, { only: manual ? [selectedServer] : null });
    const reachable = rankByLatency(results).map((result) => result.url);
    if (reachable.length > 0) cycle.online = true;
    const lastResort = [];
    for (const result of results) {
      if (result.ok) continue;
      const error = describeError(result.error);
      this.#log(`server ${result.url} did not answer the probe (${error.code})`);
      this.#fail(cycle, result.url, error);
      if (!cooling.has(result.url) && this.#enrollment(result.url) !== null) lastResort.push(result.url);
    }
    const rested = reachable.filter((url) => url !== keep && !cooling.has(url));
    const others = rested.length > 0 ? rested : reachable.filter((url) => url !== keep);
    const steps = others.map((url) => ({ url, confirmMs: CONFIRM_TIMEOUT_MS, cached: true, renew: true }));
    const spare = lastResort.map((url) => ({ url, confirmMs: CONFIRM_TIMEOUT_MS, cached: true, renew: false }));
    if (keep === null) return [...steps, ...spare];

    const answers = reachable.includes(keep);
    // A server that was still sending to this device has not forgotten it, so
    // with somewhere else to go no time is lost on enrolling again.
    const remembered = steps.length > 0 && cycle.suspect === keep && this.#watch.sending();
    const again = { url: keep, confirmMs: RECOVER_CONFIRM_MS, cached: cycle.tried !== keep, renew: answers && !remembered };
    const elsewhere = spare.filter((step) => step.url !== keep);
    if (steps.length > 0) {
      if (!answers) return [...steps, ...spare.filter((step) => step.url !== cycle.tried)];
      if (cycle.suspect !== keep || !this.#revivals.active(keep)) return [again, ...steps, ...elsewhere];
      this.#log(`server ${keep} fell silent again right after a restart, moving on`);
      this.#fail(cycle, keep, describeError(new LinkError()));
      return [...steps, ...elsewhere];
    }
    const stay = again.cached || again.renew ? [again] : [];
    return cycle.online || this.#failedCycles >= HOLD_CYCLES ? [...stay, ...elsewhere] : stay;
  }

  /**
   * The probe a cycle begins with. When no server answers it, cycle.cause says
   * why, as far as that can be found out.
   *
   * @param {object} options
   * @param {string[]|null} options.only
   * @param {boolean} [options.patient]  wait for the servers in any case; false = no longer than it takes to
   *                                     hear that the internet works (and resolve with what there is, nothing)
   */
  async #survey(epoch, cycle, { only, patient = true }) {
    let heard = false;
    let over = false;
    let timer = null;
    const onResult = (result) => {
      if (result.ok || !describeError(result.error).silent) heard = true;
      return !over;
    };
    const early = new Promise((resolve) => {
      timer = setTimeout(() => {
        if (epoch === this.#epoch && !heard && this.#hasNetwork()) resolve(this.#askSites());
      }, SITES_AFTER_MS);
    });
    let results;
    try {
      results = await this.#during(epoch, 'servers', () => {
        const probing = this.#probeAll(epoch, only, onResult);
        return patient ? probing : Promise.race([probing, early.then((finding) => (finding === 'internet' ? [] : probing))]);
      });
      this.#check(epoch);
    } finally {
      clearTimeout(timer);
      over = true;
    }
    if (results.length > 0 && !heard) cycle.cause = await this.#findCause(epoch);
    return results;
  }

  /**
   * Note that a server failed (its first failure in a cycle counts). It is put
   * aside for a while only when this cycle has shown that the network works:
   * without one every server looks dead, and none of them is to blame.
   */
  #fail(cycle, url, error) {
    if (cycle.failures.has(url)) return;
    cycle.failures.set(url, error);
    if (!cycle.online) {
      const now = Date.now();
      this.#probes.set(url, { name: null, location: null, ...this.#probes.get(url), ok: false, at: now, latencyMs: null, latencyAt: now });
      return;
    }
    // A server that named its own pause (429 Retry-After) gets exactly that.
    this.#cooldowns.fail(url, error.code === 'rate_limited' ? error.retryAfterMs : null);
    if (url === this.#keep) this.#keep = null;
  }

  /** Try one server; resolves true when connected. A server-specific failure is recorded, not thrown. */
  async #attempt(epoch, step, allowPrompt, cycle) {
    const { url } = step;
    let st;
    try {
      this.#log(`trying server ${url}`);
      st = await this.#tryServer(epoch, step, allowPrompt, cycle);
    } catch (err) {
      // Not about this server: the flow was superseded, or the OS part needs
      // the user (a prompt, a missing component). Other servers would not help.
      if (err === CANCELLED || (err instanceof DriverError && !err.retryable)) throw err;
      const error = describeError(err);
      if (error.code === UNKNOWN.code) this.#log('unexpected failure', err);
      this.#log(`server ${url} failed (${error.code})`);
      // The server used first gets its probe before it is judged.
      if (cycle.tried !== url || step.renew) this.#fail(cycle, url, error);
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
    this.#keep = null;
    this.#cooldowns.succeed(url);
    this.#connectedSince = Date.now();
    this.#liveAt = Date.now();
    this.#linkedAt = this.#liveAt;
    this.#offlineSince = null;
    const { server, awg } = this.#enrollment(url);
    this.#watch.start(st, { keepaliveSeconds: server.persistentKeepalive, padding: awg.s4 });
    this.#set({ status: 'connected', error: null });
    // Whether the DNS server answers now decides what its silence means later.
    void this.#poke();
    this.#schedulePoll(epoch);
    return true;
  }

  /**
   * Bring the tunnel up on one server and wait for its first handshake.
   * Uses the cached enrollment when there is one; if the server then stays
   * silent it may have dropped this peer, so the device enrolls once more and
   * tries again. Resolves the tunnel's status; throws when the server cannot
   * be used.
   */
  async #tryServer(epoch, { url, confirmMs, cached, renew }, allowPrompt, cycle) {
    const options = { interactive: allowPrompt };
    const privateKey = this.#identity();
    this.#activeUrl = url;
    this.#emit();

    const start = async () => {
      // A question that is still on its way would end up in the tunnel, and its answer mean nothing.
      this.#sites?.stop.abort();
      await this.#install(epoch, url, privateKey, allowPrompt);
      await this.#drive(epoch, () => this.#driver.up(options));
      return this.#during(epoch, 'handshake', () => this.#confirm(epoch, confirmMs));
    };
    const enrolled = this.#enrollment(url) !== null;
    if (enrolled && cached) {
      const st = await start();
      if (st !== null) {
        if (cycle.suspect === url) this.#noteRevival(url);
        return st;
      }
      if (!renew) throw new LinkError();
      // The tunnel goes down first so that the request is not routed into it.
      await this.#drive(epoch, () => this.#driver.down(options));
    }
    try {
      await this.#during(epoch, 'key', () => this.#enroll(epoch, url, privateKey));
    } catch (err) {
      if (err !== CANCELLED && Number.isInteger(err?.status)) cycle.online = true;
      // 401: the enroll key no longer opens this server. The peer it issued
      // earlier may well still be valid, so the cached config is kept for the
      // next attempt; the trouble is the connection, not the key.
      if (!enrolled || err?.status !== 401) throw err;
      this.#log(`server ${url} refused a new enrollment (${err.code}); keeping the cached one`);
      throw new LinkError();
    }
    cycle.online = true;
    const st = await start();
    if (st === null) throw new LinkError();
    return st;
  }

  /**
   * A tunnel judged dead came back by a mere restart, so the server was alive.
   * That may help once (a path that was cut for one flow only), but restarting
   * over and over is no cure: the next time has to wait, see #poll and #plan.
   */
  #noteRevival(url) {
    const previous = this.#revivals.failedAt(url);
    if (previous !== null && Date.now() - previous > REVIVAL_FORGET_MS) this.#revivals.succeed(url);
    this.#revivals.fail(url);
  }

  /** Every server failed: report it and, where that can help, repeat the cycle later. */
  async #exhausted(epoch, cycle) {
    const { failures, online } = cycle;
    const errors = [...failures.values()];
    this.#activeUrl = null;
    this.#resetSession();
    let cause = null;
    try {
      if (!online && errors.length > 0 && errors.every((error) => error.silent)) cause = await this.#findCause(epoch);
    } catch (err) {
      if (err === CANCELLED) return;
      throw err;
    }
    const [only = UNKNOWN] = errors;
    // One server (or one shared reason that needs the user, such as a rejected
    // invite key) is reported as what it is; anything else as "all down".
    const same = errors.every((error) => error.code === only.code);
    const error = cause ?? (errors.length <= 1 || (same && !only.retryable) ? only : ALL_DOWN);
    // Not a single valid certificate where one was accepted moments ago is what
    // a Wi-Fi login page looks like: that passes, so the client keeps trying.
    const loginPage = error.code === 'tls' && !online && this.#keep !== null;
    const retrying = this.#wantUp && (error.retryable || loginPage);
    this.#set({ status: 'error', error: { code: error.code, message: error.message, retrying } });
    if (!retrying) return;
    // When every server asked for a pause, the shortest of them is honoured.
    const asked = errors.every((e) => e.retryAfterMs !== null) ? Math.min(...errors.map((e) => e.retryAfterMs)) : 0;
    this.#scheduleRetry(Math.min(asked, RETRY_AFTER_MAX_MS));
  }

  /**
   * No server was heard from at all: is it this machine's network? Resolves
   * OFFLINE or a WHITELIST, or null when it is neither or cannot be told.
   * Called with the tunnel down.
   */
  async #findCause(epoch) {
    if (!this.#hasNetwork()) return OFFLINE;
    const finding = await this.#askSites();
    this.#check(epoch);
    if (finding === 'offline') return OFFLINE;
    if (finding === 'whitelist') return this.#networkType() === 'cellular' ? WHITELIST_MOBILE : WHITELIST;
    return null;
  }

  /**
   * What diagnose.js finds. Within a minute the last finding stands; null when
   * that was on another network, or was called off.
   */
  #askSites() {
    if (this.#sites === null || Math.abs(Date.now() - this.#sites.at) >= SITES_EVERY_MS) {
      const stop = new AbortController();
      const finding = new Promise((resolve) => {
        stop.signal.addEventListener('abort', () => resolve(null));
        void this.#checkSites({ signal: stop.signal }).then(resolve);
      });
      this.#sites = { at: Date.now(), finding, stop };
    }
    return this.#sites.finding;
  }

  /**
   * The probe found no server, and this is why. A network can block the web
   * ports of the servers and let a tunnel through all the same, so the attempts
   * go on as if nothing had been found out; if they lead to nothing within a few
   * seconds, the user reads the reason while they go on.
   */
  #explainLater({ code, message }) {
    const timer = setTimeout(() => {
      this.#set({ status: 'error', error: { code, message, retrying: true } });
      this.#explanation = { timer, shown: true };
    }, EXPLAIN_AFTER_MS);
    this.#explanation = { timer, shown: false };
  }

  #dropExplanation() {
    clearTimeout(this.#explanation?.timer);
    this.#explanation = null;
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
    this.#keep = null;
    this.#holding = false;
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
    const text = renderConfig({ privateKey, enrollment: this.#enrollment(url), dns: this.#resolvers(url) });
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

  /** Wait until the peer demonstrably answers. Resolves the tunnel's status then, null on timeout. */
  async #confirm(epoch, timeoutMs) {
    let deadline = Date.now() + timeoutMs;
    for (let round = 0; ; round += 1) {
      const st = await this.#drive(epoch, () => this.#driver.status({ fresh: true }));
      this.#absorb(st);
      const linked = st.handshakeKnown
        ? st.lastHandshake !== null && Date.now() - st.lastHandshake < STALE_MS
        : st.rx > 0;
      if (st.running && linked) return st;
      if (Date.now() >= deadline) return null;
      // The engine handshakes only when there is something to send, and one
      // datagram sent before the routes are in place is lost for good.
      if (round % 3 === 0) void this.#poke();
      if (round === 0 && !st.handshakeKnown) this.#askThroughTunnel();
      const wakeAt = Date.now() + CONFIRM_STEP_MS;
      await this.#sleep(epoch, CONFIRM_STEP_MS);
      const asleep = Date.now() - wakeAt;
      if (asleep > SLEEP_GAP_MS) deadline += asleep;
    }
  }

  /** Look at the running tunnel once and act on what is seen; schedules the next look. */
  async #poll(epoch) {
    const startedAt = Date.now();
    if (Math.abs(startedAt - this.#pollDueAt) > SLEEP_GAP_MS) this.#wokeUp();
    const online = this.#checkNetwork();
    let st;
    let verdict;
    try {
      const due = this.#watch.due();
      st = await this.#drive(epoch, () => this.#driver.status({ fresh: due }));
      if (Math.abs(Date.now() - startedAt) > READING_MAX_MS) this.#wokeUp();
      if (st.running) {
        this.#absorb(st);
        verdict = this.#watch.observe(st, due);
        if (verdict === 'suspect') verdict = online ? await this.#beginTrial(epoch) : 'quiet';
        if (verdict === 'hearsay') this.#insist();
      }
    } catch (err) {
      if (err === CANCELLED) return;
      this.#log('status poll failed', err);
      this.#schedulePoll(epoch);
      return;
    }

    if (!st.running) {
      // Something else took the tunnel down; that says nothing about the server.
      this.#log('tunnel is down, reconnecting');
      this.#epoch += 1;
      await this.#establish({ allowPrompt: false, first: this.#activeUrl, restart: true });
      return;
    }

    const now = Date.now();
    if (st.handshakeKnown && st.lastHandshake !== null) this.#liveAt = Math.max(this.#liveAt, st.lastHandshake);
    if (verdict === 'alive') {
      this.#liveAt = now;
      if (this.#holding) {
        this.#log('the connection is back');
        this.#holding = false;
        this.#connectedSince = now;
        this.#set({ status: 'connected' });
      }
    }
    const gone = !online && now - this.#offlineSince >= SILENCE_MS && this.#watch.silence() >= SILENCE_MS;
    const stale = now - this.#liveAt > STALE_MS;
    if (gone || verdict === 'offline') {
      this.#hold('this machine has no network, waiting for it');
      // An engine that cannot send although there is a network gets its restart in the end.
      if (gone || !stale) {
        this.#schedulePoll(epoch);
        return;
      }
    }
    const fleeting = this.#liveAt - this.#linkedAt < FLEETING_MS;
    if (!fleeting) this.#fleeting = 0;
    if (verdict === 'dead' && !stale && (this.#goingRound() || (this.#revivals.active(this.#activeUrl) && !this.#hasAlternative()))) {
      this.#hold('silent again soon after a restart, giving it some time');
      verdict = 'quiet';
    }
    if ((verdict !== 'dead' && !stale) || !online) {
      this.#schedulePoll(epoch);
      return;
    }
    this.#log(verdict === 'dead' ? 'nothing comes back through the tunnel, reconnecting' : 'link is stale, reconnecting');
    if (fleeting) this.#fleeting += 1;
    this.#epoch += 1;
    await this.#establish({ allowPrompt: false, suspect: this.#activeUrl });
  }

  /** Nothing has come back for a while: send one packet and give the server time to answer. */
  async #beginTrial(epoch) {
    const base = await this.#drive(epoch, () => this.#driver.status({ fresh: true }));
    if (!base.running) return 'quiet'; // the next poll deals with it
    const trial = this.#watch.open(base);
    if (trial === null) return 'alive';
    this.#insisted = 0;
    void this.#poke().then((sent) => { trial.sent = sent; });
    // Without the engine's counters only answers from inside the tunnel are
    // seen, so the server itself is asked for one as well.
    if (base.peerRx === null || this.#resolvers(this.#activeUrl).length === 0) this.#askThroughTunnel();
    return 'quiet';
  }

  /** Data comes in, but the poke was not answered as it used to be: ask every possible witness. */
  #insist() {
    this.#insisted += 1;
    void this.#poke(this.#insisted);
    if (this.#insisted % 3 === 1) this.#askThroughTunnel();
  }

  /** Wait with the tunnel up, on the same server; the polls go on and notice when it works again. */
  #hold(reason) {
    if (this.#holding) return;
    this.#log(reason);
    this.#holding = true;
    this.#connectedSince = null;
    this.#set({ status: 'connecting' });
  }

  /** Is there a network? Notes since when there is none, and reacts to its return. */
  #checkNetwork() {
    if (!this.#hasNetwork()) {
      this.#offlineSince ??= Date.now();
      return false;
    }
    if (this.#offlineSince !== null) {
      this.#offlineSince = null;
      if (this.#watch.kick()) this.#extendLife();
    }
    return true;
  }

  /** The time the machine was suspended was not silence: judge the connection from here. */
  #wokeUp() {
    this.#log('the machine was asleep, checking the connection');
    this.#watch.slept();
    this.#extendLife();
  }

  /** A server that is known to answer and is not being left alone, other than the one in use. */
  #hasAlternative() {
    const known = this.#known();
    return this.#mode(known) === 'auto'
      && known.some((url) => url !== this.#activeUrl && this.#probes.get(url)?.ok === true && !this.#cooldowns.active(url));
  }

  /** Has nothing but useless connections been made lately, the last one moments ago? The pauses are those of #revivals. */
  #goingRound() {
    const excess = this.#fleeting - FLEETING_ROUNDS * this.#known().length;
    return excess >= 0 && Date.now() - this.#linkedAt < Math.min(STALE_MS, REVIVAL_BASE_MS * 2 ** excess);
  }

  /** After a wake-up or a network change the safety net leaves time for a proper check. */
  #extendLife() {
    const now = Date.now();
    this.#liveAt = Math.min(now, Math.max(this.#liveAt, now - STALE_MS + KICK_GRACE_MS));
  }

  /**
   * Probe servers, remember what they said and - in a round of all of them -
   * learn those they advertise. onResult hears of every result first and may
   * refuse it by returning false.
   */
  async #probeAll(epoch, only = null, onResult = () => true) {
    const startedIn = this.#epoch;
    const status = this.#status;
    const options = {
      fetchInfo: (url) => this.#client(url, { retries: 0, timeoutMs: PROBE_TIMEOUT_MS }).info(),
      ping: (url, onSample) => this.#measure(url, onSample),
      // A connection that a starting or stopping tunnel cut off says nothing about the server.
      onResult: (result) => {
        const undisturbed = this.#epoch === startedIn && (epoch !== null || this.#status === status);
        if (onResult(result) && (result.ok || undisturbed)) this.#note(result);
      },
    };
    const before = only ?? this.#known();
    let results = await probeServers({ urls: before, ...options });
    if (epoch !== null) this.#check(epoch);
    if (only === null) {
      this.#learn(results);
      // Servers heard of for the first time are measured in the same round.
      const added = this.#known().filter((url) => !before.includes(url));
      if (added.length > 0) {
        results = results.concat(await probeServers({ urls: added, ...options }));
        if (epoch !== null) this.#check(epoch);
      }
    }
    const known = this.#known();
    return results.filter((result) => known.includes(result.url));
  }

  /** Remember what a probe found and show it. */
  #note({ url, ok, latencyMs, info }) {
    if (!this.#known().includes(url)) return;
    const previous = this.#probes.get(url);
    // A server that answers but could not be measured keeps its last figure, and the time of it.
    const kept = ok && latencyMs === null;
    this.#probes.set(url, {
      ok,
      at: Date.now(),
      latencyMs: kept ? previous?.latencyMs ?? null : latencyMs,
      latencyAt: kept ? previous?.latencyAt ?? null : Date.now(),
      name: info?.name ?? previous?.name ?? null,
      location: info?.location ?? previous?.location ?? null,
    });
    if (ok) this.#log(`server ${url} answers, round trip ${latencyMs ?? '?'} ms`);
    this.#emit();
  }

  /** The round trip to a server: that of the live ping for the one in use, for others the direct way if it is open. */
  async #measure(url, onSample) {
    if (this.#status !== 'connected' || url !== this.#activeUrl) {
      const avoid = Object.keys(this.#data.enrollments).flatMap((enrolled) => this.#tunnelAddresses(enrolled));
      await this.#pingServer({ url, avoid, onSample });
      return;
    }
    let best = Infinity;
    for (let i = 0; i < ping.SAMPLES && this.#status === 'connected' && url === this.#activeUrl; i += 1) {
      best = Math.min(best, (await this.#pingOnce()) ?? Infinity);
      if (best < Infinity) onSample(best);
    }
  }

  /** One round trip through the tunnel that is up now, or null. */
  #pingOnce() {
    const [target] = this.#resolvers(this.#activeUrl);
    if (target === undefined) return Promise.resolve(null);
    return this.#pingTunnel({ target, tunnelAddresses: this.#tunnelAddresses() }).catch(() => null);
  }

  /** Start or stop the live ping, as the status and the window ask for. */
  #tendPing() {
    const wanted = this.#visible && this.#status === 'connected';
    if (wanted === (this.#pingRun !== null)) return;
    clearTimeout(this.#pingTimer);
    this.#ping = { ms: null, at: null };
    this.#pingRun = wanted ? Symbol('ping') : null;
    if (wanted) void this.#livePing(this.#pingRun);
  }

  /** Take one sample, report it (null = no answer), and come back for the next. */
  async #livePing(run) {
    const startedAt = Date.now();
    const ms = await this.#pingOnce();
    if (run !== this.#pingRun) return;
    this.#ping = { ms, at: Date.now() };
    this.#pingTimer = setTimeout(() => void this.#livePing(run), Math.max(0, startedAt + PING_EVERY_MS - Date.now()));
    this.#emit();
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

  /**
   * Send one small packet through the tunnel. Resolves whether it went in; an
   * answer is reported to the watch.
   * @param {number} [turn]  which of the DNS servers to begin with
   */
  #poke(turn = 0) {
    const resolvers = this.#resolvers(this.#activeUrl);
    const first = turn % Math.max(1, resolvers.length);
    const targets = [...resolvers.slice(first), ...resolvers.slice(0, first)];
    return this.#pokeTunnel({ targets, tunnelAddresses: this.#tunnelAddresses(), onAnswer: this.#witness() }).catch(() => false);
  }

  /** Ask the server's API through the tunnel, where any HTTP answer is proof. */
  #askThroughTunnel() {
    const onAnswer = this.#witness();
    this.#client(this.#activeUrl, { retries: 0, timeoutMs: 5000, from: this.#tunnelAddresses() }).info()
      .then(onAnswer, (err) => { if (Number.isInteger(err?.status)) onAnswer(); });
  }

  /**
   * The DNS servers in the tunnel's config. Nobody else can be asked on port 53
   * under a full tunnel on Windows: the engine's firewall rules admit only them.
   */
  #resolvers(url) {
    return this.#data.adblock ? AD_BLOCK_DNS : this.#enrollment(url).peer.dns;
  }

  /** This device's addresses inside the tunnel to a server, by default the one that is up now. */
  #tunnelAddresses(url = this.#activeUrl) {
    const { peer } = this.#enrollment(url);
    return [peer.address, peer.address6].filter(Boolean).map((cidr) => cidr.split('/')[0]);
  }

  /** What to call when somebody answers through the tunnel that is up now. */
  #witness() {
    const epoch = this.#epoch;
    return () => { if (epoch === this.#epoch) this.#watch.answered(); };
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
      location: probed?.location ?? enrolled?.location ?? this.#build.serverLocations?.[url] ?? null,
      latencyMs: probed?.latencyMs ?? null,
      latencyAt: probed?.latencyAt ?? null,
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

  /**
   * Queue a driver call; it is dropped if the flow was superseded in the
   * meantime. If that happens while the call runs, its outcome is not for the
   * flow to act on any more: the user may have disconnected.
   */
  #drive(epoch, fn) {
    return this.#exclusive(async () => {
      this.#check(epoch);
      try {
        return await fn();
      } finally {
        this.#check(epoch);
      }
    });
  }

  #exclusive(fn) {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** Run one part of an attempt under the name the UI has for it. */
  async #during(epoch, step, work) {
    this.#step = step;
    this.#emit();
    try {
      return await work();
    } finally {
      // Otherwise it is the step of the flow that has taken over.
      if (epoch === this.#epoch) {
        this.#step = null;
        this.#emit();
      }
    }
  }

  #sleep(epoch, ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); }).then(() => this.#check(epoch));
  }

  #schedulePoll(epoch) {
    // A trial that ends sooner is looked at on time.
    const delay = Math.min(POLL_MS, this.#watch.dueIn() ?? POLL_MS);
    this.#pollDueAt = Date.now() + delay;
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = null;
      void this.#poll(epoch);
    }, delay);
  }

  /** What the flow before leaves behind. */
  #clearTimers() {
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#pollTimer);
    this.#retryTimer = null;
    this.#pollTimer = null;
    this.#dropExplanation();
    this.#step = null;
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
    if (patch.status !== undefined) {
      this.#status = patch.status;
      this.#dropExplanation();
    }
    if (patch.error !== undefined) this.#error = patch.error;
    this.#tendPing();
    this.#emit();
  }

  #emit() {
    const state = this.getState();
    for (const listener of this.#listeners) listener(state);
  }
}

module.exports = { Controller };
