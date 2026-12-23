/*
 * Strekoza VPN - app screen controller. Plain script, ES2017 max, no framework.
 * Everything on screen is rendered from the State delivered by window.VPN
 * (see bridge.js) with the texts of model.js; the only local UI state is "the
 * user is editing the server", "which sheet is open", the samples of the live
 * ping and the short memory needed to tell a failover from a switch the user
 * asked for and an automatic attempt from one that began with a tap. The instrument, the hero drone and the night flight behind them
 * (web/shared) follow the same state; the screen works without them too.
 *
 * window.__strekozaOnBack() is the Android hardware Back hook: it closes the
 * open sheet or leaves the server form and returns true, false otherwise.
 * In the browser demo ?sheet=servers|settings|apps|whitelist opens a sheet at load.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var Model = Strekoza.Model;
  var VPN = global.VPN;
  var body = doc.body;

  function byId(id) {
    return doc.getElementById(id);
  }

  var el = {
    shell: byId('shell'),
    version: byId('version'),
    demoChip: byId('demo-chip'),
    demoNote: byId('demo-note'),
    chip: byId('status-chip'),
    chipText: byId('status-chip-text'),
    headline: byId('headline'),
    headlineA: byId('headline-a'),
    headlineB: byId('headline-b'),
    subline: byId('subline'),
    openWhitelist: byId('open-whitelist'),
    stage: byId('stage'),
    dial: byId('dial'),
    hero: byId('hero'),
    powerBtn: byId('power-btn'),
    powerLabel: byId('power-label'),
    powerGlyph: byId('power-glyph'),
    openServers: byId('open-servers'),
    routeFlag: byId('route-flag'),
    routeTitle: byId('route-title'),
    routeMode: byId('route-mode'),
    routeSub: byId('route-sub'),
    routeMs: byId('route-ms'),
    sparkBase: byId('spark-base'),
    sparkLine: byId('spark-line'),
    sparkDot: byId('spark-dot'),
    act: byId('act'),
    actLine: byId('act-line'),
    bypassBtn: byId('bypass-btn'),
    adviceBtn: byId('advice-btn'),
    updateBtn: byId('update-btn'),
    tele: byId('tele'),
    timer: byId('timer'),
    since: byId('since'),
    rxTotal: byId('rx-total'),
    rxRate: byId('rx-rate'),
    txTotal: byId('tx-total'),
    txRate: byId('tx-rate'),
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
    auto: byId('auto'),
    adblockRow: byId('adblock-row'),
    adblock: byId('adblock'),
    openApps: byId('open-apps'),
    appsValue: byId('apps-value'),
    appsHint: byId('apps-hint'),
    tileRow: byId('tile-row'),
    addTile: byId('add-tile'),
    infoServer: byId('info-server'),
    infoEndpoint: byId('info-endpoint'),
    infoIp: byId('info-ip'),
    infoHandshake: byId('info-handshake'),
    infoVersion: byId('info-version'),
    changeServer: byId('change-server'),
    openSite: byId('open-site'),
    serversSheet: byId('servers-sheet'),
    closeServers: byId('close-servers'),
    serversList: byId('servers-list'),
    serversTest: byId('servers-test'),
    serversTestText: byId('servers-test-text'),
    serversChecked: byId('servers-checked'),
    serversOld: byId('servers-old'),
    serversNote: byId('servers-note'),
    serversOrigin: byId('servers-origin'),
    appsSheet: byId('apps-sheet'),
    closeApps: byId('close-apps'),
    appsDone: byId('apps-done'),
    whitelistSheet: byId('whitelist-sheet'),
    closeWhitelist: byId('close-whitelist'),
    whitelistWho: byId('whitelist-who'),
    whitelistWay: byId('whitelist-way'),
    whitelistWait: byId('whitelist-wait'),
    whitelistBypass: byId('whitelist-bypass'),
    whitelistRetry: byId('whitelist-retry')
  };

  var DASH = '—';
  var PING_SAMPLES = 30;

  var PERMISSION_TEXT = {
    android: 'Android один раз спросит разрешение на\u00a0VPN. Согласитесь, и дальше приложение будет подключаться само.',
    windows: 'Windows один раз попросит права администратора, чтобы установить службу туннеля. Дальше приложение подключается само.',
    linux: 'Система один раз попросит пароль администратора, чтобы настроить туннель. Дальше приложение подключается само.',
    other: 'Система один раз спросит разрешение на\u00a0VPN. Дальше приложение подключается само.'
  };

  function setText(node, value) {
    if (node.textContent !== value) {
      node.textContent = value;
    }
  }

  function span(className, textValue) {
    var node = doc.createElement('span');
    node.className = className;
    if (textValue) {
      node.textContent = textValue;
    }
    return node;
  }

  // "34 мс" with a quiet unit; a dash for a value nobody has measured
  function setMs(node, ms) {
    var value = ms === null ? '' : String(ms);
    if (node.getAttribute('data-ms') !== value) {
      node.setAttribute('data-ms', value);
      node.textContent = value || DASH;
      if (value) {
        node.appendChild(span('ms__unit', '\u00a0мс'));
      }
    }
  }

  // A round flag, or the globe for a place nobody knows
  function setFlag(node, cc) {
    var key = cc || '-';
    if (node.getAttribute('data-cc') === key) {
      return;
    }
    node.setAttribute('data-cc', key);
    node.textContent = '';
    var url = cc && Strekoza.Flags ? Strekoza.Flags.url(cc) : null;
    node.classList.toggle('flag--icon', !url);
    if (url) {
      var image = doc.createElement('img');
      image.alt = '';
      image.src = url;
      node.appendChild(image);
    } else {
      node.appendChild(Strekoza.Icons.create('globe', 'icon'));
    }
  }

  /* ---- Local UI state ---------------------------------------------------------- */

  var latest = null;             // last State from the bridge
  var current = null;            // the same as it is shown, see createAttempts in model.js
  var attempts = Model.createAttempts();
  var editingServer = false;
  var sceneKey = null;
  var rates = { rx: 0, tx: 0, sample: null };
  var pendingPick = null;        // { url ('' = auto), until } while a server choice is in flight
  var openSheet = null;          // a key of SHEETS | null
  var lastAnnounced = '';
  var movedToast = null;     // the toast about the latest failover
  // The server this run of the tunnel started on. from: its URL; wasConnected:
  // the tunnel worked there; asked: the user chose the server that follows.
  var route = { from: null, wasConnected: false, asked: false };
  var pings = Model.createPingLog(PING_SAMPLES);
  var timerId = 0;
  var lastTap = 0;
  var coarsePointer = !!(global.matchMedia && global.matchMedia('(pointer: coarse)').matches);

  /* ---- Places --------------------------------------------------------------------- */

  var places = {};               // location + name -> place, so that lookups happen once

  function placeOf(server) {
    var key = (server.location || '') + '|' + (server.name || '') + '|' + (server.url || '');
    if (!places.hasOwnProperty(key)) {
      places[key] = Model.place(server, Strekoza.Geo);
    }
    return places[key];
  }

  var home = Strekoza.Geo ? Strekoza.Geo.here() : null;   // from the time zone, never geolocation

  /* ---- Scene: instrument, hero, night flight ------------------------------------------ */

  // A picture that cannot be drawn must not take the power button with it
  function attempt(make) {
    try {
      return make();
    } catch (error) {
      if (global.console) {
        global.console.warn('Strekoza: a part of the picture is missing', error);
      }
      return null;
    }
  }

  var DIAL_MAX = 340;
  var DIAL_MAX_WIDE = 540;
  var instrument = attempt(function () {
    return Strekoza.Instrument.create(byId('instrument'), { button: el.powerBtn });
  });
  var flight = attempt(function () {
    return Strekoza.Flight.create(byId('backdrop'));
  });
  var hero = null;
  var dialSize = 0;
  var routeKey = null;

  // The dial takes what the texts above and below leave to it
  function layout() {
    if (body.getAttribute('data-view') !== 'tele') {
      return;
    }
    var wide = global.innerWidth >= 960 && global.innerHeight >= 600;
    var size = Math.floor(Math.min(
      wide ? el.stage.clientWidth : global.innerWidth * 0.86,
      el.stage.clientHeight,
      wide ? DIAL_MAX_WIDE : DIAL_MAX
    ));
    if (size > 0 && size !== dialSize) {
      dialSize = size;
      el.dial.style.setProperty('--dial', size + 'px');
      if (instrument) {
        instrument.resize();
      }
    }
  }

  // look: the status whose picture is shown, see say() in model.js
  function renderScene(state, view, look, newSample) {
    var key = view === 'tele' ? look : view;
    var place = placeOf(state.server);
    var to = place.lat === null ? null : place;
    var toKey = to ? to.lat + ',' + to.lon : '';
    if (instrument && toKey !== routeKey) {
      routeKey = toKey;
      instrument.setRoute({ from: home, to: to });
    }
    if (instrument && newSample && state.pingMs !== null) {
      instrument.pulse();
    }
    if (key === sceneKey) {
      return;
    }
    sceneKey = key;
    if (view === 'tele') {
      if (hero) {
        hero.destroy();
        hero = null;
      }
      if (instrument) {
        instrument.setStatus(look);
      }
    } else {
      hero = hero || attempt(function () {
        return Strekoza.Hero.create(el.hero);
      });
      if (hero) {
        hero.setStatus(key);
      }
    }
    if (flight) {
      flight.setActive(key === 'connected');
    }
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
    setText(el.timer, since ? Model.formatDuration(Date.now() - since) : DASH);
    setText(el.since, since ? Model.formatSince(since, Date.now()) : '');
  }

  function renderTele(state) {
    var connected = state.status === 'connected';
    updateRates(state);
    renderTimer();
    setText(el.rxTotal, connected ? Model.formatBytes(state.rxBytes) : DASH);
    setText(el.txTotal, connected ? Model.formatBytes(state.txBytes) : DASH);
    setText(el.rxRate, connected ? Model.formatBytes(rates.rx) + '/с' : '');
    setText(el.txRate, connected ? Model.formatBytes(rates.tx) + '/с' : '');
    if (connected && !timerId) {
      timerId = global.setInterval(renderTimer, 1000);
    } else if (!connected && timerId) {
      global.clearInterval(timerId);
      timerId = 0;
    }
  }

  // A switch of the settings sheet: shows the tap at once, then what the state says
  function createToggle(input, key, send) {
    var pending = null;          // { value, until } while the change is in flight
    input.addEventListener('change', function () {
      pending = { value: input.checked, until: Date.now() + 1500 };
      send(input.checked).catch(function () {
        pending = null;
        fail();
      });
    });
    return function render(state) {
      if (pending && (Date.now() >= pending.until || pending.value === state[key])) {
        pending = null;
      }
      input.checked = pending ? pending.value : state[key];
    };
  }

  var renderAuto = createToggle(el.auto, 'autoConnect', VPN.setAutoConnect);
  var renderAdblock = createToggle(el.adblock, 'adblock', VPN.setAdblock);

  function plural(n, one, few, many) {
    var tail = n % 100;
    if (tail > 10 && tail < 20) {
      return many;
    }
    tail %= 10;
    return tail === 1 ? one : tail > 1 && tail < 5 ? few : many;
  }

  function renderSettings(state) {
    var has = function (feature) { return state.features.indexOf(feature) !== -1; };
    var demo = state.platform === 'demo';
    var version = state.appVersion ? (/^\d/.test(state.appVersion) ? 'v' + state.appVersion : state.appVersion) : '';
    var place = placeOf(state.server);

    el.demoChip.hidden = !demo;
    el.demoNote.hidden = !demo;
    el.version.hidden = demo || !version;
    setText(el.version, version);

    renderAuto(state);
    el.adblockRow.hidden = !has('adblock');
    renderAdblock(state);
    el.openApps.hidden = !has('bypassApps');
    var apps = state.bypassApps;
    var direct = apps && apps.enabled ? apps.count : 0;
    setText(el.appsValue, apps && apps.enabled ? 'Вкл.' : 'Выкл.');
    setText(el.appsHint, direct ? 'Напрямую: ' + direct + '\u00a0' + plural(direct, 'приложение', 'приложения', 'приложений') + '.' : 'Для банков и Госуслуг.');
    el.tileRow.hidden = !has('tile');

    setText(el.infoServer, place.line + (state.server.name && place.line !== state.server.name && place.sub !== state.server.name ? ' · ' + state.server.name : ''));
    setText(el.infoEndpoint, state.server.endpoint || (state.server.url ? state.server.url.replace(/^https?:\/\//, '') : DASH));
    setText(el.infoIp, state.assignedIp ? state.assignedIp.replace(/\/\d+$/, '') : DASH);
    setText(el.infoHandshake, state.status === 'connected' && state.lastHandshake ? Model.formatAgo(Date.now() - state.lastHandshake) : DASH);
    setText(el.infoVersion, demo ? 'демо' : (state.appVersion || DASH));
    el.openSite.hidden = !state.server.url;
  }

  // The row on the main screen: the server in use, or the one a connection would start with
  function renderRoute(state, newSample) {
    var place = placeOf(state.server);
    var connected = state.status === 'connected';
    var entry = state.servers.filter(function (server) { return server.url === state.server.url; })[0];
    var measured = entry && entry.status !== 'down' ? entry.latencyMs : null;
    setFlag(el.routeFlag, place.cc);
    setText(el.routeTitle, place.title);
    setText(el.routeSub, place.sub);
    el.routeSub.hidden = !place.sub;
    el.routeMode.hidden = chosenUrl(state) !== '';
    var live = connected && state.pingAt !== null;
    setMs(el.routeMs, live ? state.pingMs : measured);
    el.openServers.classList.toggle('is-live', live);
    el.openServers.classList.toggle('is-unknown', !live && measured === null);
    if (newSample || !pings.values.length) {
      var line = Model.sparkline(pings.values, 64, 18, PING_SAMPLES);
      el.sparkBase.setAttribute('d', line.base);
      el.sparkLine.setAttribute('d', line.path);
      el.sparkDot.style.display = line.x === null ? 'none' : '';
      if (line.x !== null) {
        el.sparkDot.setAttribute('cx', String(line.x));
        el.sparkDot.setAttribute('cy', String(line.y));
      }
    }
  }

  /* ---- Sheet "Маршрут" ------------------------------------------------------------- */

  var serverRows = [];           // [{ url, node, title, sub, best, ms, bars }], auto row first
  var listShape = '';            // what the rows were built for
  // A ping test. asked: the user pressed the button and the state has not answered
  // yet; before: url -> what the row said when the test began at `since`; doneAt,
  // outcome: end of the last one and what it may claim, see testOutcome in model.js.
  var test = { asked: false, running: false, before: {}, since: 0, doneAt: 0, outcome: '' };

  function buildRow(url, options) {
    var node = doc.createElement('button');
    node.type = 'button';
    node.className = 'srv' + (options.city ? ' srv--city' : '');
    node.setAttribute('role', 'radio');
    node.setAttribute('data-url', url);
    var picture = span(options.city ? '' : 'flag' + (url === '' ? ' flag--icon' : ''));
    var text = span('srv__body');
    var line = span('srv__line');
    var row = { url: url, node: node, title: span('srv__title'), sub: span('srv__sub'), best: span('srv__best', 'быстрее всех'), ms: null, bars: null };
    if (url === '') {
      picture.appendChild(Strekoza.Icons.create('drone', 'icon'));
    } else if (!options.city) {
      setFlag(picture, options.cc);
    }
    // The mark of the chosen row touches the rim of the flag. "Авто" has no figures
    // on the right, so its mark stands there and leaves the drone whole.
    var mark = span('srv__mark');
    mark.appendChild(Strekoza.Icons.create('check', 'icon'));
    var side = span('srv__side');
    var badge = span('srv__picture');
    badge.appendChild(picture);
    (url === '' ? side : badge).appendChild(mark);
    text.appendChild(row.title);
    line.appendChild(row.sub);
    line.appendChild(row.best);
    text.appendChild(line);
    node.appendChild(badge);
    node.appendChild(text);
    if (url !== '') {
      row.ms = span('ms num');
      row.bars = span('bars');
      row.bars.setAttribute('aria-hidden', 'true');
      for (var i = 0; i < 4; i++) {
        row.bars.appendChild(doc.createElement('i'));
      }
      side.appendChild(row.ms);
      side.appendChild(row.bars);
    }
    node.appendChild(side);
    return row;
  }

  // Rows are rebuilt only when the servers or their order change, so focus survives updates
  function buildList(blocks) {
    var focusedUrl = doc.activeElement && el.serversList.contains(doc.activeElement) ?
      doc.activeElement.getAttribute('data-url') : null;
    serverRows = [buildRow('', {})];
    el.serversList.textContent = '';
    el.serversList.appendChild(serverRows[0].node);
    blocks.forEach(function (block) {
      var holder = el.serversList;
      if (block.country) {
        holder = doc.createElement('div');
        holder.className = 'srv-group';
        holder.setAttribute('role', 'group');
        holder.setAttribute('aria-label', block.country);
        var head = doc.createElement('div');
        head.className = 'srv-group__head';
        head.setAttribute('aria-hidden', 'true');
        var flag = span('flag');
        setFlag(flag, block.cc);
        head.appendChild(flag);
        head.appendChild(span('srv__title', block.country));
        holder.appendChild(head);
        el.serversList.appendChild(holder);
      }
      block.items.forEach(function (item) {
        var row = buildRow(item.server.url, { city: !!block.country, cc: item.place.cc });
        setText(row.title, block.country ? item.sub : item.place.title);
        setText(row.sub, block.country ? '' : item.sub);
        holder.appendChild(row.node);
        serverRows.push(row);
      });
    });
    serverRows.forEach(function (row) {
      if (row.url === focusedUrl) {
        row.node.focus();
      }
    });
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

  // The sheet says no more than the figures prove
  var OUTCOME = { silent: 'Никто не ответил', failed: 'Проверить не удалось' };

  function beginTest(state) {
    test.running = true;
    test.since = Date.now();
    test.before = {};
    state.servers.forEach(function (server) {
      test.before[server.url] = Model.reading(server);
    });
  }

  function endTest(state) {
    test.asked = false;
    test.running = false;
    test.doneAt = Date.now();
    test.outcome = Model.testOutcome(state.servers, test.before, test.since);
    setText(el.announcer, test.outcome === 'done' ? 'Пинг проверен.' : test.outcome ? OUTCOME[test.outcome] + '.' : '');
  }

  function followTest(state) {
    if (state.testing) {
      if (!test.running) {
        beginTest(state);
      }
      test.asked = false;
    } else if (test.running && !test.asked) {
      endTest(state);
    }
  }

  function renderChecked() {
    setText(el.serversChecked, test.running ? '' :
      test.outcome === 'done' ? 'Проверено ' + Model.formatAgo(Date.now() - test.doneAt) : OUTCOME[test.outcome] || '');
  }

  function renderServers(state) {
    var servers = state.servers;
    var chosen = chosenUrl(state);
    var connected = state.status === 'connected';
    var blocks = Model.arrange(servers, placeOf);
    var shape = JSON.stringify(blocks.map(function (block) {
      return [block.country, block.items.map(function (item) { return [item.server.url, item.place.line, item.sub]; })];
    }));
    // While a test runs the rows keep their places, whatever the results say
    var frozen = test.running && serverRows.length === servers.length + 1;
    if (shape !== listShape && !frozen) {
      listShape = shape;
      buildList(blocks);
    }

    var freshFrom = Model.freshFrom(servers, test.doneAt ? test.since : 0);
    var old = servers.filter(function (server) { return Model.isOld(server, freshFrom); });
    var best = Model.fastest(servers, freshFrom);
    var hasChecked = serverRows.some(function (row) { return row.url === chosen; });
    serverRows.forEach(function (row, index) {
      var checked = row.url === chosen;
      row.node.setAttribute('aria-checked', checked ? 'true' : 'false');
      // Roving tabindex: one stop for the whole group
      row.node.tabIndex = checked || (!hasChecked && index === 0) ? 0 : -1;
      if (index === 0) {
        setText(row.title, 'Авто');
        setText(row.sub, checked && connected ? 'Сейчас: ' + placeOf(state.server).line : 'Самый быстрый сервер');
        row.best.hidden = true;
        return;
      }
      var server = servers.filter(function (item) { return item.url === row.url; })[0];
      if (!server) {
        return;
      }
      var down = server.status === 'down';
      var pending = test.running && !Model.answered(server, test.before, test.since);
      row.node.classList.toggle('is-down', down);
      row.node.classList.toggle('is-old', old.indexOf(server) !== -1);
      row.node.classList.toggle('is-pending', pending);
      row.best.hidden = test.running || server.url !== best;
      row.sub.hidden = !row.sub.textContent;
      row.bars.hidden = down && !pending;
      row.bars.setAttribute('data-level', String(Model.signalLevel(server.latencyMs)));
      if (down) {
        row.ms.removeAttribute('data-ms');
        setText(row.ms, 'не отвечает');
      } else {
        setMs(row.ms, server.latencyMs);
      }
    });

    el.serversList.setAttribute('aria-busy', test.running ? 'true' : 'false');
    el.serversTest.classList.toggle('is-testing', test.running);
    setText(el.serversTestText, test.running ? 'Проверяю пинг' : 'Проверить пинг');
    renderChecked();
    // Why some figures are grey
    var beforeTunnel = connected && !!state.connectedSince && old.every(function (server) { return server.latencyAt < state.connectedSince; });
    var allOthers = servers.every(function (server) {
      return server.latencyMs === null || (server.url === state.server.url) !== (old.indexOf(server) !== -1);
    });
    el.serversOld.hidden = test.running || !old.length;
    setText(el.serversOld, beforeTunnel && allOthers ? 'Остальные серверы измерены до подключения.' :
      'Серые цифры измерены ' + (beforeTunnel ? 'до подключения.' : 'раньше.'));
    setText(el.serversNote, servers.length < 2 ?
      'Пока сервер один. Когда появятся другие, «Авто» будет выбирать самый быстрый.' :
      chosen !== '' ?
        'Сервер выбран вручную: если он перестанет отвечать, приложение не уйдёт на другой.' :
        'В режиме «Авто» приложение само уходит с сервера, который перестал отвечать.');
    el.serversOrigin.hidden = !home;
    setText(el.serversOrigin, home ? 'Точка вылета на карте взята из часового пояса: ' + home.city + '.' : '');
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
          result.movedTo = placeOf(state.server).line;
        }
      }
      route = { from: url, wasConnected: true, asked: false };
    }
    return result;
  }

  /* ---- The whole screen --------------------------------------------------------------- */

  var lastRouteInfo = { switching: false, restoring: false, movedTo: null };
  var headKey = null;            // what the headline is about: a view, a status, an error

  function render(state, routeInfo) {
    var view = editingServer || state.status === 'setup' ? 'setup' : state.status === 'permission' ? 'permission' : 'tele';
    var key = view === 'tele' ? state.status + (state.status === 'error' && state.error ? ' ' + state.error.code : '') : view;
    var first = headKey === null;
    var changed = key !== headKey;
    headKey = key;
    var moving = routeInfo || lastRouteInfo;
    lastRouteInfo = moving;
    var newSample = pings.push(state);
    var place = placeOf(state.server);
    var words = Model.say(state, {
      editing: editingServer,
      switching: moving.switching,
      restoring: moving.restoring,
      mouse: !coarsePointer,
      line: place.cc ? place.line : state.server.location || ''
    });

    body.setAttribute('data-status', words.look);
    body.setAttribute('data-view', view);
    body.setAttribute('data-error', state.status === 'error' && state.error ? state.error.code : '');
    el.viewTele.hidden = view !== 'tele';
    el.dial.hidden = view !== 'tele';
    el.viewSetup.hidden = view !== 'setup';
    el.viewPermission.hidden = view !== 'permission';
    el.hero.hidden = view === 'tele';
    el.serverCancel.hidden = state.status === 'setup';
    setText(el.permissionText, PERMISSION_TEXT[state.platform] || PERMISSION_TEXT.other);

    // Head
    el.chip.className = 'chip' + (words.tone ? ' chip--' + words.tone : '');
    setText(el.chipText, words.chip);
    setText(el.headlineA, words.a);
    setText(el.headlineB, words.b);
    setText(el.subline, words.sub);
    el.subline.hidden = !words.sub;
    el.openWhitelist.hidden = !words.help;

    // Power switch
    var on = state.status === 'connected' || state.status === 'connecting';
    el.powerBtn.setAttribute('aria-checked', on ? 'true' : 'false');
    el.powerBtn.setAttribute('aria-busy', state.status === 'connecting' || state.status === 'disconnecting' ? 'true' : 'false');
    if (words.label) {
      setText(el.powerLabel, words.label);
    }
    var glyph = words.look === 'error' ? '#sz-refresh' : '#sz-power';
    if (el.powerGlyph.getAttribute('href') !== glyph) {
      el.powerGlyph.setAttribute('href', glyph);
    }

    // What can be done takes the place of the readings, which are empty at that moment
    var bypass = words.help && state.bypassRoute;
    var retrying = !!state.error && state.error.retrying;
    el.tele.hidden = words.help || words.update;
    el.act.hidden = !words.help && !(words.update && state.server.url);
    el.act.classList.toggle('is-checking', !!state.checking);
    el.actLine.hidden = !words.help || bypass || !retrying;
    el.bypassBtn.hidden = !bypass;
    el.adviceBtn.hidden = !words.help || bypass;
    el.updateBtn.hidden = !words.update;
    el.whitelistBypass.hidden = !bypass;
    el.whitelistRetry.hidden = !words.help;
    var advice = Model.whitelistAdvice(state.networkType);
    setText(el.whitelistWho.firstElementChild, advice.who[0]);
    setText(el.whitelistWho.lastElementChild, advice.who[1]);
    setText(el.whitelistWay.firstElementChild, advice.way[0]);
    setText(el.whitelistWay.lastElementChild, advice.way[1]);
    el.whitelistWait.hidden = words.help && !retrying;

    renderTele(state);
    renderRoute(state, newSample);
    followTest(state);
    renderServers(state);
    renderSettings(state);

    // Screen readers hear every new headline, including "Меняю сервер." inside one scene
    var announcement = words.a + ' ' + words.b + (words.sub ? ' ' + words.sub : '');
    if (changed || (announcement !== lastAnnounced && state.status === 'connecting')) {
      setText(el.announcer, announcement);
      lastAnnounced = announcement;
    }
    if (changed && !first && !Strekoza.Motion.reduced && el.headline.animate) {
      el.headline.animate(
        [{ opacity: 0.2, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
        { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' }
      );
    }
    layout();
    renderScene(state, view, words.look, newSample);
  }

  function update(state) {
    latest = state;
    current = attempts.show(state);
    var info = trackRoute(state);
    render(current, info);
    if (info.movedTo) {
      // Only the latest move is true: two quick failovers must not stack up
      if (movedToast && movedToast.parentNode) {
        movedToast.parentNode.removeChild(movedToast);
      }
      movedToast = Strekoza.toast('Прежний сервер не отвечает. Новый маршрут: ' + info.movedTo + '.', { duration: 6000 });
    }
    if (openSheet === 'whitelist' && state.status === 'connected') {
      setSheet(null);            // the way is open: the news is on the main screen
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

  // An attempt the user asks for is shown as one, even if an automatic one is under
  // way behind the explanation of an error
  function start(call, bypass) {
    attempts.ask(bypass);
    update(latest);
    call().catch(fail);
  }

  el.powerBtn.addEventListener('click', function () {
    if (!current || debounced() || current.status === 'disconnecting') {
      return;
    }
    if (current.status === 'connected' || current.status === 'connecting') {
      VPN.disconnect().catch(fail);
    } else {
      start(VPN.connect);
    }
  });

  el.grantBtn.addEventListener('click', function () {
    if (!debounced()) {
      start(VPN.connect);
    }
  });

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
    attempts.ask();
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

  /* ---- White list ------------------------------------------------------------------------ */

  function bypassWhitelist() {
    if (debounced() || !current || !current.bypassRoute) {
      return;
    }
    setSheet(null);
    start(VPN.bypassWhitelist, true);
  }

  el.bypassBtn.addEventListener('click', bypassWhitelist);
  el.whitelistBypass.addEventListener('click', bypassWhitelist);
  el.whitelistRetry.addEventListener('click', function () {
    if (!debounced()) {
      setSheet(null);
      start(VPN.connect);
    }
  });
  el.adviceBtn.addEventListener('click', function () { setSheet('whitelist'); });

  /* ---- Sheets ----------------------------------------------------------------------------- */

  // parent: the sheet that comes back when this one is closed
  var SHEETS = {
    settings: { node: el.sheet, opener: el.openSettings, close: el.closeSettings, parent: null },
    servers: { node: el.serversSheet, opener: el.openServers, close: el.closeServers, parent: null },
    apps: { node: el.appsSheet, opener: el.openApps, close: el.closeApps, parent: 'settings' },
    whitelist: { node: el.whitelistSheet, opener: el.openWhitelist, close: el.closeWhitelist, parent: null }
  };
  var bypassApps = Strekoza.Apps.create({
    list: byId('apps-list'),
    search: byId('apps-search'),
    searchRow: byId('apps-search-row'),
    enabled: byId('apps-enabled')
  });
  var checkedTimer = 0;

  function focusable(sheet) {
    return Array.prototype.filter.call(
      sheet.querySelectorAll('button, input, a[href]'),
      function (node) { return node.offsetParent !== null && !node.disabled && node.tabIndex >= 0; }
    );
  }

  function saveApps() {
    bypassApps.save().catch(fail);
  }

  // name: a key of SHEETS or null (close). One sheet at a time.
  function setSheet(name) {
    if (name === openSheet) {
      return;
    }
    var previous = openSheet ? SHEETS[openSheet] : null;
    var next = name ? SHEETS[name] : null;
    var back = !!previous && previous.parent === name;
    if (openSheet === 'apps') {
      saveApps();
    }
    if (openSheet === 'servers' && test.outcome !== 'done') {
      test.outcome = '';         // yesterday's failure is no news
    }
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
    global.clearInterval(checkedTimer);
    if (name === 'servers') {
      checkedTimer = global.setInterval(renderChecked, 5000);
    }
    if (next) {
      if (current) {
        render(current);
      }
      if (back && next.node.contains(previous.opener)) {
        previous.opener.focus();
      } else {
        next.node.scrollTop = 0;
        next.node.focus();
        if (name === 'servers') {
          var chosen = el.serversList.querySelector('[aria-checked="true"]');
          if (chosen) {
            chosen.scrollIntoView({ block: 'nearest' });
          }
        }
      }
    } else if (previous) {
      var opener = previous.parent ? SHEETS[previous.parent].opener : previous.opener;
      (opener.offsetParent === null ? el.powerBtn : opener).focus();
    }
  }

  function closeSheet() {
    setSheet(openSheet ? SHEETS[openSheet].parent : null);
  }

  Object.keys(SHEETS).forEach(function (name) {
    SHEETS[name].opener.addEventListener('click', function () { setSheet(name); });
    SHEETS[name].close.addEventListener('click', closeSheet);
  });

  // On phones a sheet follows the finger on its head and closes when pulled down
  var PULL_CLOSES = 80;          // px

  function makePullable(node) {
    var from = null;
    var way = 0;

    function release() {
      if (from === null) {
        return;
      }
      from = null;
      node.style.transition = '';
      node.style.transform = '';
      if (way > PULL_CLOSES) {
        closeSheet();
      }
    }

    node.addEventListener('touchstart', function (event) {
      var part = event.target.closest('.sheet__handle, .sheet__head');
      if (!part || event.target.closest('button') || event.touches.length > 1 || global.innerWidth >= 600) {
        return;
      }
      from = event.touches[0].clientY;
      way = 0;
    });
    node.addEventListener('touchmove', function (event) {
      if (from !== null) {
        way = Math.max(0, event.touches[0].clientY - from);
        node.style.transition = 'none';
        node.style.transform = 'translateY(' + way + 'px)';
      }
    });
    node.addEventListener('touchend', release);
    node.addEventListener('touchcancel', function () {
      way = 0;
      release();
    });
  }

  Object.keys(SHEETS).forEach(function (name) { makePullable(SHEETS[name].node); });

  el.openApps.addEventListener('click', function () { bypassApps.open(current && current.bypassApps); });
  el.appsDone.addEventListener('click', closeSheet);
  el.scrim.addEventListener('click', function () { setSheet(null); });

  // The app may be closed right from the list of apps
  doc.addEventListener('visibilitychange', function () {
    if (doc.hidden && openSheet === 'apps') {
      saveApps();
    }
  });

  doc.addEventListener('keydown', function (event) {
    if (!openSheet) {
      return;
    }
    if (event.key === 'Escape' || event.key === 'Esc') {
      closeSheet();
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

  function openSite() {
    if (current && current.server.url) {
      VPN.openExternal(current.server.url).catch(fail);
    }
  }

  el.openSite.addEventListener('click', openSite);
  el.updateBtn.addEventListener('click', openSite);

  el.addTile.addEventListener('click', function () {
    if (!debounced()) {
      VPN.addTile().catch(fail);
    }
  });

  /* ---- Choice of a server ------------------------------------------------------------------- */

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
    attempts.ask();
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

  var TEST_ANSWER_MS = 1500;     // a native that never says "testing" is done by then

  el.serversTest.addEventListener('click', function () {
    if (test.running || !current) {
      return;
    }
    test.asked = true;
    beginTest(current);
    render(current);
    VPN.testServers().then(refresh).then(function () {
      global.setTimeout(function () {
        if (test.asked) {
          endTest(current);
          render(current);
        }
      }, TEST_ANSWER_MS);
    }, function () {
      test.asked = false;
      test.running = false;
      render(current);
      Strekoza.toast('Не удалось проверить пинг.', { tone: 'error' });
    });
  });

  /* ---- Hardware Back (Android) ---------------------------------------------------------- */

  // True when the page consumed the press: a sheet was closed or the server
  // form was left. False lets the native side move the task to the back.
  global.__strekozaOnBack = function () {
    if (openSheet) {
      closeSheet();
      return true;
    }
    if (editingServer && current && current.status !== 'setup') {
      leaveServerForm();
      return true;
    }
    return false;
  };

  /* ---- Boot ---------------------------------------------------------------------------- */

  global.addEventListener('resize', layout);
  if (global.ResizeObserver) {
    new global.ResizeObserver(layout).observe(el.stage);
  }
  if (doc.fonts && doc.fonts.ready) {
    doc.fonts.ready.then(layout);
  }

  VPN.subscribe(update);
  refresh().then(function () {
    var wanted = VPN.platform === 'demo' ? /[?&]sheet=([a-z]+)/.exec(global.location.search) : null;
    if (wanted && SHEETS.hasOwnProperty(wanted[1])) {
      if (wanted[1] === 'apps') {
        bypassApps.open(current.bypassApps);
      }
      setSheet(wanted[1]);
    }
  });
})(window);
