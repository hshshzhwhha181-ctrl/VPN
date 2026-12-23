/*
 * Strekoza VPN - UI <-> native bridge. Plain script, ES2017 max.
 *
 * Creates window.VPN on top of one of three back ends:
 *   1. Electron   window.strekozaNative = { platform, invoke(method, payload), onState(cb) }
 *   2. Android    window.StrekozaAndroid (JavascriptInterface); native pushes state by
 *                 calling window.__strekozaOnState(state)
 *   3. Demo       built-in simulation, used when neither is present (any browser)
 *
 * window.VPN = {
 *   platform: 'desktop' | 'android' | 'demo',
 *   getState() -> Promise<State>, connect(), disconnect(), setAutoConnect(enabled),
 *   setServer(urlOrInvite)   // parses invite forms, rejects with a Russian message
 *   selectServer(urlOrNull)  // pin one known server; null = automatic choice
 *   testServers()            // measure the ping of every known server, in any state
 *   refreshServers()         // the older form of the same request
 *   setAdblock(enabled), setHoldOnBreak(enabled)
 *   requestDirect() -> Promise<{   // what can go past the VPN ('direct')
 *     groups: [{ id: 'banks' | 'markets' | 'max', services: [{ name, domains }] }],
 *     apps: [{ id, label, group: 'banks' | 'markets' | 'max' | 'services' | null, selected }] }>
 *                            // domains: only what gets past the VPN on this device. A set that
 *                            // is off may come without any
 *   setDirect({ enabled, groups: { banks, markets, max }, apps: { id: boolean }, own: [domains] })
 *                            // apps: only those that differ from what their group says
 *   addTile(), bypassWhitelist()
 *   pause(minutes)           // off for 1..60 minutes, then on again by itself ('pause')
 *   openVpnSettings()        // the system's list of VPN apps (feature 'alwaysOn')
 *   copyReport()             // what a developer needs, to the clipboard ('report')
 *   openExternal(url), haptic('tap' | 'on' | 'error')   // a short knock, where the device can
 *   subscribe(callback(state)) -> unsubscribe,
 *   parseInvite(text) -> { url, enrollKey }   // throws Error with .code 'invalid_invite'
 * }
 * Every State handed to the UI is normalised: all fields present, unknown
 * values replaced by safe defaults, so rendering never meets undefined.
 *
 * State additions of bridge v2 (several servers with automatic failover):
 *   servers: [{ url, name, location, latencyMs: number | null,
 *               status: 'active' | 'available' | 'down' | 'unknown' }]   ([] in setup)
 *   serverMode: 'auto' | 'manual'
 *   error.retrying: boolean   (true = the client retries by itself)
 * A native that does not send them yet gets one entry derived from State.server,
 * mode 'auto' and retrying false.
 *
 * State additions of bridge v3 (app 1.1):
 *   pingMs: number | null, pingAt: epoch ms | null   the live ping through the
 *                        tunnel, only while connected; a new pingAt = a new sample,
 *                        with pingMs null when that sample got no answer
 *   testing: boolean     a ping test of all servers is running
 *   features: subset of ['adblock', 'direct', 'tile', 'alwaysOn', 'report', 'hold',
 *                        'pause']; the page hides the rest
 *   pausedUntil: epoch ms | null   disconnected until then, on again by itself
 *   weak: 'offline' | 'servers' | null   only while connected: the tunnel is kept, but the
 *                        phone has no network at all, or no server answers just now
 *   holdOnBreak: boolean an interrupted connection keeps the other apps offline
 *   tunnelUp: boolean | null   a tunnel is up, working or not: all traffic goes into it;
 *                        null = the client does not say
 *   adblock: boolean
 *   direct: { enabled, groups: { banks, markets, max }, own: [domains],
 *             apps, sites: how many of them really go past the VPN,
 *             blocked: the system lets nothing past the VPN } | null
 *   bypassRoute: boolean a way around a white list exists
 *   networkType: 'wifi' | 'cellular' | 'other' | null
 *   step: 'servers' | 'key' | 'handshake' | null     the real step while connecting
 *   servers[].latencyAt: epoch ms | null   when latencyMs was measured, or when the
 *                        server last failed to answer. A figure that is kept because
 *                        the server cannot be measured now keeps its old time.
 *   error.code may be 'whitelist' or 'offline'
 *
 * Native calls: Electron invoke('selectServer', { url: string | null }),
 * invoke('testServers'), invoke('refreshServers'), invoke('setAdblock', { enabled });
 * Android StrekozaAndroid.selectServer(url) with "" for automatic, testServers(),
 * refreshServers(), setAdblock(enabled), setDirect(json), addTile(), pause(minutes),
 * openVpnSettings(), copyReport(), haptic(kind) and requestDirect(), which is answered by
 * a call of window.__strekozaOnDirect({ groups, apps }). A native without testServers gets
 * refreshServers.
 * Android hardware Back: native evaluates window.__strekozaOnBack(), which the
 * page (app.js) defines; true means the page handled it.
 *
 * Demo query overrides:
 *   ?state=connected|connecting|disconnected|error|setup|permission
 *                        pins the initial state (no autoplay)
 *   ?error=all_servers_down|update_required|whitelist|offline, ?retrying=1
 *                        with ?state=error
 *   ?pause=1...60        with ?state=disconnected: a pause of so many minutes
 *   ?weak=offline|servers   while connected: the tunnel is held without a network, or
 *                        without an answer
 *   ?autoplay=0          disables the automatic connect
 *   ?servers=1...10      size of the demo fleet (default 3)
 *   ?demo=failover       about 4 s after connecting the active server stops
 *                        answering and the demo walks through the failover
 *   ?demo=whitelist      the mobile operator lets only chosen sites through; the
 *                        demo tries again every few seconds, as the clients do, and
 *                        connects when the limit is lifted after 30 s
 *   ?direct=0            the other servers cannot be measured while connected, as on
 *                        a computer whose whole traffic goes into the tunnel
 *   ?bypass=1            a way around the white list exists (bypassRoute)
 *   ?blocked=1           the system lets nothing past the VPN (direct.blocked)
 *   ?network=wifi|cellular|other, ?features=adblock,direct,...
 *   (?sheet=... is read by app.js: opens a sheet at load)
 *
 * In Node the file exports { parseInvite, normalizeState, normalizeDirectList } for
 * unit tests.
 */
