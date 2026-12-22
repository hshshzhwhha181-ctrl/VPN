/*
 * Strekoza VPN - app screen controller. Plain script, ES2017 max, no framework.
 * Everything on screen is rendered from the State delivered by window.VPN
 * (see bridge.js); the only local UI state is "the user is editing the server",
 * "which sheet is open" and the short memory needed to tell a failover from a
 * switch the user asked for. The drone and the backdrop follow the same state
 * through a small scene table.
 *
 * window.__strekozaOnBack() is the Android hardware Back hook: it closes the
 * open sheet or leaves the server form and returns true, false otherwise.
 * In the browser demo ?sheet=servers opens the server list at load.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var VPN = global.VPN;
  var body = doc.body;

  function byId(id) {
    return doc.getElementById(id);
  }

  var el = {
    shell: byId('shell'),
    main: byId('main'),
    version: byId('version'),
    demoChip: byId('demo-chip'),
    demoNote: byId('demo-note'),
    chip: byId('status-chip'),
    chipText: byId('status-chip-text'),
    headline: byId('headline'),
    headlineA: byId('headline-a'),
    headlineB: byId('headline-b'),
    subline: byId('subline'),
    stage: byId('stage'),
    power: byId('power'),
    powerBtn: byId('power-btn'),
    powerLabel: byId('power-label'),
    pad: byId('pad'),
    timer: byId('timer'),
    rxTotal: byId('rx-total'),
    rxRate: byId('rx-rate'),
    txTotal: byId('tx-total'),
    txRate: byId('tx-rate'),
    serverName: byId('server-name'),
    serverMode: byId('server-mode'),
    openServers: byId('open-servers'),
    serversSheet: byId('servers-sheet'),
    closeServers: byId('close-servers'),
    serversList: byId('servers-list'),
    serversRefresh: byId('servers-refresh'),
    serversNote: byId('servers-note'),
    tunnelIp: byId('tunnel-ip'),
    autoMain: byId('auto-main'),
    autoSheet: byId('auto-sheet'),
    viewTele: byId('view-tele'),
    viewSetup: byId('view-setup'),
    viewPermission: byId('view-permission'),
    serverField: byId('server-field'),
    serverInput: byId('server-input'),
    serverError: byId('server-error'),
    serverSubmit: byId('server-submit'),
    serverCancel: byId('server-cancel'),
    permissionText: byId('permission-text'),
    grantBtn: byId('grant-btn'),
    announcer: byId('announcer'),
    scrim: byId('scrim'),
    sheet: byId('sheet'),
    openSettings: byId('open-settings'),
    closeSettings: byId('close-settings'),
    infoServer: byId('info-server'),
    infoEndpoint: byId('info-endpoint'),
    infoIp: byId('info-ip'),
    infoHandshake: byId('info-handshake'),
    infoVersion: byId('info-version'),
    changeServer: byId('change-server'),
    openSite: byId('open-site')
  };

  var DASH = '—';

  /* ---- Copy ---------------------------------------------------------------- */

  var COPY = {
    setup: { chip: 'Нет сервера', tone: '', a: 'Укажите сервер.', b: 'Вставьте ссылку.', sub: 'Дальше приложение подключается само.' },
    editing: { chip: 'Смена сервера', tone: '', a: 'Новый сервер.', b: 'Вставьте ссылку.', sub: 'Текущее подключение заменится новым.' },
    permission: { chip: 'Ждёт разрешения', tone: 'chip--duo', a: 'Нужно разрешение.', b: 'Один раз.', sub: '' },
    disconnected: { chip: 'Отключено', tone: 'chip--red', a: 'Не защищён.', b: 'Один тап.', sub: 'Трафик идёт напрямую.', label: 'Старт' },
    connecting: { chip: 'Подключение', tone: 'chip--duo', a: 'Взлетаю.', b: 'Секунду.', sub: 'Соединяюсь с сервером.', label: 'Отмена' },
    connected: { chip: 'Защищено', tone: 'chip--blue chip--live', a: 'Защищён.', b: 'Летим.', sub: 'Туннель работает.', label: 'Стоп' },
    disconnecting: { chip: 'Отключение', tone: 'chip--duo', a: 'Сажусь.', b: 'Отключаю.', sub: 'Закрываю туннель.', label: 'Секунду' },
    error: { chip: 'Ошибка', tone: 'chip--red chip--live', a: 'Сбой связи.', b: 'Повторите.', sub: '', label: 'Повтор' }
  };

  // Headline of the error state. "Пробую снова." only when the client says it retries.
  function errorHeadline(error) {
    var code = error ? error.code : '';
    if (code === 'update_required') {
      return { a: 'Старая версия.', b: 'Обновите.' };
    }
    return {
      a: code === 'all_servers_down' ? 'Серверы молчат.' : COPY.error.a,
      b: error && error.retrying ? 'Пробую снова.' : COPY.error.b
    };
  }

  var SERVER_STATUS_TEXT = { available: 'Доступен', down: 'Не отвечает', unknown: 'Не проверен' };

  var PERMISSION_TEXT = {
    android: 'Android один раз спросит, можно ли создать VPN-подключение. Согласитесь, и дальше приложение будет подключаться само.',
    windows: 'Windows один раз попросит права администратора, чтобы установить службу туннеля. Дальше приложение подключается само.',
    linux: 'Система один раз попросит пароль администратора, чтобы настроить туннель. Дальше приложение подключается само.',
    other: 'Система один раз спросит разрешение на VPN-подключение. Дальше приложение подключается само.'
  };

  /* ---- Formatting ------------------------------------------------------------ */

  var BYTE_UNITS = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];

  function formatBytes(bytes) {
    var value = bytes;
    var unit = 0;
    while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
      value /= 1024;
      unit++;
    }
    var digits = unit === 0 || value >= 100 ? 0 : 1;
    return value.toFixed(digits).replace('.', ',') + ' ' + BYTE_UNITS[unit];
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatDuration(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    return pad2(Math.floor(total / 3600)) + ':' + pad2(Math.floor(total / 60) % 60) + ':' + pad2(total % 60);
  }

  function formatAgo(ms) {
    var seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 5) {
      return 'только что';
    }
    if (seconds < 120) {
      return seconds + ' с назад';
    }
    return Math.round(seconds / 60) + ' мин назад';
  }

  function hostOf(url) {
    return url ? url.replace(/^https?:\/\//, '') : null;
  }

  function serverLabel(server) {
    if (server.location && server.name) {
      return server.location + ' · ' + server.name;
    }
    return server.location || server.name || hostOf(server.url) || DASH;
  }

  // One word for a server: where it is, else what it is called
  function serverShort(server) {
    return server.location || server.name || hostOf(server.url) || DASH;
  }

  function setText(node, value) {
    if (node.textContent !== value) {
      node.textContent = value;
    }
  }

  /* ---- Local UI state ---------------------------------------------------------- */

  var current = null;            // last State from the bridge
  var editingServer = false;
  var sceneKey = null;
  var rates = { rx: 0, tx: 0, sample: null };
  var pendingAuto = null;        // { value, until } while a toggle is in flight
  var pendingPick = null;        // { url ('' = auto), until } while a server choice is in flight
  var openSheet = null;          // 'settings' | 'servers' | null
  var lastAnnounced = '';
  var movedToast = null;     // the toast about the latest failover
  // The server this run of the tunnel started on. from: its URL; wasConnected:
  // the tunnel worked there; asked: the user chose the server that follows.
  var route = { from: null, wasConnected: false, asked: false };
  var timerId = 0;
  var lastTap = 0;
  var coarsePointer = !!(global.matchMedia && global.matchMedia('(pointer: coarse)').matches);

  /* ---- Scene: drone + backdrop ------------------------------------------------- */

  var backdrop = Strekoza.Backdrop.create(byId('backdrop'));
  var drone = Strekoza.Drone.create(byId('flight-layer'), {
    size: 72,
    trailContainer: byId('trail-layer'),
    at: { x: -80, y: global.innerHeight * 0.7 }
  });
  var flybyTimer = 0;
  var firstScene = true;
  var HOVER_DRIFT = 0.18;        // sideways hover drift as a fraction of the craft width

  function geometry() {
    var wide = global.innerWidth >= 960 && global.innerHeight >= 600;
    var tall = global.innerWidth >= 375 && global.innerHeight >= 740;
    var size = wide ? 124 : tall ? 84 : 72;
    var stage = el.stage.getBoundingClientRect();

    if (body.getAttribute('data-view') !== 'tele') {
      var hero = Math.max(96, Math.min(wide ? 300 : 176, stage.height * 0.92, stage.width * 0.6));
      var center = { x: stage.left + stage.width / 2, y: stage.top + stage.height * 0.44 };
      return { size: hero, focus: center, hero: center };
    }

    var power = el.power.getBoundingClientRect();
    var pad = el.pad.getBoundingClientRect();
    var c = { x: power.left + power.width / 2, y: power.top + power.height / 2 };
    return {
      size: size,
      focus: c,
      center: c,
      orbitRadius: power.width / 2 + size * 0.3,
      // Hover bay: just off the dial's upper right; the craft and its drift
      // (HOVER_DRIFT of its width to each side) stay inside the viewport
      bay: {
        x: Math.min(power.right + size * 0.22, global.innerWidth - size * (0.5 + HOVER_DRIFT) - 4),
        y: power.top + size * 0.12
      },
      // Parked: feet on the landing pad (feet sit 14% of the width below centre)
      pad: { x: pad.left + pad.width / 2, y: pad.top + pad.height - size * 0.14 }
    };
  }

  function flyby(g) {
    var duration = 7.5;
    var reach = (g.bay.x - Math.max(40, el.shell.getBoundingClientRect().left + 40)) / 2;
    var lift = Math.min(70, g.bay.y * 0.25);
    drone.set({ trail: 0.75, cone: 0 });
    drone.patrol(function (t) {
      // One loop out to the left and back; the far side reads as "further away"
      var u = Math.min(1, t / duration);
      var eased = u * u * (3 - 2 * u);
      var angle = eased * Math.PI * 2;
      var far = Math.sin(angle / 2);
      return {
        x: g.bay.x - reach * (1 - Math.cos(angle)),
        y: g.bay.y - lift * Math.sin(angle) + far * far * lift * 0.6,
        scale: 1 - 0.38 * far * far
      };
    }, { duration: duration, stiffness: 26 }).then(function (finished) {
      if (finished && sceneKey === 'connected') {
        settleConnected(geometry());
      }
    });
  }

  function settleConnected(g) {
    drone.set({ lights: 'blink', trail: 0, cone: 0.9, brightness: 1, wobble: 0 });
    drone.hover(g.bay, { radius: g.size * HOVER_DRIFT / 1.8 });
    global.clearTimeout(flybyTimer);
    if (!Strekoza.Motion.reduced) {
      flybyTimer = global.setTimeout(function () {
        if (sceneKey === 'connected' && !doc.hidden && !Strekoza.Motion.reduced) {
          flyby(geometry());
        } else if (sceneKey === 'connected') {
          settleConnected(geometry());
        }
      }, 14000 + Math.random() * 9000);
    }
  }

  // relayout = same scene, new coordinates (resize, font swap, scroll)
  function applyScene(key, relayout) {
    var g = geometry();
    drone.setSize(g.size);
    backdrop.setFocus(g.focus.x, g.focus.y);
    if (key === sceneKey && !relayout) {
      return;
    }
    sceneKey = key;
    global.clearTimeout(flybyTimer);

    if (firstScene) {
      // Enter from the left edge, level with the first destination
      firstScene = false;
      var entry = g.pad || g.hero;
      drone.jumpTo({ x: -g.size, y: entry.y - 30 });
    }

    switch (key) {
      case 'setup':
      case 'permission':
        backdrop.setMood(key === 'permission' ? 'active' : 'calm');
        drone.set({ lights: key === 'permission' ? 'alternate' : 'blink', trail: 0, cone: 0.85, brightness: 1, wobble: 0 });
        drone.hover(g.hero, { radius: g.size * 0.1 });
        break;
      case 'connecting':
        backdrop.setMood('active');
        drone.set({ lights: 'alternate', trail: 1, cone: 0, brightness: 1, wobble: 0 });
        drone.orbit(g.center, g.orbitRadius, { period: 1.55 });
        break;
      case 'connected':
        backdrop.setMood('calm');
        settleConnected(g);
        break;
      case 'disconnecting':
        backdrop.setMood('standby');
        drone.set({ lights: 'blink', trail: 0.5, cone: 0, brightness: 0.8, wobble: 0 });
        drone.park(g.pad);
        break;
      case 'error':
        backdrop.setMood('alert');
        drone.set({ lights: 'alarm', trail: 0, cone: 0, brightness: 1, wobble: relayout ? 0 : 1 });
        drone.park(g.pad).then(function (landed) {
          if (landed && sceneKey === 'error') {
            drone.set({ wobble: 0 });
          }
        });
        break;
      default: // disconnected
        backdrop.setMood('standby');
        drone.set({ lights: 'standby', trail: 0, cone: 0, brightness: 0.35, wobble: 0 });
        drone.park(g.pad);
    }
  }

  var relayoutQueued = false;
  var lastRouteInfo = { switching: false, restoring: false, movedTo: null };

  function queueRelayout() {
    if (relayoutQueued || !sceneKey) {
      return;
    }
    relayoutQueued = true;
    global.requestAnimationFrame(function () {
      relayoutQueued = false;
      applyScene(sceneKey, true);
    });
  }

  /* ---- Rendering ----------------------------------------------------------------- */

  function updateRates(state) {
    var now = Date.now();
    if (state.status !== 'connected') {
      rates.rx = 0;
      rates.tx = 0;
      rates.sample = null;
      return;
    }
    var last = rates.sample;
    if (!last || state.rxBytes < last.rx || state.txBytes < last.tx) {
      rates.sample = { t: now, rx: state.rxBytes, tx: state.txBytes };
      return;
    }
    var dt = (now - last.t) / 1000;
    if (dt < 0.4) {
      return;
    }
    rates.rx = (state.rxBytes - last.rx) / dt;
    rates.tx = (state.txBytes - last.tx) / dt;
    rates.sample = { t: now, rx: state.rxBytes, tx: state.txBytes };
  }

  function renderTimer() {
    var since = current && current.status === 'connected' ? current.connectedSince : null;
    setText(el.timer, since ? formatDuration(Date.now() - since) : '00:00:00');
  }

  function renderAuto(state) {
    var value = state.autoConnect;
    if (pendingAuto) {
      if (Date.now() < pendingAuto.until && pendingAuto.value !== value) {
        value = pendingAuto.value;
      } else {
        pendingAuto = null;
      }
    }
    el.autoMain.checked = value;
    el.autoSheet.checked = value;
  }

  /* ---- Servers ------------------------------------------------------------------- */

  var serverRows = [];           // [{ url, node, name, dot, meta, signal, ping }], auto row first

  function span(className, textValue) {
    var node = doc.createElement('span');
    node.className = className;
    if (textValue) {
      node.textContent = textValue;
    }
    return node;
  }

  function buildServerRow(url) {
    var auto = url === '';
    var node = doc.createElement('button');
    node.type = 'button';
    node.className = auto ? 'srv srv--auto' : 'srv';
    node.setAttribute('role', 'radio');
    node.setAttribute('data-url', url);

    var mark = span('srv__mark');
    mark.appendChild(Strekoza.Icons.create('check', 'icon'));
    var body = span('srv__body');
    var name = span('srv__name');
    var meta = span('srv__meta');
    var dot = span('srv__dot');
    var metaText = span('srv__meta-text');
    meta.appendChild(dot);
    meta.appendChild(metaText);
    body.appendChild(name);
    body.appendChild(meta);
    var side = span('srv__side');
    var signal = null;
    var ping = null;
    if (auto) {
      side.appendChild(Strekoza.Icons.create('bolt', 'icon'));
    } else {
      signal = span('srv__signal');
      signal.setAttribute('aria-hidden', 'true');
      signal.appendChild(doc.createElement('i'));
      signal.appendChild(doc.createElement('i'));
      signal.appendChild(doc.createElement('i'));
      ping = span('srv__ping num');
      side.appendChild(signal);
      side.appendChild(ping);
    }
    node.appendChild(mark);
    node.appendChild(body);
    node.appendChild(side);
    return { url: url, node: node, name: name, meta: metaText, signal: signal, ping: ping };
  }

  // '' = automatic. A choice in flight is shown at once and confirmed by the state.
  function chosenUrl(state) {
    var actual = state.serverMode === 'manual' ? state.server.url || '' : '';
    if (pendingPick) {
      if (Date.now() < pendingPick.until && pendingPick.url !== actual) {
        return pendingPick.url;
      }
      pendingPick = null;
    }
    return actual;
  }

  function signalLevel(latencyMs) {
    return latencyMs === null ? 0 : latencyMs <= 80 ? 3 : latencyMs <= 200 ? 2 : 1;
  }

  function renderServers(state) {
    var servers = state.servers;
    var chosen = chosenUrl(state);
    var manual = chosen !== '';
    var several = servers.length > 1;

    // The cell on the main screen
    setText(el.serverName, serverShort(state.server));
    setText(el.serverMode, several ? (manual ? ' · вручную' : ' · авто') : '');
    el.openServers.classList.toggle('is-single', !several);
    el.openServers.setAttribute('aria-label', 'Сервер: ' + serverShort(state.server) + '. Открыть список серверов');

    // Rows are rebuilt only when the set of servers changes, so focus survives updates
    var urls = [''].concat(servers.map(function (server) { return server.url; }));
    var same = urls.length === serverRows.length && urls.every(function (url, index) {
      return serverRows[index].url === url;
    });
    if (!same) {
      var focusedUrl = doc.activeElement && el.serversList.contains(doc.activeElement) ?
        doc.activeElement.getAttribute('data-url') : null;
      serverRows = urls.map(buildServerRow);
      el.serversList.textContent = '';
      serverRows.forEach(function (row) {
        el.serversList.appendChild(row.node);
        if (row.url === focusedUrl) {
          row.node.focus();
        }
      });
    }

    var hasChecked = serverRows.some(function (row) { return row.url === chosen; });
    serverRows.forEach(function (row, index) {
      var checked = row.url === chosen;
      row.node.setAttribute('aria-checked', checked ? 'true' : 'false');
      // Roving tabindex: one stop for the whole group
      row.node.tabIndex = checked || (!hasChecked && index === 0) ? 0 : -1;

      if (index === 0) {
        var live = state.status === 'connected' || state.status === 'connecting';
        setText(row.name, 'Авто — самый быстрый');
        setText(row.meta, manual || !live || !state.server.url ? 'Сам сменит сервер при сбое' :
          (state.status === 'connected' ? 'Сейчас: ' : 'Пробую: ') + serverShort(state.server));
        return;
      }
      var server = servers[index - 1];
      var statusText = server.status !== 'active' ? SERVER_STATUS_TEXT[server.status] :
        state.status === 'connected' ? 'Подключён' : 'Подключаюсь';
      var second = server.location && server.name ? server.name : '';
      row.node.setAttribute('data-status', server.status);
      setText(row.name, serverShort(server));
      setText(row.meta, statusText + (second ? ' · ' + second : ''));
      row.signal.setAttribute('data-level', String(signalLevel(server.latencyMs)));
      var ms = server.latencyMs === null ? '' : String(server.latencyMs);
      if (row.ping.getAttribute('data-ms') !== ms) {
        row.ping.setAttribute('data-ms', ms);
        row.ping.textContent = ms || DASH;
        if (ms) {
          row.ping.appendChild(span('srv__ping-unit', 'мс'));
        }
      }
    });

    setText(el.serversNote, manual ?
      'Сервер выбран вручную: если он перестанет отвечать, приложение не уйдёт на другой.' :
      'В режиме «Авто» приложение выбирает самый быстрый сервер и само уходит с того, который перестал отвечать.');
  }

  // Follows which server the tunnel runs on. Returns what the screen should
  // say about it: { switching, restoring, movedTo } (movedTo: a failover just ended).
  function trackRoute(state) {
    var url = state.server.url;
    var status = state.status;
    var result = { switching: false, restoring: false, movedTo: null };
    if (status !== 'connecting' && status !== 'connected' && status !== 'error') {
      route = { from: null, wasConnected: false, asked: false };
      return result;
    }
    if (!route.from) {
      route.from = url;
      route.wasConnected = status === 'connected';
      return result;
    }
    if (status === 'connecting') {
      result.switching = !!url && url !== route.from;
      result.restoring = route.wasConnected && url === route.from;
    } else if (status === 'connected') {
      if (url && url !== route.from && !route.asked && state.serverMode === 'auto') {
        // After a working tunnel a change can only be a failover. Before the
        // first handshake of a run it is one only if the first server is down.
        var left = state.servers.filter(function (server) { return server.url === route.from; })[0];
        if (route.wasConnected || (left && left.status === 'down')) {
          result.movedTo = serverShort(state.server);
        }
      }
      route = { from: url, wasConnected: true, asked: false };
    }
    return result;
  }

  function render(state, routeInfo) {
    var view = editingServer || state.status === 'setup' ? 'setup' : state.status === 'permission' ? 'permission' : 'tele';
    var key = view === 'tele' ? state.status : view;
    var copy = view === 'setup' && state.status !== 'setup' ? COPY.editing : COPY[state.status];
    var connected = state.status === 'connected';
    var changed = key !== sceneKey;
    var moving = routeInfo || lastRouteInfo;
    lastRouteInfo = moving;

    body.setAttribute('data-status', state.status);
    body.setAttribute('data-view', view);
    el.viewTele.hidden = view !== 'tele';
    el.viewSetup.hidden = view !== 'setup';
    el.viewPermission.hidden = view !== 'permission';
    el.serverCancel.hidden = state.status === 'setup';

    // Head
    var first = copy.a;
    var second = copy.b;
    if (state.status === 'disconnected' && view === 'tele' && !coarsePointer) {
      second = 'Один клик.';
    }
    var sub = copy.sub;
    if (state.status === 'error' && view === 'tele') {
      var headline = errorHeadline(state.error);
      first = headline.a;
      second = headline.b;
      sub = state.error ? state.error.message : '';
    } else if (state.status === 'connecting' && view === 'tele' && moving.switching) {
      sub = 'Меняю сервер.';
    } else if (state.status === 'connecting' && view === 'tele' && moving.restoring) {
      sub = 'Восстанавливаю связь.';
    } else if (connected && view === 'tele' && state.server.location) {
      sub = 'Трафик идёт через ' + state.server.location + '.';
    } else if (view === 'permission') {
      sub = '';
    }
    el.chip.className = 'chip' + (copy.tone ? ' ' + copy.tone : '');
    setText(el.chipText, copy.chip);
    setText(el.headlineA, first);
    setText(el.headlineB, second);
    setText(el.subline, sub);
    el.subline.hidden = !sub;

    // Power switch
    var on = connected || state.status === 'connecting';
    var busy = state.status === 'connecting' || state.status === 'disconnecting';
    el.powerBtn.setAttribute('aria-checked', on ? 'true' : 'false');
    el.powerBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (copy.label) {
      setText(el.powerLabel, copy.label);
    }

    // Telemetry
    updateRates(state);
    renderTimer();
    setText(el.rxTotal, connected ? formatBytes(state.rxBytes) : DASH);
    setText(el.txTotal, connected ? formatBytes(state.txBytes) : DASH);
    setText(el.rxRate, connected ? formatBytes(rates.rx) + '/с' : '');
    setText(el.txRate, connected ? formatBytes(rates.tx) + '/с' : '');
    var ip = state.assignedIp ? state.assignedIp.replace(/\/\d+$/, '') : DASH;
    setText(el.tunnelIp, ip);
    renderAuto(state);
    renderServers(state);

    // Top bar and settings sheet
    var demo = state.platform === 'demo';
    var version = state.appVersion ? (/^\d/.test(state.appVersion) ? 'v' + state.appVersion : state.appVersion) : '';
    el.demoChip.hidden = !demo;
    el.demoNote.hidden = !demo;
    el.version.hidden = demo || !version;
    setText(el.version, version);
    setText(el.infoServer, serverLabel(state.server));
    setText(el.infoEndpoint, state.server.endpoint || hostOf(state.server.url) || DASH);
    setText(el.infoIp, ip);
    setText(el.infoHandshake, connected && state.lastHandshake ? formatAgo(Date.now() - state.lastHandshake) : DASH);
    setText(el.infoVersion, demo ? 'демо' : (state.appVersion || DASH));
    el.openSite.hidden = !state.server.url;
    setText(el.permissionText, PERMISSION_TEXT[state.platform] || PERMISSION_TEXT.other);

    if (connected && !timerId) {
      timerId = global.setInterval(renderTimer, 1000);
    } else if (!connected && timerId) {
      global.clearInterval(timerId);
      timerId = 0;
    }

    // Screen readers hear every new headline, including "Меняю сервер." inside one scene
    var announcement = first + ' ' + second + (sub ? ' ' + sub : '');
    if (changed || (announcement !== lastAnnounced && state.status === 'connecting')) {
      setText(el.announcer, announcement);
      lastAnnounced = announcement;
    }
    if (changed) {
      if (sceneKey && !Strekoza.Motion.reduced && el.headline.animate) {
        el.headline.animate(
          [{ opacity: 0.2, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
          { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' }
        );
      }
    }
    applyScene(key, false);
  }

  function update(state) {
    current = state;
    var info = trackRoute(state);
    render(state, info);
    if (info.movedTo) {
      // Only the latest move is true: two quick failovers must not stack up
      if (movedToast && movedToast.parentNode) {
        movedToast.parentNode.removeChild(movedToast);
      }
      movedToast = Strekoza.toast('Сервер недоступен. Переключился на ' + info.movedTo + '.', { duration: 6000 });
      // One lap of honour for the new route
      if (sceneKey === 'connected' && !Strekoza.Motion.reduced && !doc.hidden) {
        global.clearTimeout(flybyTimer);
        flyby(geometry());
      }
    }
  }

  function refresh() {
    return VPN.getState().then(update);
  }

  /* ---- Actions --------------------------------------------------------------------- */

  function fail() {
    Strekoza.toast('Не получилось. Попробуйте ещё раз.', { tone: 'error' });
    refresh();
  }

  // Ignores accidental double activations of the same control
  function debounced() {
    var now = Date.now();
    if (now - lastTap < 350) {
      return true;
    }
    lastTap = now;
    return false;
  }

  el.powerBtn.addEventListener('click', function () {
    if (!current || debounced() || current.status === 'disconnecting') {
      return;
    }
    var on = current.status === 'connected' || current.status === 'connecting';
    (on ? VPN.disconnect() : VPN.connect()).catch(fail);
  });

  el.grantBtn.addEventListener('click', function () {
    if (!debounced()) {
      VPN.connect().catch(fail);
    }
  });

  function onAutoChange(event) {
    var enabled = event.target.checked;
    pendingAuto = { value: enabled, until: Date.now() + 1500 };
    el.autoMain.checked = enabled;
    el.autoSheet.checked = enabled;
    VPN.setAutoConnect(enabled).catch(function () {
      pendingAuto = null;
      fail();
    });
  }

  el.autoMain.addEventListener('change', onAutoChange);
  el.autoSheet.addEventListener('change', onAutoChange);

  function showServerError(message) {
    setText(el.serverError, message);
    el.serverField.classList.add('is-invalid');
    el.serverInput.setAttribute('aria-invalid', 'true');
  }

  function clearServerError() {
    el.serverField.classList.remove('is-invalid');
    el.serverInput.removeAttribute('aria-invalid');
    setText(el.serverError, '');
  }

  el.serverInput.addEventListener('input', clearServerError);

  el.viewSetup.addEventListener('submit', function (event) {
    event.preventDefault();
    clearServerError();
    el.serverSubmit.classList.add('is-loading');
    VPN.setServer(el.serverInput.value).then(function () {
      route.asked = true;
      editingServer = false;
      el.serverInput.value = '';
      return refresh();
    }, function (error) {
      showServerError(error && error.code === 'invalid_invite' ? error.message : 'Не удалось сохранить адрес. Попробуйте ещё раз.');
      el.serverInput.focus();
    }).then(function () {
      el.serverSubmit.classList.remove('is-loading');
    });
  });

  function leaveServerForm() {
    editingServer = false;
    clearServerError();
    el.serverInput.value = '';
    if (current) {
      render(current);
    }
  }

  el.serverCancel.addEventListener('click', leaveServerForm);

  /* ---- Sheets: settings and servers --------------------------------------------------- */

  var SHEETS = {
    settings: { node: el.sheet, opener: el.openSettings },
    servers: { node: el.serversSheet, opener: el.openServers }
  };

  function focusable(sheet) {
    return Array.prototype.filter.call(
      sheet.querySelectorAll('button, input, a[href]'),
      function (node) { return !node.hidden && !node.disabled && node.tabIndex >= 0; }
    );
  }

  // name: 'settings' | 'servers' | null (close). One sheet at a time.
  function setSheet(name) {
    if (name === openSheet) {
      return;
    }
    var previous = openSheet ? SHEETS[openSheet] : null;
    var next = name ? SHEETS[name] : null;
    openSheet = name;
    if (previous) {
      previous.node.classList.remove('is-open');
    }
    if (next) {
      next.node.classList.add('is-open');
    }
    el.scrim.classList.toggle('is-open', !!next);
    el.shell.setAttribute('aria-hidden', next ? 'true' : 'false');
    if ('inert' in el.shell) {
      el.shell.inert = !!next;
    }
    if (next) {
      if (current) {
        render(current);
      }
      next.node.focus();
    } else if (previous) {
      previous.opener.focus();
    }
  }

  el.openSettings.addEventListener('click', function () { setSheet('settings'); });
  el.closeSettings.addEventListener('click', function () { setSheet(null); });
  el.openServers.addEventListener('click', function () { setSheet('servers'); });
  el.closeServers.addEventListener('click', function () { setSheet(null); });
  el.scrim.addEventListener('click', function () { setSheet(null); });

  doc.addEventListener('keydown', function (event) {
    if (!openSheet) {
      return;
    }
    if (event.key === 'Escape' || event.key === 'Esc') {
      setSheet(null);
      return;
    }
    if (event.key !== 'Tab') {
      return;
    }
    // Keep keyboard focus inside the dialog
    var sheet = SHEETS[openSheet].node;
    var items = focusable(sheet);
    var first = items[0];
    var last = items[items.length - 1];
    var active = doc.activeElement;
    if (event.shiftKey && (active === first || active === sheet)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  });

  el.changeServer.addEventListener('click', function () {
    editingServer = true;
    setSheet(null);
    if (current) {
      render(current);
    }
    el.serverInput.focus();
  });

  el.openSite.addEventListener('click', function () {
    if (current && current.server.url) {
      VPN.openExternal(current.server.url).catch(fail);
    }
  });

  /* ---- Servers sheet ------------------------------------------------------------------- */

  function rowOf(target) {
    while (target && target !== el.serversList) {
      if (target.getAttribute && target.getAttribute('role') === 'radio') {
        return target;
      }
      target = target.parentNode;
    }
    return null;
  }

  el.serversList.addEventListener('click', function (event) {
    var row = rowOf(event.target);
    if (!row || !current || debounced()) {
      return;
    }
    var url = row.getAttribute('data-url');
    if (chosenUrl(current) === url) {
      return;
    }
    pendingPick = { url: url, until: Date.now() + 2500 };
    route.asked = true;            // whatever server comes next, the user asked for it
    render(current);
    VPN.selectServer(url || null).then(refresh, function () {
      pendingPick = null;
      route.asked = false;
      fail();
    });
    // The main screen shows what happens next
    global.setTimeout(function () {
      if (openSheet === 'servers') {
        setSheet(null);
      }
    }, 260);
  });

  // Radio group keys: arrows move the focus, Space or Enter (the button's own
  // click) makes the choice, so walking the list never switches the tunnel.
  el.serversList.addEventListener('keydown', function (event) {
    var row = rowOf(event.target);
    var step = { ArrowDown: 1, ArrowRight: 1, Down: 1, Right: 1, ArrowUp: -1, ArrowLeft: -1, Up: -1, Left: -1 }[event.key];
    if (!row || (!step && event.key !== 'Home' && event.key !== 'End')) {
      return;
    }
    event.preventDefault();
    var nodes = serverRows.map(function (item) { return item.node; });
    var index = nodes.indexOf(row);
    var next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : (index + step + nodes.length) % nodes.length;
    nodes[next].focus();
  });

  var refreshing = false;

  el.serversRefresh.addEventListener('click', function () {
    if (refreshing) {
      return;
    }
    refreshing = true;
    var started = Date.now();
    el.serversRefresh.classList.add('is-loading');
    el.serversRefresh.setAttribute('aria-busy', 'true');
    el.serversList.classList.add('is-refreshing');

    function finish(ok) {
      // Long enough to be seen even when the native answers at once
      global.setTimeout(function () {
        refreshing = false;
        el.serversRefresh.classList.remove('is-loading');
        el.serversRefresh.setAttribute('aria-busy', 'false');
        el.serversList.classList.remove('is-refreshing');
        if (ok) {
          setText(el.announcer, 'Серверы проверены.');
        } else {
          Strekoza.toast('Не удалось проверить серверы.', { tone: 'error' });
        }
      }, Math.max(0, 700 - (Date.now() - started)));
    }

    VPN.refreshServers().then(refresh).then(function () { finish(true); }, function () { finish(false); });
  });

  /* ---- Hardware Back (Android) ---------------------------------------------------------- */

  // True when the page consumed the press: a sheet was closed or the server
  // form was left. False lets the native side move the task to the back.
  global.__strekozaOnBack = function () {
    if (openSheet) {
      setSheet(null);
      return true;
    }
    if (editingServer && current && current.status !== 'setup') {
      leaveServerForm();
      return true;
    }
    return false;
  };

  /* ---- Boot ---------------------------------------------------------------------------- */

  global.addEventListener('resize', queueRelayout);
  el.main.addEventListener('scroll', queueRelayout);
  Strekoza.Motion.onChange(queueRelayout);
  if (doc.fonts && doc.fonts.ready) {
    doc.fonts.ready.then(queueRelayout);
  }

  VPN.subscribe(update);
  refresh().then(function () {
    if (VPN.platform === 'demo' && /[?&]sheet=servers(&|$)/.test(global.location.search)) {
      setSheet('servers');
    }
  });
})(window);
