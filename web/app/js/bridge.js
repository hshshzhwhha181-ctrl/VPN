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
 *   openExternal(url), subscribe(callback(state)) -> unsubscribe,
 *   parseInvite(text) -> { url, enrollKey }   // throws Error with .code 'invalid_invite'
 * }
 * Every State handed to the UI is normalised: all fields present, unknown
 * values replaced by safe defaults, so rendering never meets undefined.
 *
 * Demo query overrides: ?state=connected|connecting|disconnected|error|setup|permission
 * pins the initial state (no autoplay); ?autoplay=0 disables the automatic connect.
 *
 * In Node the file exports { parseInvite, normalizeState } for unit tests.
 */
(function (global) {
  'use strict';

  var STATUSES = ['setup', 'permission', 'disconnected', 'connecting', 'connected', 'disconnecting', 'error'];
  var PLATFORMS = ['android', 'windows', 'linux', 'macos', 'demo'];
  var DEFAULT_ERROR_MESSAGE = 'Не удалось подключиться. Пробую ещё раз.';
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

  function normalizeError(raw, status) {
    if (raw && typeof raw === 'object') {
      return { code: text(raw.code) || 'unknown', message: text(raw.message) || DEFAULT_ERROR_MESSAGE };
    }
    if (text(raw)) {
      return { code: 'unknown', message: text(raw) };
    }
    return status === 'error' ? { code: 'unknown', message: DEFAULT_ERROR_MESSAGE } : null;
  }

  function normalizeState(raw, fallbackPlatform) {
    if (!raw || typeof raw !== 'object') {
      raw = { status: 'error', error: { code: 'bridge_error', message: BRIDGE_ERROR_MESSAGE } };
    }
    var status = STATUSES.indexOf(raw.status) !== -1 ? raw.status : 'disconnected';
    var server = raw.server && typeof raw.server === 'object' ? raw.server : {};
    var connected = status === 'connected';
    return {
      status: status,
      error: normalizeError(raw.error, status),
      autoConnect: raw.autoConnect !== false,
      connectedSince: connected ? stamp(raw.connectedSince) : null,
      rxBytes: count(raw.rxBytes),
      txBytes: count(raw.txBytes),
      lastHandshake: stamp(raw.lastHandshake),
      server: {
        url: text(server.url),
        name: text(server.name),
        location: text(server.location),
        endpoint: text(server.endpoint)
      },
      assignedIp: text(raw.assignedIp),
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
    module.exports = { parseInvite: parseInvite, normalizeState: normalizeState };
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
          case 'openExternal': return android.openExternal(payload.url);
          default: throw new Error('Unknown bridge method: ' + method);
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
    var DISCONNECT_MS = 600;
    var AUTOPLAY_MS = 1200;
    var TICK_MS = 1000;
    var DEMO_SERVER = {
      url: /^https?:$/.test(global.location.protocol) ? global.location.origin : 'https://vpn.example.com',
      name: 'Демо',
      location: 'Амстердам',
      endpoint: 'vpn.example.com:51820'
    };

    var push = function () {};
    var phaseTimer = 0;
    var trafficTimer = 0;
    var rxRate = 90e3;
    var rxTarget = 90e3;
    var state = {
      status: 'disconnected',
      error: null,
      autoConnect: true,
      connectedSince: null,
      rxBytes: 0,
      txBytes: 0,
      lastHandshake: null,
      server: DEMO_SERVER,
      assignedIp: null,
      appVersion: '1.0.0',
      platform: 'demo'
    };

    function emit() {
      push(state);
    }

    function stopTimers() {
      global.clearTimeout(phaseTimer);
      global.clearInterval(trafficTimer);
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

    function enterConnected(since, rx, tx) {
      stopTimers();
      state.status = 'connected';
      state.error = null;
      state.connectedSince = since;
      state.lastHandshake = Date.now();
      state.rxBytes = rx;
      state.txBytes = tx;
      state.assignedIp = '10.66.0.7';
      trafficTimer = global.setInterval(trafficTick, TICK_MS);
      emit();
    }

    function connect() {
      if (state.status === 'connecting' || state.status === 'connected' || state.status === 'setup') {
        return;
      }
      stopTimers();
      state.status = 'connecting';
      state.error = null;
      state.connectedSince = null;
      state.rxBytes = 0;
      state.txBytes = 0;
      emit();
      phaseTimer = global.setTimeout(function () {
        enterConnected(Date.now(), 0, 0);
      }, CONNECT_MS);
    }

    function disconnect() {
      if (state.status !== 'connecting' && state.status !== 'connected') {
        return;
      }
      stopTimers();
      state.status = 'disconnecting';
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
      state.server = { url: payload.url, name: 'Демо', location: 'Амстердам', endpoint: payload.url.replace(/^https?:\/\//, '').replace(/:\d+$/, '') + ':51820' };
      state.status = 'disconnected';
      state.error = null;
      state.connectedSince = null;
      state.assignedIp = null;
      emit();
      if (state.autoConnect) {
        connect();
      }
    }

    // Initial state: pinned by ?state=..., otherwise the normal lifecycle.
    var pinned = STATUSES.indexOf(query.state) !== -1 ? query.state : null;
    if (pinned === 'connected') {
      enterConnected(Date.now() - (27 * 60 + 14) * 1000, 148.3 * 1048576, 12.6 * 1048576);
    } else if (pinned === 'error') {
      state.status = 'error';
      state.error = { code: 'handshake_timeout', message: 'Сервер не отвечает. Проверьте интернет.' };
    } else if (pinned === 'setup') {
      state.status = 'setup';
      state.server = { url: null, name: null, location: null, endpoint: null };
    } else if (pinned) {
      state.status = pinned;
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
      getState: function () {
        return state;
      },
      call: function (method, payload) {
        switch (method) {
          case 'connect': return connect();
          case 'disconnect': return disconnect();
          case 'setAutoConnect':
            state.autoConnect = !!payload.enabled;
            return emit();
          case 'setServer': return setServer(payload);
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
    openExternal: function (url) {
      if (!/^https?:\/\//i.test(String(url))) {
        return Promise.reject(new Error('Only http(s) links can be opened'));
      }
      return call('openExternal', { url: String(url) });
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