(function (global) {
  'use strict';

  var STATUSES = ['setup', 'permission', 'disconnected', 'connecting', 'connected', 'disconnecting', 'error'];
  var PLATFORMS = ['android', 'windows', 'linux', 'macos', 'demo'];
  var SERVER_STATUSES = ['active', 'available', 'down', 'unknown'];
  var FEATURES = ['adblock', 'direct', 'tile', 'alwaysOn', 'report', 'hold', 'pause'];
  var NETWORK_TYPES = ['wifi', 'cellular', 'other'];
  var STEPS = ['servers', 'key', 'handshake'];
  var WEAK = ['offline', 'servers'];
  var MAX_SERVERS = 16;
  var DIRECT_GROUPS = ['banks', 'markets', 'max'];
  var MAX_APPS = 2000;
  var MAX_SERVICES = 2000;       // in one group
  var MAX_OWN = 100;             // more than the page lets anybody add
  var DIRECT_TIMEOUT_MS = 15000;
  var DEFAULT_ERROR_MESSAGE = 'Не удалось подключиться.';
  // Used when a native reports one of these codes without its own text
  var ERROR_MESSAGES = {
    all_servers_down: 'Ни один сервер не отвечает. Проверьте интернет.',
    update_required: 'Сервер обновился. Обновите приложение, чтобы подключиться.',
    offline: 'Нет интернета. Проверьте Wi-Fi или мобильную сеть.',
    whitelist: 'Сеть пропускает только избранные сайты. Наши серверы недоступны.'
  };
  // The operator is named only when the native says that the network is a mobile one
  var WHITELIST_MOBILE_MESSAGE = 'Мобильный оператор сейчас пропускает только избранные российские сайты. Наши серверы недоступны.';
  var BRIDGE_ERROR_MESSAGE = 'Приложение не сообщило своё состояние. Перезапустите его.';

  /* ---- State normalisation ----------------------------------------------- */

  function text(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  function count(value) {
    return typeof value === 'number' && isFinite(value) && value > 0 ? value : 0;
  }

  function stamp(value) {
    return typeof value === 'number' && isFinite(value) && value > 0 ? value : null;
  }

  function latency(value) {
    return typeof value === 'number' && isFinite(value) && value >= 0 ? Math.round(value) : null;
  }

  function oneOf(list, value) {
    return list.indexOf(value) !== -1 ? value : null;
  }

  function normalizeError(raw, status, networkType) {
    if (raw && typeof raw === 'object') {
      var code = text(raw.code) || 'unknown';
      var fallback = ERROR_MESSAGES.hasOwnProperty(code) ? ERROR_MESSAGES[code] : DEFAULT_ERROR_MESSAGE;
      if (code === 'whitelist' && networkType === 'cellular') {
        fallback = WHITELIST_MOBILE_MESSAGE;
      }
      // retrying must be stated by the native; anything else means "will not retry"
      return { code: code, message: text(raw.message) || fallback, retrying: raw.retrying === true };
    }
    if (text(raw)) {
      return { code: 'unknown', message: text(raw), retrying: false };
    }
    return status === 'error' ? { code: 'unknown', message: DEFAULT_ERROR_MESSAGE, retrying: false } : null;
  }

  // server: the already normalised State.server
  function normalizeServers(raw, server, status) {
    if (status === 'setup') {
      return [];
    }
    if (!Array.isArray(raw)) {
      // A native that does not report its fleet yet: the one server it uses
      if (!server.url) {
        return [];
      }
      return [{
        url: server.url,
        name: server.name,
        location: server.location,
        latencyMs: null,
        latencyAt: null,
        status: status === 'connected' || status === 'connecting' ? 'active' : 'unknown'
      }];
    }
    var seen = {};
    var hasActive = false;
    var out = [];
    raw.forEach(function (item) {
      var url = item && typeof item === 'object' ? text(item.url) : null;
      if (!url || !/^https?:\/\/\S+$/i.test(url) || seen.hasOwnProperty('u:' + url) || out.length >= MAX_SERVERS) {
        return;
      }
      seen['u:' + url] = true;
      var state = SERVER_STATUSES.indexOf(item.status) !== -1 ? item.status : 'unknown';
      if (state === 'active') {
        // One tunnel: only the first entry can be the active one
        state = hasActive ? 'available' : 'active';
        hasActive = true;
      }
      out.push({ url: url, name: text(item.name), location: text(item.location), latencyMs: latency(item.latencyMs), latencyAt: stamp(item.latencyAt), status: state });
    });
    return out;
  }

  function isDomain(value) {
    return typeof value === 'string' && value.length <= 253 && /^[^\s\/:@.]+(\.[^\s\/:@.]+)+$/.test(value) && !/\.\d+$/.test(value);
  }

  // What goes past the VPN, or null when the native has no such list
  function normalizeDirect(raw) {
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    var groups = {};
    DIRECT_GROUPS.forEach(function (id) {
      groups[id] = !!raw.groups && raw.groups[id] === true;
    });
    return {
      enabled: raw.enabled === true,
      groups: groups,
      apps: Math.floor(count(raw.apps)),
      sites: Math.floor(count(raw.sites)),
      own: Array.isArray(raw.own) ? raw.own.filter(isDomain).slice(0, MAX_OWN) : [],
      blocked: raw.blocked === true
    };
  }

  function normalizeServices(raw) {
    return (Array.isArray(raw) ? raw : []).filter(function (item) {
      return item && typeof item === 'object' && text(item.name);
    }).slice(0, MAX_SERVICES).map(function (item) {
      return { name: text(item.name), domains: Array.isArray(item.domains) ? item.domains.filter(isDomain) : [] };
    });
  }

  function normalizeApps(raw) {
    var seen = {};
    var out = [];
    raw.forEach(function (item) {
      var id = item && typeof item === 'object' ? text(item.id) : null;
      if (!id || !/^[A-Za-z0-9_.]+$/.test(id) || seen.hasOwnProperty('a:' + id) || out.length >= MAX_APPS) {
        return;
      }
      seen['a:' + id] = true;
      out.push({ id: id, label: text(item.label) || id, group: oneOf(DIRECT_GROUPS.concat('services'), item.group), selected: item.selected === true });
    });
    return out;
  }

  // The answer to requestDirect(): an object or the same as JSON text. Every group is
  // there, in the order of the page, if only without services.
  function normalizeDirectList(raw) {
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch (e) {
        raw = null;
      }
    }
    if (!raw || !Array.isArray(raw.groups) || !Array.isArray(raw.apps)) {
      return null;
    }
    return {
      groups: DIRECT_GROUPS.map(function (id) {
        var group = raw.groups.filter(function (item) { return item && item.id === id; })[0];
        return { id: id, services: normalizeServices(group && group.services) };
      }),
      apps: normalizeApps(raw.apps)
    };
  }

  function normalizeState(raw, fallbackPlatform) {
    if (!raw || typeof raw !== 'object') {
      raw = { status: 'error', error: { code: 'bridge_error', message: BRIDGE_ERROR_MESSAGE } };
    }
    var status = STATUSES.indexOf(raw.status) !== -1 ? raw.status : 'disconnected';
    var rawServer = raw.server && typeof raw.server === 'object' ? raw.server : {};
    var server = {
      url: text(rawServer.url),
      name: text(rawServer.name),
      location: text(rawServer.location),
      endpoint: text(rawServer.endpoint)
    };
    var connected = status === 'connected';
    var networkType = oneOf(NETWORK_TYPES, raw.networkType);
    return {
      status: status,
      error: normalizeError(raw.error, status, networkType),
      autoConnect: raw.autoConnect !== false,
      connectedSince: connected ? stamp(raw.connectedSince) : null,
      rxBytes: count(raw.rxBytes),
      txBytes: count(raw.txBytes),
      lastHandshake: stamp(raw.lastHandshake),
      server: server,
      servers: normalizeServers(raw.servers, server, status),
      serverMode: raw.serverMode === 'manual' ? 'manual' : 'auto',
      assignedIp: text(raw.assignedIp),
      pingMs: connected ? latency(raw.pingMs) : null,
      pingAt: connected ? stamp(raw.pingAt) : null,
      weak: connected ? oneOf(WEAK, raw.weak) : null,
      testing: raw.testing === true,
      step: status === 'connecting' ? oneOf(STEPS, raw.step) : null,
      features: Array.isArray(raw.features) ? FEATURES.filter(function (name) { return raw.features.indexOf(name) !== -1; }) : [],
      adblock: raw.adblock === true,
      holdOnBreak: raw.holdOnBreak === true,
      pausedUntil: status === 'disconnected' && raw.pausedUntil > 0 ? Number(raw.pausedUntil) : null,
      tunnelUp: typeof raw.tunnelUp === 'boolean' ? raw.tunnelUp : null,
      direct: normalizeDirect(raw.direct),
      bypassRoute: raw.bypassRoute === true,
      networkType: networkType,
      appVersion: text(raw.appVersion) || '',
      platform: PLATFORMS.indexOf(raw.platform) !== -1 ? raw.platform : (fallbackPlatform || 'linux')
    };
  }

  /* ---- Invite parsing ----------------------------------------------------- */

  function inviteError(message) {
    var error = new Error(message);
    error.code = 'invalid_invite';
    return error;
  }

  function decode(value) {
    try {
      return decodeURIComponent(value);
    } catch (e) {
      return null;
    }
  }

  // "a=1&b=2" -> {a: '1', b: '2'}. A plus sign stays a plus (keys may be base64).
  function parsePairs(query) {
    var out = {};
    query.split('&').forEach(function (pair) {
      if (!pair) {
        return;
      }
      var cut = pair.indexOf('=');
      var name = decode(cut === -1 ? pair : pair.slice(0, cut));
      var value = decode(cut === -1 ? '' : pair.slice(cut + 1));
      if (name !== null && value !== null && !(name in out)) {
        out[name] = value;
      }
    });
    return out;
  }

  function isValidHost(hostname) {
    if (!hostname || hostname.length > 253) {
      return false;
    }
    if (hostname.charAt(0) === '[') {
      return /^\[[0-9a-f:.]+\]$/i.test(hostname); // IPv6 literal, already checked by URL
    }
    if (hostname === 'localhost') {
      return true;
    }
    var labels = hostname.split('.');
    if (labels.length < 2) {
      return false;
    }
    var allNumeric = labels.every(function (label) { return /^\d+$/.test(label); });
    if (allNumeric) {
      return labels.length === 4 && labels.every(function (label) { return Number(label) <= 255; });
    }
    return labels.every(function (label) {
      return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(label);
    }) && !/^\d+$/.test(labels[labels.length - 1]);
  }

  function cleanKey(value) {
    if (!value) {
      return null;
    }
    if (value.length > 256 || /[\u0000-\u0020\u007f]/.test(value)) {
      throw inviteError('Ключ в ссылке повреждён. Скопируйте ссылку целиком.');
    }
    return value;
  }

  /**
   * Accepts "https://host[:port]/#k=KEY", "https://host[:port]", "host[:port]"
   * (https assumed; http:// only when typed explicitly) and
   * "strekoza://connect?server=<urlencoded url>&key=KEY".
   * Returns { url: 'scheme://host[:port]', enrollKey: string | null }.
   */
  function parseInvite(input) {
    var value = String(input === undefined || input === null ? '' : input).trim();
    if (!value) {
      throw inviteError('Вставьте адрес сервера или ссылку-приглашение.');
    }
    if (/\s/.test(value)) {
      throw inviteError('В адресе не должно быть пробелов.');
    }

    var key = null;
    var address = value;

    if (/^strekoza:/i.test(value)) {
      var match = /^strekoza:\/\/connect\/?\?([^#]*)/i.exec(value);
      var params = match ? parsePairs(match[1]) : {};
      if (!params.server) {
        throw inviteError('Ссылка-приглашение неполная. Скопируйте её целиком.');
      }
      address = params.server.trim();
      key = cleanKey(params.key);
    }

    var hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
    var parsed;
    try {
      parsed = new URL(hasScheme ? address : 'https://' + address);
    } catch (e) {
      throw inviteError('Не похоже на адрес сервера. Пример: vpn.example.com');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw inviteError('Адрес должен начинаться с https:// или http://.');
    }
    if (parsed.username || parsed.password) {
      throw inviteError('Уберите логин и пароль из адреса.');
    }
    if (!isValidHost(parsed.hostname)) {
      throw inviteError('Не похоже на адрес сервера. Пример: vpn.example.com');
    }
    if (!key && parsed.hash.length > 1) {
      key = cleanKey(parsePairs(parsed.hash.slice(1)).k);
    }
    return { url: parsed.protocol + '//' + parsed.host, enrollKey: key };
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { parseInvite: parseInvite, normalizeState: normalizeState, normalizeDirectList: normalizeDirectList };
  }
  if (!global) {
    return;
  }

  /* ---- Back ends ------------------------------------------------------------
     A back end is { platform, fallbackPlatform, getState() -> raw | Promise<raw>,
     call(method, payload) -> any | Promise, listen(push(raw)) }.              */

  function desktopPlatform() {
    var ua = (global.navigator && global.navigator.userAgent) || '';
    if (/Windows/i.test(ua)) {
      return 'windows';
    }
    return /Macintosh|Mac OS X/i.test(ua) ? 'macos' : 'linux';
  }

  function createElectronBackend(native) {
    return {
      platform: 'desktop',
      fallbackPlatform: desktopPlatform(),
      getState: function () {
        return native.invoke('getState');
      },
      call: function (method, payload) {
        if (method === 'testServers') {
          // A desktop build from before 1.1 knows only refreshServers
          return native.invoke(method).catch(function () {
            return native.invoke('refreshServers');
          });
        }
        return native.invoke(method, payload);
      },
      listen: function (push) {
        native.onState(push);
      }
    };
  }

  function createAndroidBackend(android) {
    function readState() {
      try {
        return JSON.parse(android.getState());
      } catch (e) {
        return null;
      }
    }
    return {
      platform: 'android',
      fallbackPlatform: 'android',
      getState: readState,
      // JavascriptInterface methods must be invoked on the injected object itself.
      call: function (method, payload) {
        switch (method) {
          case 'connect': return android.connect();
          case 'disconnect': return android.disconnect();
          case 'setAutoConnect': return android.setAutoConnect(!!payload.enabled);
          case 'setServer': return android.setServer(payload.url, payload.enrollKey || '');
          case 'selectServer': return android.selectServer(payload.url || '');   // "" = automatic
          case 'refreshServers': return android.refreshServers();
          case 'testServers':      // an app from before 1.1 knows only refreshServers
            return typeof android.testServers === 'function' ? android.testServers() : android.refreshServers();
          case 'setAdblock': return android.setAdblock(!!payload.enabled);
          case 'setHoldOnBreak': return android.setHoldOnBreak(!!payload.enabled);
          case 'requestDirect': return android.requestDirect();   // answered by __strekozaOnDirect
          case 'setDirect': return android.setDirect(JSON.stringify(payload));
          case 'addTile': return android.addTile();
          case 'pause': return android.pause(payload.minutes);
          case 'openVpnSettings': return android.openVpnSettings();
          case 'copyReport': return android.copyReport();
          case 'bypassWhitelist': return android.bypassWhitelist();
          case 'openExternal': return android.openExternal(payload.url);
          default: throw new Error('Unknown bridge method: ' + method);
        }
      },
      haptic: function (kind) {
        if (typeof android.haptic === 'function') {   // since 1.4
          android.haptic(kind);
        }
      },
      listen: function (push) {
        global.__strekozaOnState = function (state) {
          if (typeof state === 'string') {
            try {
              state = JSON.parse(state);
            } catch (e) {
              state = null;
            }
          }
          push(state);
        };
      }
    };
  }

  function createDemoBackend(query) {
    var CONNECT_MS = 2500;
    var SWITCH_MS = 2000;        // raising the tunnel on the next server
    var RESTART_MS = 1600;       // watchdog: one restart on the same server first
    var DISCONNECT_MS = 600;
    var AUTOPLAY_MS = 1200;
    var TICK_MS = 1000;
    var PING_MS = 2000;
    var PROBE_MS = 900;
    var FAIL_AFTER_MS = 4000;    // ?demo=failover: the active server goes silent
    var LIFT_AFTER_MS = 30000;   // ?demo=whitelist: the operator opens the way again
    var COOLDOWN_MS = 30000;     // stands in for the real 2-minute cooldown
    var RETRY_MS = 5000;
    var NO_SERVER = { url: null, name: null, location: null, endpoint: null };

    // Ping = base +-10%, so the order is stable while the figures move
    var fleet = [
      ['sto', 'Стокгольм', 34], ['fra', 'Франкфурт', 41], ['ams', 'Амстердам', 47], ['hel', 'Хельсинки', 52], ['ber', 'Берлин', 58],
      ['lon', 'Лондон', 66], ['waw', 'Варшава', 74], ['nyc', 'Нью-Йорк', 128], ['lax', 'Лос-Анджелес', 186], ['tyo', 'Токио', 243]
    ].slice(0, Math.min(10, Math.max(1, parseInt(query.servers, 10) || 3))).map(function (row, index) {
      var own = index === 0 && /^https?:$/.test(global.location.protocol);
      return {
        url: own ? global.location.origin : 'https://' + row[0] + '.vpn.example.com',
        name: row[0] + '-1',
        location: row[1],
        endpoint: row[0] + '.vpn.example.com:51820',
        ip: '10.' + (66 + index) + '.0.7',
        base: row[2],
        latency: row[2],
        latencyAt: Date.now(),
        deadUntil: 0             // > 0: does not answer and is in cooldown until then
      };
    });
    // Kinds of services instead of names: the real ones come from the native
    var shops = [
      ['banks', 'Банк для зарплаты', 'zarplata-bank'], ['banks', 'Банк для вкладов', 'vklad-bank'], ['banks', 'Банк для бизнеса', 'dlya-biznesa'],
      ['banks', 'Ипотечный банк', 'ipoteka-bank'], ['banks', 'Карта рассрочки', 'karta-rassrochki'], ['banks', 'Инвестиции', 'investicii'],
      ['banks', 'Электронный кошелёк', 'koshelek'], ['banks', 'Оплата по QR-коду', 'oplata-qr'],
      ['markets', 'Большой маркетплейс', 'vsyo-srazu'], ['markets', 'Объявления', 'obyavleniya'], ['markets', 'Одежда и обувь', 'odezhda-obuv'],
      ['markets', 'Электроника', 'elektronika'], ['markets', 'Товары для дома', 'dlya-doma'], ['markets', 'Детские товары', 'detyam'],
      ['markets', 'Автозапчасти', 'avtozapchasti'], ['markets', 'Аптеки', 'apteki'],
      ['max', 'Max', 'max-messenger']
    ].map(function (row) {
      return { group: row[0], name: row[1], domains: [row[2] + '.example'] };
    });
    var apps = [
      ['demo.bank', 'Банк', 'banks'], ['demo.invest', 'Инвестиции', 'banks'], ['demo.market', 'Маркетплейс', 'markets'], ['demo.ads', 'Объявления', 'markets'],
      ['demo.max', 'Max', 'max'], ['demo.services', 'Госуслуги', 'services'], ['demo.operator', 'Мой оператор', 'services'], ['demo.taxi', 'Такси', 'services'],
      ['demo.browser', 'Браузер', null], ['demo.photos', 'Галерея', null], ['demo.notes', 'Заметки', null], ['demo.camera', 'Камера', null],
      ['demo.music', 'Музыка', null], ['demo.weather', 'Погода', null], ['demo.mail', 'Почта', null], ['demo.messages', 'Сообщения', null]
    ].map(function (row) {
      return { id: row[0], label: row[1], group: row[2], selected: false };
    });

    var push = function () {};
    var phaseTimer = 0;
    var stepTimer = 0;
    var trafficTimer = 0;
    var pingTimer = 0;
    var failTimer = 0;
    var rxRate = 90e3;
    var rxTarget = 90e3;
    var active = fleet[0];       // the server in use or being tried
    var pinned = null;           // manual mode: the chosen fleet entry
    var tried = [];              // servers that failed in the current cycle
    var pauseTimer = 0;
    var failoverArmed = query.demo === 'failover';
    // Why no server can answer: null | 'whitelist' | 'offline'
    var blocked = query.demo === 'whitelist' ? 'whitelist' : null;
    var liftAt = 0;              // ?demo=whitelist: when the limit ends
    var state = {
      status: 'disconnected',
      error: null,
      autoConnect: true,
      connectedSince: null,
      rxBytes: 0,
      txBytes: 0,
      lastHandshake: null,
      server: NO_SERVER,
      servers: [],
      serverMode: 'auto',
      assignedIp: null,
      pingMs: null,
      pingAt: null,
      weak: oneOf(WEAK, query.weak),
      testing: false,
      features: query.features === undefined ? FEATURES : query.features.split(','),
      adblock: false,
      holdOnBreak: false,
      pausedUntil: null,
      direct: null,              // see setDirect
      bypassRoute: query.bypass === '1',
      networkType: oneOf(NETWORK_TYPES, query.network) || 'cellular',
      appVersion: '1.4.1',
      platform: 'demo'
    };

    function snapshot() {
      var live = state.status === 'connecting' || state.status === 'connected';
      state.server = active && state.status !== 'setup' ?
        { url: active.url, name: active.name, location: active.location, endpoint: active.endpoint } : NO_SERVER;
      state.servers = state.status === 'setup' ? [] : fleet.map(function (server) {
        var status = live && server === active ? 'active' :
          server.deadUntil ? 'down' : server.latency === null ? 'unknown' : 'available';
        return { url: server.url, name: server.name, location: server.location, latencyMs: server.latency, latencyAt: server.latencyAt, status: status };
      });
      return state;
    }

    function emit() {
      push(snapshot());
    }

    function stopTimers() {
      global.clearTimeout(phaseTimer);
      global.clearTimeout(stepTimer);
      global.clearTimeout(failTimer);
      global.clearInterval(trafficTimer);
      global.clearInterval(pingTimer);
      state.pingMs = null;
      state.pingAt = null;
    }

    function measure(server) {
      if (query.direct === '0' && state.status === 'connected' && server !== active) {
        return;
      }
      server.latencyAt = Date.now();
      if (server.deadUntil && Date.now() >= server.deadUntil && !blocked) {
        server.deadUntil = 0;    // a cooldown that has run out is lifted
      }
      server.latency = server.deadUntil || blocked ? null : Math.round(server.base * (0.9 + Math.random() * 0.2));
      if (blocked && !server.deadUntil) {
        server.deadUntil = Date.now();
      }
    }

    function probe() {
      fleet.forEach(measure);
    }

    // Fastest server not tried in this cycle. Servers in cooldown are skipped,
    // unless every server is in cooldown: then they are all tried again.
    function nextServer() {
      if (state.serverMode === 'manual' && pinned) {
        return tried.indexOf(pinned) === -1 ? pinned : null;
      }
      var everyoneCooling = fleet.every(function (server) { return server.deadUntil; });
      var pool = fleet.filter(function (server) {
        return tried.indexOf(server) === -1 && (everyoneCooling || !server.deadUntil);
      });
      return pool.sort(function (a, b) {
        return (a.latency === null ? 1e6 : a.latency) - (b.latency === null ? 1e6 : b.latency);
      })[0] || null;
    }

    // Browsing-like traffic: a quiet baseline with occasional download bursts.
    function trafficTick() {
      if (Math.random() < 0.22) {
        rxTarget = Math.random() < 0.3 ? 1.2e6 + Math.random() * 4.5e6 : 25e3 + Math.random() * 260e3;
      }
      rxRate += (rxTarget - rxRate) * 0.45;
      var rx = rxRate * (0.8 + Math.random() * 0.4);
      state.rxBytes += Math.round(rx);
      state.txBytes += Math.round(rx * (0.05 + Math.random() * 0.09) + 900);
      if (Date.now() - state.lastHandshake > 120000) {
        state.lastHandshake = Date.now();
      }
      emit();
    }

    // Now and then a slower answer, as on a real mobile network
    function pingTick() {
      state.pingMs = state.weak ? null : Math.round(active.base * (0.94 + Math.random() * 0.14 + (Math.random() < 0.12 ? 0.3 : 0)));
      state.pingAt = Date.now();
      emit();
    }

    function enterConnected(since, rx, tx) {
      stopTimers();
      tried = [];
      state.status = 'connected';
      state.error = null;
      state.connectedSince = since;
      state.lastHandshake = Date.now();
      state.rxBytes = rx;
      state.txBytes = tx;
      state.assignedIp = active.ip;
      trafficTimer = global.setInterval(trafficTick, TICK_MS);
      pingTimer = global.setInterval(pingTick, PING_MS);
      if (failoverArmed) {
        failoverArmed = false;
        failTimer = global.setTimeout(serverDies, FAIL_AFTER_MS);
      }
      pingTick();
    }

    // The steps take their share of the time, as with a real server
    function walk(steps, ms) {
      state.step = steps[0][0];
      emit();
      if (steps.length > 1) {
        stepTimer = global.setTimeout(function () { walk(steps.slice(1), ms); }, ms * steps[0][1]);
      }
    }

    function enterConnecting(server, ms) {
      stopTimers();
      active = server;
      state.status = 'connecting';
      state.pausedUntil = null;
      global.clearTimeout(pauseTimer);
      state.error = null;
      state.connectedSince = null;
      state.assignedIp = null;
      state.rxBytes = 0;
      state.txBytes = 0;
      phaseTimer = global.setTimeout(handshakeWait, ms);
      walk([['servers', 0.3], ['key', 0.3], ['handshake', 0]], ms);
    }

    // End of the wait for the first handshake on the active server
    function handshakeWait() {
      if (!active.deadUntil && !blocked) {
        enterConnected(Date.now(), 0, 0);
        return;
      }
      // No handshake: this server is out for now, try the next best one
      active.latency = null;
      active.latencyAt = Date.now();
      tried.push(active);
      var next = blocked ? null : nextServer();
      if (next) {
        enterConnecting(next, SWITCH_MS);
        return;
      }
      stopTimers();
      if (blocked) {
        probe();
      }
      state.status = 'error';
      state.error = blocked ? { code: blocked, retrying: true } :
        state.serverMode === 'manual' ?
          { code: 'no_handshake', message: 'Выбранный сервер не отвечает.', retrying: true } :
          { code: 'all_servers_down', message: 'Ни один сервер не отвечает. Проверьте интернет.', retrying: true };
      emit();
      if (!blocked) {
        phaseTimer = global.setTimeout(startCycle, RETRY_MS);
      } else if (query.demo === 'whitelist') {
        liftAt = liftAt || Date.now() + LIFT_AFTER_MS;
        phaseTimer = global.setTimeout(function () {
          if (Date.now() >= liftAt) {
            blocked = null;
          }
          startCycle();
        }, RETRY_MS);
      }
    }

    function startCycle() {
      tried = [];
      probe();
      enterConnecting(nextServer() || active, CONNECT_MS);
    }

    // ?demo=failover. A real client notices the silence after 180 s without a
    // handshake; the demo skips that wait and shows what follows.
    function serverDies() {
      active.deadUntil = Date.now() + COOLDOWN_MS;
      enterConnecting(active, RESTART_MS);
    }

    function connect() {
      if (state.status === 'connecting' || state.status === 'connected' || state.status === 'setup') {
        return;
      }
      startCycle();
    }

    function pause(minutes) {
      if (state.status !== 'connecting' && state.status !== 'connected' && !state.pausedUntil) {
        return;
      }
      disconnect();
      state.pausedUntil = Date.now() + minutes * 60000;
      pauseTimer = global.setTimeout(connect, minutes * 60000);
      emit();
    }

    function disconnect() {
      global.clearTimeout(pauseTimer);
      if (state.pausedUntil) {
        state.pausedUntil = null;
        emit();
      }
      if (state.status !== 'connecting' && state.status !== 'connected' && state.status !== 'error') {
        return;
      }
      stopTimers();
      state.status = 'disconnecting';
      state.error = null;
      emit();
      phaseTimer = global.setTimeout(function () {
        state.status = 'disconnected';
        state.connectedSince = null;
        state.assignedIp = null;
        emit();
      }, DISCONNECT_MS);
    }

    function setServer(payload) {
      stopTimers();
      // The entered server replaces the first demo entry; the rest stay as the
      // servers it would advertise.
      fleet[0] = {
        url: payload.url,
        name: 'Демо',
        location: 'Стокгольм',
        endpoint: payload.url.replace(/^https?:\/\//, '').replace(/:\d+$/, '') + ':51820',
        ip: '10.66.0.7',
        base: 34,
        latency: 34,
        latencyAt: Date.now(),
        deadUntil: 0
      };
      active = fleet[0];
      pinned = null;
      tried = [];
      state.serverMode = 'auto';
      state.status = 'disconnected';
      state.error = null;
      state.connectedSince = null;
      state.assignedIp = null;
      emit();
      if (state.autoConnect) {
        connect();
      }
    }

    function selectServer(payload) {
      if (!payload.url) {
        // Back to automatic: the pin is cleared, a working tunnel stays as it is
        state.serverMode = 'auto';
        pinned = null;
        return emit();
      }
      var server = fleet.filter(function (item) { return item.url === payload.url; })[0];
      if (!server) {
        throw new Error('Unknown server: ' + payload.url);
      }
      state.serverMode = 'manual';
      pinned = server;
      tried = [];
      if (state.status === 'connecting' || state.status === 'connected') {
        if (server !== active) {
          return enterConnecting(server, SWITCH_MS);   // the old tunnel goes down first
        }
      } else if (state.status === 'error') {
        return enterConnecting(server, CONNECT_MS);
      } else if (state.status !== 'setup') {
        active = server;
      }
      return emit();
    }

    function refreshServers() {
      return new Promise(function (resolve) {
        global.setTimeout(function () {
          probe();
          emit();
          resolve();
        }, PROBE_MS);
      });
    }

    // Three connects per server, all servers at once: near ones answer first,
    // a dead one costs the whole timeout
    function testServers() {
      if (state.testing) {
        return;
      }
      state.testing = true;
      emit();
      var left = fleet.length;
      fleet.forEach(function (server) {
        global.setTimeout(function () {
          measure(server);
          left--;
          state.testing = left > 0;
          emit();
        }, server.deadUntil || blocked ? 2600 : 350 + server.base * 6);
      });
    }

    function setDirect(payload) {
      apps.forEach(function (app) {
        app.selected = payload.apps.hasOwnProperty(app.id) ? payload.apps[app.id] : payload.groups[app.group] === true;
      });
      var ready = shops.filter(function (shop) { return payload.groups[shop.group]; });
      var passes = payload.enabled && query.blocked !== '1';
      state.direct = {
        enabled: payload.enabled,
        groups: payload.groups,
        apps: passes ? apps.filter(function (app) { return app.selected; }).length : 0,
        sites: passes ? ready.length + payload.own.length : 0,
        own: payload.own,
        blocked: query.blocked === '1'
      };
      emit();
    }

    function answerDirect() {
      global.__strekozaOnDirect({
        groups: DIRECT_GROUPS.map(function (id) {
          return { id: id, services: shops.filter(function (shop) { return shop.group === id; }) };
        }),
        apps: apps
      });
    }

    setDirect({ enabled: true, groups: { banks: true, markets: true, max: true }, apps: {}, own: [] });

    // Initial state: pinned by ?state=..., otherwise the normal lifecycle.
    var pin = STATUSES.indexOf(query.state) !== -1 ? query.state : null;
    if (pin === 'connected') {
      enterConnected(Date.now() - (27 * 60 + 14) * 1000, 148.3 * 1048576, 12.6 * 1048576);
    } else if (pin === 'error') {
      state.status = 'error';
      if (query.error === 'update_required') {
        state.error = { code: 'update_required', message: 'Сервер обновился. Обновите приложение, чтобы подключиться.', retrying: false };
      } else if (query.error === 'whitelist' || query.error === 'offline') {
        blocked = query.error;   // stays so: every new attempt ends here again
        probe();
        state.error = { code: blocked, retrying: true };
      } else {
        state.error = { code: 'all_servers_down', message: 'Ни один сервер не отвечает. Проверьте интернет.', retrying: query.retrying === '1' };
        fleet.forEach(function (server) {
          server.latency = null;
          server.deadUntil = Date.now();   // lifted by the next probe
        });
        if (state.error.retrying) {
          phaseTimer = global.setTimeout(startCycle, RETRY_MS);
        }
      }
    } else if (pin === 'setup') {
      state.status = 'setup';
      active = null;
    } else if (pin) {
      state.status = pin;
      if (pin === 'disconnected' && query.pause) {
        state.pausedUntil = Date.now() + Number(query.pause) * 60000;
        pauseTimer = global.setTimeout(connect, Number(query.pause) * 60000);
      }
    } else if (query.autoplay !== '0') {
      phaseTimer = global.setTimeout(function () {
        if (state.autoConnect && state.status === 'disconnected') {
          connect();
        }
      }, AUTOPLAY_MS);
    }

    return {
      platform: 'demo',
      fallbackPlatform: 'demo',
      getState: snapshot,
      call: function (method, payload) {
        switch (method) {
          case 'connect': return connect();
          case 'disconnect': return disconnect();
          case 'setAutoConnect':
            state.autoConnect = !!payload.enabled;
            return emit();
          case 'setServer': return setServer(payload);
          case 'selectServer': return selectServer(payload);
          case 'refreshServers': return refreshServers();
          case 'testServers': return testServers();
          case 'setAdblock':
            state.adblock = payload.enabled;
            return emit();
          case 'setHoldOnBreak':
            state.holdOnBreak = payload.enabled;
            return emit();
          case 'requestDirect':
            global.setTimeout(answerDirect, 250);
            return undefined;
          case 'setDirect': return setDirect(payload);
          case 'pause': return pause(payload.minutes);
          case 'addTile':
          case 'openVpnSettings':
          case 'copyReport': return undefined;
          case 'bypassWhitelist':
            // The demo pretends that the other route works
            blocked = null;
            return connect();
          case 'openExternal':
            global.open(payload.url, '_blank', 'noopener');
            return undefined;
          default: throw new Error('Unknown bridge method: ' + method);
        }
      },
      listen: function (callback) {
        push = callback;
      }
    };
  }

  /* ---- window.VPN -------------------------------------------------------- */

  function pickBackend() {
    var native = global.strekozaNative;
    if (native && typeof native.invoke === 'function') {
      return createElectronBackend(native);
    }
    var android = global.StrekozaAndroid;
    if (android && typeof android.getState === 'function') {
      return createAndroidBackend(android);
    }
    return createDemoBackend(parsePairs(global.location.search.slice(1)));
  }

  var backend = pickBackend();
  var listeners = [];

  function normalize(raw) {
    return normalizeState(raw, backend.fallbackPlatform);
  }

  function emit(raw) {
    var state = normalize(raw);
    listeners.slice().forEach(function (listener) {
      listener(state);
    });
  }

  // Runs a back-end call inside a promise so synchronous throws become rejections.
  function call(method, payload) {
    return new Promise(function (resolve) {
      resolve(backend.call(method, payload));
    }).then(function () {});
  }

  function getState() {
    return new Promise(function (resolve) {
      resolve(backend.getState());
    }).then(normalize, function () {
      return normalize(null);
    });
  }

  /* The list arrives through a callback of its own; every open request gets the answer */
  var directWaiters = [];

  global.__strekozaOnDirect = function (raw) {
    var list = normalizeDirectList(raw);
    var waiting = directWaiters;
    directWaiters = [];
    waiting.forEach(function (waiter) {
      waiter(list);
    });
  };

  function requestDirect() {
    return new Promise(function (resolve, reject) {
      var timer = global.setTimeout(function () {
        settle(null);
      }, DIRECT_TIMEOUT_MS);

      function settle(list) {
        global.clearTimeout(timer);
        directWaiters = directWaiters.filter(function (waiter) { return waiter !== settle; });
        if (list) {
          resolve(list);
        } else {
          reject(new Error('The list is not available'));
        }
      }

      directWaiters.push(settle);
      call('requestDirect').catch(function () {
        settle(null);
      });
    });
  }

  // The choice in the exact form of the contract, or null when it is not one
  function directChoice(raw) {
    var apps = raw && raw.apps;
    var known = raw && raw.groups && apps && typeof apps === 'object' && Array.isArray(raw.own) && raw.own.every(isDomain) &&
      Object.keys(apps).every(function (id) { return typeof apps[id] === 'boolean'; });
    if (!known) {
      return null;
    }
    var groups = {};
    DIRECT_GROUPS.forEach(function (id) {
      groups[id] = !!raw.groups[id];
    });
    return { enabled: !!raw.enabled, groups: groups, apps: apps, own: raw.own };
  }

  backend.listen(emit);

  // A webview resumed from the background may have missed pushes.
  global.document.addEventListener('visibilitychange', function () {
    if (!global.document.hidden && listeners.length) {
      getState().then(function (state) {
        listeners.slice().forEach(function (listener) {
          listener(state);
        });
      });
    }
  });

  global.VPN = {
    platform: backend.platform,
    getState: getState,
    connect: function () {
      return call('connect');
    },
    disconnect: function () {
      return call('disconnect');
    },
    setAutoConnect: function (enabled) {
      return call('setAutoConnect', { enabled: !!enabled });
    },
    setServer: function (urlOrInvite) {
      var target;
      try {
        target = parseInvite(urlOrInvite);
      } catch (error) {
        return Promise.reject(error);
      }
      return call('setServer', target);
    },
    selectServer: function (url) {
      if (url === null || url === undefined || url === '') {
        return call('selectServer', { url: null });
      }
      if (typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url)) {
        return Promise.reject(new Error('selectServer expects a known server URL or null'));
      }
      return call('selectServer', { url: url });
    },
    testServers: function () {
      return call('testServers');
    },
    refreshServers: function () {
      return call('refreshServers');
    },
    setAdblock: function (enabled) {
      return call('setAdblock', { enabled: !!enabled });
    },
    setHoldOnBreak: function (enabled) {
      return call('setHoldOnBreak', { enabled: !!enabled });
    },
    requestDirect: requestDirect,
    setDirect: function (choice) {
      var checked = directChoice(choice);
      if (!checked) {
        return Promise.reject(new TypeError('setDirect expects { enabled, groups, apps, own }'));
      }
      return call('setDirect', checked);
    },
    addTile: function () {
      return call('addTile');
    },
    pause: function (minutes) {
      if (!(minutes >= 1 && minutes <= 60)) {
        return Promise.reject(new TypeError('minutes must be 1 to 60'));
      }
      return call('pause', { minutes: Math.round(minutes) });
    },
    openVpnSettings: function () {
      return call('openVpnSettings');
    },
    copyReport: function () {
      return call('copyReport');
    },
    bypassWhitelist: function () {
      return call('bypassWhitelist');
    },
    openExternal: function (url) {
      if (!/^https?:\/\//i.test(String(url))) {
        return Promise.reject(new Error('Only http(s) links can be opened'));
      }
      return call('openExternal', { url: String(url) });
    },
    haptic: function (kind) {
      if (backend.haptic) {
        backend.haptic(kind);
      }
    },
    subscribe: function (callback) {
      listeners.push(callback);
      return function unsubscribe() {
        var index = listeners.indexOf(callback);
        if (index !== -1) {
          listeners.splice(index, 1);
        }
      };
    },
    parseInvite: parseInvite
  };
})(typeof window !== 'undefined' ? window : null);
