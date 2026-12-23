/*
 * Strekoza VPN - app screen controller. Plain script, ES2017 max, no framework.
 * Everything on screen is rendered from the State delivered by window.VPN
 * (see bridge.js) with the texts of model.js; the only local UI state is "the
 * user is editing the server", "which page or sheet is open", the samples of the live
 * ping and the short memory needed to tell a failover from a switch the user
 * asked for and an automatic attempt from one that began with a tap. The light and
 * the drone around the button (scene.js) follow the same state; the screen works
 * without them too.
 *
 * window.__strekozaOnBack() is the Android hardware Back hook: it closes the open
 * sheet, returns to the first page or leaves the server form and returns true, false
 * otherwise. In the browser demo ?sheet=servers|settings|direct|whitelist opens a page
 * or a sheet at load.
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
    demoNote: byId('demo-note'),
    chip: byId('status-chip'),
    chipText: byId('status-chip-text'),
    headline: byId('headline'),
    headlineA: byId('headline-a'),
    headlineB: byId('headline-b'),
    subline: byId('subline'),
    openWhitelist: byId('open-whitelist'),
    openPause: byId('open-pause'),
    endPause: byId('end-pause'),
    pauseSheet: byId('pause-sheet'),
    closePause: byId('close-pause'),
    lengths: byId('lengths'),
    pauseText: byId('pause-text'),
    pauseDirect: byId('pause-direct'),
    pauseDirectRow: byId('pause-direct-row'),
    timerName: byId('timer-name'),
    stage: byId('stage'),
    dial: byId('dial'),
    pad: byId('pad'),
    powerBtn: byId('power-btn'),
    powerLabel: byId('power-label'),
    powerGlyph: byId('power-glyph'),
    picks: byId('picks'),
    act: byId('act'),
    actLine: byId('act-line'),
    actText: byId('act-text'),
    bypassBtn: byId('bypass-btn'),
    adviceBtn: byId('advice-btn'),
    checkBtn: byId('check-btn'),
    updateBtn: byId('update-btn'),
    tele: byId('tele'),
    timer: byId('timer'),
    session: byId('session'),
    wireCell: byId('wire-cell'),
    wireName: byId('wire-name'),
    wire: byId('wire'),
    wireWords: byId('wire-words'),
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
    tabs: byId('tabs'),
    settingsPage: byId('settings-page'),
    serversPage: byId('servers-page'),
    auto: byId('auto'),
    adblockRow: byId('adblock-row'),
    adblock: byId('adblock'),
    holdRow: byId('hold-row'),
    hold: byId('hold'),
    openDirect: byId('open-direct'),
    directValue: byId('direct-value'),
    directHint: byId('direct-hint'),
    tileRow: byId('tile-row'),
    addTile: byId('add-tile'),
    helpGroup: byId('help-group'),
    openAlways: byId('open-always'),
    copyReport: byId('copy-report'),
    infoServer: byId('info-server'),
    infoHandshake: byId('info-handshake'),
    infoVersion: byId('info-version'),
    changeServer: byId('change-server'),
    openSite: byId('open-site'),
    serversList: byId('servers-list'),
    serversTest: byId('servers-test'),
    serversTestText: byId('servers-test-text'),
    serversChecked: byId('servers-checked'),
    serversOld: byId('servers-old'),
    serversNote: byId('servers-note'),
    directSheet: byId('direct-sheet'),
    closeDirect: byId('close-direct'),
    directStop: byId('direct-stop'),
    directSystem: byId('direct-system'),
    directDone: byId('direct-done'),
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

  // The words on screen are kept in data-text: while they are deciphered the node holds
  // single letters. The first place is there at once.
  function setDecoded(node, value, delay) {
    var before = node.getAttribute('data-text');
    if (before === value) {
      return;
    }
    node.setAttribute('data-text', value);
    if (before === null) {
      node.textContent = value;
    } else {
      Strekoza.Cipher.decode(node, value, delay);
    }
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
  var wish = Model.createWish();
  var sessionMs = Model.createSessionClock();
  var editingServer = false;
  var sceneKey = null;
  var rates = { rx: 0, tx: 0, sample: null };
  var pendingPick = null;        // { url ('' = auto), until } while a server choice is in flight
  var page = 'home';             // a key of PAGES
  var openSheet = null;          // a key of SHEETS | null
  var lastAnnounced = '';
  var movedToast = null;     // the toast about the latest failover
  // The server this run of the tunnel started on. from: its URL; wasConnected:
  // the tunnel worked there; asked: the user chose the server that follows.
  var route = { from: null, wasConnected: false, asked: false };
  var pings = Model.createPingLog(PING_SAMPLES);
  var timerId = 0;
  var lastTap = 0;
  var feltStatus = null;         // the status the hand was last told about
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

  // The server of the state in the words of the list
  function inUse(state) {
    var listed = Model.describe(state.servers, placeOf).filter(function (row) { return row.server.url === state.server.url; })[0];
    return listed || Model.describe([state.server], placeOf)[0];
  }

  /* ---- Scene ------------------------------------------------------------------------- */

  var DIAL_MAX = 340;
  var DIAL_MAX_WIDE = 560;
  var dialSize = 0;
  var scene = null;
  var wire = Strekoza.Cipher.createWire(el.wire);

  // A picture that cannot be drawn must not take the power button with it
  try {
    scene = Strekoza.Scene.create({
      backdrop: byId('backdrop'),
      far: byId('far'),
      near: byId('near'),
      head: byId('head'),
      emblem: byId('emblem'),
      stage: el.stage,
      dial: el.dial,
      button: el.powerBtn,
      pad: el.pad
    });
  } catch (error) {
    body.classList.add('no-neon');
    if (global.console) {
      global.console.warn('Strekoza: a part of the picture is missing', error);
    }
  }

  // On a short screen long texts and the buttons below need the room more than the picture
  // above them: it gives up as much as they lack, for nothing may end up under the tabs
  function makeRoom() {
    var main = byId('main');
    var emblem = byId('emblem');
    emblem.style.height = '';
    var lacking = main.scrollHeight - main.clientHeight;
    if (lacking > 0) {
      emblem.style.height = Math.max(0, emblem.offsetHeight - lacking - 1) + 'px';   // - 1: halves of a pixel
    }
  }

  // The dial takes what the texts above and below leave to it; the outer tenth is empty
  function layout() {
    if (body.getAttribute('data-view') === 'tele') {
      makeRoom();
      var wide = global.innerWidth >= 960 && global.innerHeight >= 600;
      var size = Math.floor(Math.min(
        wide ? el.stage.clientWidth : global.innerWidth * 0.88,
        el.stage.clientHeight / 0.92,
        wide ? DIAL_MAX_WIDE : DIAL_MAX
      ));
      if (size > 0 && size !== dialSize) {
        dialSize = size;
        el.dial.style.setProperty('--dial', size + 'px');
      }
    }
    if (scene) {
      scene.layout();
    }
  }

  // look: the status whose picture is shown, see say() in model.js
  function renderScene(state, view, look, newSample) {
    if (!scene) {
      return;
    }
    scene.show(view === 'tele' ? look : view);
    scene.flow(rates.rx, rates.tx);
    if (newSample && state.pingMs !== null) {
      scene.ping();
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
    // States also come for a new ping: the same counters are no pause in the traffic
    var same = state.rxBytes === last.rx && state.txBytes === last.tx;
    if (dt < (same ? 3 : 0.4)) {
      return;
    }
    rates.rx = (state.rxBytes - last.rx) / dt;
    rates.tx = (state.txBytes - last.tx) / dt;
    rates.sample = { t: now, rx: state.rxBytes, tx: state.txBytes };
  }

  function renderTimer() {
    var since = current && current.status === 'connected' ? current.connectedSince : null;
    var until = current && current.status === 'disconnected' ? current.pausedUntil : null;
    el.session.hidden = !since && !until;
    setText(el.timerName, until ? 'Осталось' : 'Сессия');
    setText(el.timer, since ? Model.formatDuration(sessionMs(since, Date.now(), global.performance.now())) :
      until ? Model.formatDuration(until - Date.now() + 999).replace(/^00:/, '') : '');
  }

  var reached = { url: null, share: 0 };   // the part of the line that was cipher in this attempt

  function renderTele(state) {
    var connected = state.status === 'connected';
    updateRates(state);
    renderTimer();
    // The more traffic, the livelier the cipher; no figures
    var seen = Model.seen(state);
    var busy = Strekoza.Neon.level(Math.max(rates.rx, rates.tx));
    var share = seen ? seen.share : 0;
    if (state.status === 'connecting' && !state.step && reached.url === state.server.url) {
      share = Math.max(share, reached.share);   // between two steps nothing is lost
    }
    reached = { url: state.server.url, share: state.status === 'connecting' ? share : 0 };
    el.wireCell.classList.toggle('is-mute', !seen);
    if (!seen) {
      wire.show({ plain: '', share: 0, busy: 0 });
    } else {
      setText(el.wireName, seen.label);
      wire.show({ plain: seen.plain, share: share, busy: connected ? 0.03 + busy * 0.3 : 0.45 });
      setText(el.wireWords, seen.share === 1 ? 'только шифр' : seen.plain);
    }
    if (scene) {
      scene.key(share);
    }
    var ticking = connected || !!state.pausedUntil;
    if (ticking && !timerId) {
      timerId = global.setInterval(renderTimer, 1000);
    } else if (!ticking && timerId) {
      global.clearInterval(timerId);
      timerId = 0;
    }
  }

  // A switch of the settings: shows the tap at once, then what the state says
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
  var renderHold = createToggle(el.hold, 'holdOnBreak', VPN.setHoldOnBreak);

  function renderSettings(state) {
    var has = function (feature) { return state.features.indexOf(feature) !== -1; };
    var demo = state.platform === 'demo';
    var version = state.appVersion ? (/^\d/.test(state.appVersion) ? 'v' + state.appVersion : state.appVersion) : '';

    el.demoNote.hidden = !demo;
    setText(el.version, demo ? 'демо' : version);

    renderAuto(state);
    el.adblockRow.hidden = !has('adblock');
    renderAdblock(state);
    el.holdRow.hidden = !has('hold');
    renderHold(state);
    el.openDirect.hidden = !has('direct') || !state.direct;
    setText(el.directValue, state.direct && state.direct.enabled ? 'Вкл.' : 'Выкл.');
    setText(el.directHint, Model.directHint(state.direct));
    var blocked = !!state.direct && state.direct.blocked;
    el.directStop.hidden = !blocked;
    el.directSheet.classList.toggle('is-blocked', blocked);
    el.directSystem.hidden = !has('alwaysOn');
    el.tileRow.hidden = !has('tile');
    el.openAlways.hidden = !has('alwaysOn');
    el.copyReport.hidden = !has('report');
    el.helpGroup.hidden = !has('alwaysOn') && !has('report');

    setText(el.infoServer, inUse(state).line);
    setText(el.infoHandshake, state.status === 'connected' && state.lastHandshake ? Model.formatAgo(Date.now() - state.lastHandshake) : DASH);
    setText(el.infoVersion, demo ? 'демо' : (state.appVersion || DASH));
    el.openSite.hidden = !Model.hasSite(state.server.url);
  }

  /* ---- Servers under the button ------------------------------------------------------ */

  var picks = [];                // [{ url, node, title, sub, ms }], "Авто" first
  var picksShape = '';           // what the cards were built for
  var spark = createSpark();     // the last pings, on the card of the server in use

  function createSpark() {
    var SVG = 'http://www.w3.org/2000/svg';
    var node = doc.createElementNS(SVG, 'svg');
    var parts = { node: node };
    node.setAttribute('class', 'spark');
    node.setAttribute('viewBox', '0 0 64 18');
    node.setAttribute('preserveAspectRatio', 'none');
    node.setAttribute('aria-hidden', 'true');
    ['base', 'line'].forEach(function (name) {
      parts[name] = doc.createElementNS(SVG, 'path');
      parts[name].setAttribute('class', 'spark__' + name);
      node.appendChild(parts[name]);
    });
    return parts;
  }

  function buildPick(url, cc) {
    var node = doc.createElement('button');
    node.type = 'button';
    node.className = 'pick' + (url === '' ? ' pick--auto' : '');
    node.setAttribute('role', 'radio');
    node.setAttribute('data-url', url);
    var top = span('pick__top');
    var picture = span('flag' + (url === '' ? ' flag--icon' : ''));
    var pick = { url: url, node: node, title: span('pick__title'), sub: span('pick__sub'), ms: null };
    top.appendChild(picture);
    if (url === '') {
      picture.appendChild(Strekoza.Icons.create('bolt', 'icon'));
    } else {
      setFlag(picture, cc);
      pick.ms = span('ms num');
      top.appendChild(pick.ms);
    }
    node.appendChild(top);
    node.appendChild(pick.title);
    node.appendChild(pick.sub);
    return pick;
  }

  // One tap chooses; the frame marks the choice, the light the server that is in use
  function renderPicks(state, newSample) {
    var chosen = chosenUrl(state);
    var listed = Model.describe(state.servers.length ? state.servers : state.server.url ? [state.server] : [], placeOf);
    var shape = JSON.stringify(listed.map(function (row) { return [row.server.url, row.place.cc]; }));
    if (shape !== picksShape || !picks.length) {
      var focused = doc.activeElement && el.picks.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-url') : null;
      picksShape = shape;
      picks = [buildPick('', null)].concat(listed.map(function (row) { return buildPick(row.server.url, row.place.cc); }));
      el.picks.textContent = '';
      el.picks.classList.toggle('is-long', picks.length > 3);
      picks.forEach(function (pick) {
        el.picks.appendChild(pick.node);
        if (pick.url === focused) {
          pick.node.focus();
        }
      });
    }
    var active = state.status === 'connected' || state.status === 'connecting';
    var live = state.status === 'connected' && state.pingAt !== null;
    var known = picks.some(function (pick) { return pick.url === chosen; });
    picks.forEach(function (pick, index) {
      var checked = pick.url === chosen;
      var used = index > 0 && active && pick.url === state.server.url;
      if (checked && pick.node.getAttribute('aria-checked') !== 'true' && pick.node.scrollIntoView && picks.length > 3) {
        el.picks.scrollLeft = pick.node.offsetLeft - (el.picks.clientWidth - pick.node.offsetWidth) / 2;
      }
      pick.node.setAttribute('aria-checked', checked ? 'true' : 'false');
      pick.node.tabIndex = checked || (!known && index === 0) ? 0 : -1;
      pick.node.classList.toggle('is-used', used);
      if (index === 0) {
        setText(pick.title, 'Авто');
        setText(pick.sub, 'Быстрейший');
        return;
      }
      var row = listed[index - 1];
      var server = row.server;
      var down = server.status === 'down' && !(used && live);
      pick.node.classList.toggle('is-down', down);
      setText(pick.title, row.place.title);
      setText(pick.sub, down ? 'Не отвечает' : row.sub);
      setMs(pick.ms, down ? null : used && live ? state.pingMs : typeof server.latencyMs === 'number' ? server.latencyMs : null);
      if (used && spark.node.parentNode !== pick.node) {
        pick.node.appendChild(spark.node);
      }
    });
    spark.node.style.visibility = live ? '' : 'hidden';
    if (newSample || !pings.values.length) {
      var line = Model.sparkline(pings.values, 64, 18, PING_SAMPLES);
      spark.base.setAttribute('d', line.base);
      spark.line.setAttribute('d', line.path);
    }
  }

  /* ---- Page "Серверы" -------------------------------------------------------------- */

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
      picture.appendChild(Strekoza.Icons.create('bolt', 'icon'));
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

  // The page says no more than the figures prove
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
        setText(row.sub, checked && connected ? 'Сейчас: ' + inUse(state).line : 'Самый быстрый сервер');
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
          result.movedTo = inUse(state).line;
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
    var key = view === 'tele' ? state.status + (state.status === 'error' && state.error ? ' ' + state.error.code : state.pausedUntil ? ' pause' : '') : view;
    var changed = key !== headKey;
    headKey = key;
    var moving = routeInfo || lastRouteInfo;
    lastRouteInfo = moving;
    var newSample = pings.push(state);
    var used = inUse(state);
    var words = Model.say(state, {
      editing: editingServer,
      switching: moving.switching,
      restoring: moving.restoring,
      mouse: !coarsePointer,
      line: used.place.cc || Model.label(used.server.location) ? used.line : ''
    });

    body.setAttribute('data-status', words.look);
    body.setAttribute('data-view', view);
    body.setAttribute('data-error', state.status === 'error' && state.error ? state.error.code : '');
    el.viewTele.hidden = view !== 'tele';
    el.dial.hidden = view !== 'tele';
    el.viewSetup.hidden = view !== 'setup';
    el.viewPermission.hidden = view !== 'permission';
    el.serverCancel.hidden = state.status === 'setup';
    setText(el.permissionText, PERMISSION_TEXT[state.platform] || PERMISSION_TEXT.other);

    // Head
    el.chip.className = 'chip' + (words.tone ? ' chip--' + words.tone : '');
    setText(el.chipText, words.chip);
    setDecoded(el.headlineA, words.a);
    setDecoded(el.headlineB, words.b, 0.06);
    setText(el.subline, words.sub);
    el.subline.hidden = !words.sub;
    el.openWhitelist.hidden = !words.help;
    el.openPause.hidden = view !== 'tele' || state.status !== 'connected' || state.features.indexOf('pause') === -1;
    el.endPause.hidden = view !== 'tele' || state.status !== 'disconnected' || !state.pausedUntil;
    setText(el.pauseText, Model.pauseText(state));
    el.pauseDirectRow.hidden = state.features.indexOf('direct') === -1 || !state.direct || state.direct.blocked;

    // Power switch: the word, the picture and the tap say the same, see isOn() in model.js
    var on = Model.isOn(state);
    el.powerBtn.setAttribute('aria-checked', on ? 'true' : 'false');
    el.powerBtn.setAttribute('aria-busy', state.status === 'connecting' || state.status === 'disconnecting' ? 'true' : 'false');
    if (words.label) {
      setText(el.powerLabel, words.label);
    }
    var glyph = words.look === 'error' && !on ? '#sz-refresh' : '#sz-power';
    if (el.powerGlyph.getAttribute('href') !== glyph) {
      el.powerGlyph.setAttribute('href', glyph);
    }

    // What can be done takes the place of the readings, which are empty at that moment
    var bypass = words.help && state.bypassRoute;
    el.tele.hidden = words.help || words.update || !!words.wait;
    el.act.hidden = !words.help && !words.wait && !(words.update && Model.hasSite(state.server.url));
    el.act.classList.toggle('is-checking', !!state.checking);
    el.act.classList.toggle('act--row', !!words.wait && !words.help);
    el.actLine.hidden = !words.wait || bypass;
    setText(el.actText, words.wait);
    el.bypassBtn.hidden = !bypass;
    el.adviceBtn.hidden = !words.help || bypass;
    el.checkBtn.hidden = !words.wait || bypass;
    el.updateBtn.hidden = !words.update;
    el.whitelistBypass.hidden = !bypass;
    el.whitelistRetry.hidden = !words.help;
    var advice = Model.whitelistAdvice(state.networkType);
    setText(el.whitelistWho.firstElementChild, advice.who[0]);
    setText(el.whitelistWho.lastElementChild, advice.who[1]);
    setText(el.whitelistWay.firstElementChild, advice.way[0]);
    setText(el.whitelistWay.lastElementChild, advice.way[1]);
    el.whitelistWait.hidden = words.help && !words.wait;

    renderTele(state);
    renderPicks(state, newSample);
    followTest(state);
    renderServers(state);
    renderSettings(state);

    // Screen readers hear every new headline, including "Меняю сервер." inside one scene
    var announcement = words.a + ' ' + words.b + (words.sub ? ' ' + words.sub : '');
    if (changed || (announcement !== lastAnnounced && state.status === 'connecting')) {
      setText(el.announcer, announcement);
      lastAnnounced = announcement;
    }
    layout();
    renderScene(state, view, words.look, newSample);
  }

  function update(state) {
    latest = state;
    current = attempts.show(wish.show(state));
    // The hand is told what the eye sees: automatic attempts behind an error are no news
    if (feltStatus && feltStatus !== current.status && (current.status === 'connected' || current.status === 'error')) {
      VPN.haptic(current.status === 'connected' ? 'on' : 'error');
    }
    feltStatus = current.status;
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

  // Shows the wish of the last tap at once, and the truth if the native does not follow
  function follow(call) {
    update(latest);
    global.setTimeout(function () { update(latest); }, wish.LASTS_MS + 20);
    call().catch(function () {
      wish.drop();
      fail();
    });
  }

  // An attempt the user asks for is shown as one, even if an automatic one is under
  // way behind the explanation of an error
  function start(call, bypass) {
    wish.on();
    attempts.ask(bypass);
    follow(call);
  }

  el.powerBtn.addEventListener('click', function () {
    var on = current ? wish.ask() : null;
    VPN.haptic('tap');           // for a tap to ignore as well: it was felt, the button works
    if (on === null) {
      return;
    }
    if (scene) {
      scene.press(on);
    }
    if (on) {
      start(VPN.connect);
    } else {
      follow(VPN.disconnect);
    }
  });

  el.grantBtn.addEventListener('click', function () {
    if (!debounced()) {
      start(VPN.connect);
    }
  });

  // The client tries again by itself; this is for those who do not want to wait for it
  el.checkBtn.addEventListener('click', function () {
    if (!debounced()) {
      VPN.haptic('tap');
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

  /* ---- Pause ------------------------------------------------------------------------------ */

  el.lengths.addEventListener('click', function (event) {
    var button = event.target.closest('[data-minutes]');
    if (!button || debounced()) {
      return;
    }
    setSheet(null);
    VPN.haptic('tap');
    if (current && current.status === 'connected') {
      wish.ask();
    }
    follow(function () { return VPN.pause(Number(button.getAttribute('data-minutes'))); });
  });

  el.endPause.addEventListener('click', function () {
    if (!debounced()) {
      VPN.haptic('tap');
      VPN.disconnect().catch(fail);
    }
  });

  el.pauseDirect.addEventListener('click', function () {
    setSheet(null);
    setPage('settings');
    direct.open(current.direct);
    setSheet('direct');
  });

  /* ---- Pages ------------------------------------------------------------------------------ */

  var PAGES = { home: el.shell, servers: el.serversPage, settings: el.settingsPage };
  var tabs = Array.prototype.slice.call(el.tabs.querySelectorAll('[data-page]'));
  var checkedTimer = 0;

  // Out of reach for the finger, the keyboard and the screen reader
  function shut(node, on) {
    node.setAttribute('aria-hidden', on ? 'true' : 'false');
    if ('inert' in node) {
      node.inert = on;
    }
  }

  function reachable() {
    Object.keys(PAGES).forEach(function (name) { shut(PAGES[name], !!openSheet || name !== page); });
    shut(el.tabs, !!openSheet);
  }

  function setPage(name) {
    if (name === 'home' && editingServer && current && current.status !== 'setup') {
      leaveServerForm();
    }
    if (name === page) {
      return;
    }
    VPN.haptic('tap');
    if (page === 'servers' && test.outcome !== 'done') {
      test.outcome = '';         // yesterday's failure is no news
    }
    page = name;
    body.setAttribute('data-page', name);
    tabs.forEach(function (tab) {
      if (tab.getAttribute('data-page') === name) {
        tab.setAttribute('aria-current', 'page');
      } else {
        tab.removeAttribute('aria-current');
      }
    });
    Object.keys(PAGES).forEach(function (key) {
      if (key !== 'home') {
        PAGES[key].classList.toggle('is-open', key === name);
      }
    });
    reachable();
    global.clearInterval(checkedTimer);
    if (name === 'servers') {
      checkedTimer = global.setInterval(renderChecked, 5000);
    }
    if (current) {
      render(current);
    }
    if (name !== 'home') {
      PAGES[name].scrollTop = 0;
    }
  }

  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () { setPage(tab.getAttribute('data-page')); });
  });

  /* ---- Sheets ----------------------------------------------------------------------------- */

  var SHEETS = {
    pause: { node: el.pauseSheet, opener: el.openPause, close: el.closePause },
    direct: { node: el.directSheet, opener: el.openDirect, close: el.closeDirect },
    whitelist: { node: el.whitelistSheet, opener: el.openWhitelist, close: el.closeWhitelist }
  };
  var direct = Strekoza.Direct.create({
    sheet: el.directSheet,
    enabled: byId('direct-enabled'),
    search: byId('direct-search'),
    message: byId('direct-message'),
    sets: byId('direct-sets'),
    ownForm: byId('own-form'),
    ownInput: byId('own-input'),
    ownError: byId('own-error'),
    ownList: byId('own-list'),
    apps: byId('direct-apps')
  });

  function focusable(sheet) {
    return Array.prototype.filter.call(
      sheet.querySelectorAll('button, input, a[href]'),
      function (node) { return node.offsetParent !== null && !node.disabled && node.tabIndex >= 0; }
    );
  }

  function saveDirect() {
    direct.save().catch(fail);
  }

  // name: a key of SHEETS or null (close). One sheet at a time.
  function setSheet(name) {
    if (name === openSheet) {
      return;
    }
    var previous = openSheet ? SHEETS[openSheet] : null;
    var next = name ? SHEETS[name] : null;
    if (openSheet === 'direct') {
      saveDirect();
    }
    openSheet = name;
    if (previous) {
      previous.node.classList.remove('is-open');
    }
    if (next) {
      next.node.classList.add('is-open');
    }
    el.scrim.classList.toggle('is-open', !!next);
    reachable();
    if (next) {
      if (current) {
        render(current);
      }
      next.node.scrollTop = 0;
      next.node.focus();
    } else if (previous) {
      (previous.opener.offsetParent === null ? el.powerBtn : previous.opener).focus();
    }
  }

  function closeSheet() {
    setSheet(null);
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

  el.openDirect.addEventListener('click', function () { direct.open(current.direct); });
  el.directDone.addEventListener('click', function () {
    if (direct.finish()) {
      closeSheet();
    }
  });
  el.directSystem.addEventListener('click', openVpnSettings);
  el.scrim.addEventListener('click', closeSheet);

  // The app may be closed right from the white list
  doc.addEventListener('visibilitychange', function () {
    if (doc.hidden && openSheet === 'direct') {
      saveDirect();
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
    setPage('home');
    editingServer = true;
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

  function openVpnSettings() {
    if (!debounced()) {
      VPN.openVpnSettings().catch(fail);
    }
  }

  el.openAlways.addEventListener('click', openVpnSettings);

  el.copyReport.addEventListener('click', function () {
    if (!debounced()) {
      VPN.copyReport().catch(fail);
    }
  });

  /* ---- Choice of a server ------------------------------------------------------------------- */

  function radioOf(target, holder) {
    var node = target.closest ? target.closest('[role="radio"]') : null;
    return node && holder.contains(node) ? node : null;
  }

  // Returns true when the choice changed
  function pickServer(url) {
    if (!current || chosenUrl(current) === url || debounced()) {
      return false;
    }
    pendingPick = { url: url, until: Date.now() + 2500 };
    VPN.haptic('tap');
    route.asked = true;            // whatever server comes next, the user asked for it
    attempts.ask();
    render(current);
    VPN.selectServer(url || null).then(refresh, function () {
      pendingPick = null;
      route.asked = false;
      fail();
    });
    return true;
  }

  // Radio group keys: arrows move the focus, Space or Enter (the button's own
  // click) makes the choice, so walking the list never switches the tunnel.
  function walk(event, holder) {
    var node = radioOf(event.target, holder);
    var step = { ArrowDown: 1, ArrowRight: 1, Down: 1, Right: 1, ArrowUp: -1, ArrowLeft: -1, Up: -1, Left: -1 }[event.key];
    if (!node || (!step && event.key !== 'Home' && event.key !== 'End')) {
      return;
    }
    event.preventDefault();
    var nodes = Array.prototype.slice.call(holder.querySelectorAll('[role="radio"]'));
    var next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : (nodes.indexOf(node) + step + nodes.length) % nodes.length;
    nodes[next].focus();
  }

  el.picks.addEventListener('keydown', function (event) { walk(event, el.picks); });
  el.serversList.addEventListener('keydown', function (event) { walk(event, el.serversList); });

  el.picks.addEventListener('click', function (event) {
    var node = radioOf(event.target, el.picks);
    if (node) {
      pickServer(node.getAttribute('data-url'));
    }
  });

  el.serversList.addEventListener('click', function (event) {
    var node = radioOf(event.target, el.serversList);
    if (node && pickServer(node.getAttribute('data-url'))) {
      // The first page shows what happens next
      global.setTimeout(function () {
        if (page === 'servers') {
          setPage('home');
        }
      }, 260);
    }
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

  // True when the page consumed the press. False lets the native side move the task
  // to the back.
  global.__strekozaOnBack = function () {
    if (openSheet) {
      closeSheet();
      return true;
    }
    if (page !== 'home') {
      setPage('home');
      return true;
    }
    if (editingServer && current && current.status !== 'setup') {
      leaveServerForm();
      return true;
    }
    return false;
  };

  /* ---- Boot ---------------------------------------------------------------------------- */

  reachable();
  global.addEventListener('resize', layout);
  byId('main').addEventListener('scroll', function () {
    if (scene) {
      scene.scroll();
    }
  }, { passive: true });
  if (global.ResizeObserver) {
    new global.ResizeObserver(layout).observe(el.stage);
  }
  if (doc.fonts && doc.fonts.ready) {
    doc.fonts.ready.then(layout);
  }

  VPN.subscribe(update);
  refresh().then(function () {
    var wanted = VPN.platform === 'demo' ? /[?&]sheet=([a-z]+)/.exec(global.location.search) : null;
    if (wanted && PAGES.hasOwnProperty(wanted[1])) {
      setPage(wanted[1]);
    } else if (wanted && SHEETS.hasOwnProperty(wanted[1])) {
      if (wanted[1] === 'direct') {
        setPage('settings');
        direct.open(current.direct);
      }
      setSheet(wanted[1]);
    }
  });
})(window);
