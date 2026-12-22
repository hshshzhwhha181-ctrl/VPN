/*
 * Strekoza VPN - app screen controller. Plain script, ES2017 max, no framework.
 * Everything on screen is rendered from the State delivered by window.VPN
 * (see bridge.js); the only local UI state is "the user is editing the server"
 * and "the settings sheet is open". The drone and the backdrop follow the
 * same state through a small scene table.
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
    error: { chip: 'Ошибка', tone: 'chip--red chip--live', a: 'Сбой связи.', b: 'Пробую снова.', sub: '', label: 'Повтор' }
  };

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

  function render(state) {
    var view = editingServer || state.status === 'setup' ? 'setup' : state.status === 'permission' ? 'permission' : 'tele';
    var key = view === 'tele' ? state.status : view;
    var copy = view === 'setup' && state.status !== 'setup' ? COPY.editing : COPY[state.status];
    var connected = state.status === 'connected';
    var changed = key !== sceneKey;

    body.setAttribute('data-status', state.status);
    body.setAttribute('data-view', view);
    el.viewTele.hidden = view !== 'tele';
    el.viewSetup.hidden = view !== 'setup';
    el.viewPermission.hidden = view !== 'permission';
    el.serverCancel.hidden = state.status === 'setup';

    // Head
    var second = copy.b;
    if (state.status === 'disconnected' && view === 'tele' && !coarsePointer) {
      second = 'Один клик.';
    }
    var sub = copy.sub;
    if (state.status === 'error' && view === 'tele') {
      sub = state.error ? state.error.message : '';
    } else if (connected && view === 'tele' && state.server.location) {
      sub = 'Трафик идёт через ' + state.server.location + '.';
    } else if (view === 'permission') {
      sub = '';
    }
    el.chip.className = 'chip' + (copy.tone ? ' ' + copy.tone : '');
    setText(el.chipText, copy.chip);
    setText(el.headlineA, copy.a);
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
    setText(el.serverName, state.server.location || state.server.name || hostOf(state.server.url) || DASH);
    setText(el.tunnelIp, ip);
    renderAuto(state);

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

    if (changed) {
      setText(el.announcer, copy.a + ' ' + second + (sub ? ' ' + sub : ''));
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
    render(state);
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

  el.serverCancel.addEventListener('click', function () {
    editingServer = false;
    clearServerError();
    el.serverInput.value = '';
    if (current) {
      render(current);
    }
  });

  /* ---- Settings sheet ---------------------------------------------------------------- */

  var sheetOpen = false;

  function focusable() {
    return Array.prototype.filter.call(
      el.sheet.querySelectorAll('button, input, a[href]'),
      function (node) { return !node.hidden && !node.disabled; }
    );
  }

  function setSheet(open) {
    if (open === sheetOpen) {
      return;
    }
    sheetOpen = open;
    el.sheet.classList.toggle('is-open', open);
    el.scrim.classList.toggle('is-open', open);
    el.shell.setAttribute('aria-hidden', open ? 'true' : 'false');
    if ('inert' in el.shell) {
      el.shell.inert = open;
    }
    if (open) {
      if (current) {
        render(current);
      }
      el.sheet.focus();
    } else {
      el.openSettings.focus();
    }
  }

  el.openSettings.addEventListener('click', function () { setSheet(true); });
  el.closeSettings.addEventListener('click', function () { setSheet(false); });
  el.scrim.addEventListener('click', function () { setSheet(false); });

  doc.addEventListener('keydown', function (event) {
    if (!sheetOpen) {
      return;
    }
    if (event.key === 'Escape' || event.key === 'Esc') {
      setSheet(false);
      return;
    }
    if (event.key !== 'Tab') {
      return;
    }
    // Keep keyboard focus inside the dialog
    var items = focusable();
    var first = items[0];
    var last = items[items.length - 1];
    var active = doc.activeElement;
    if (event.shiftKey && (active === first || active === el.sheet)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  });

  el.changeServer.addEventListener('click', function () {
    editingServer = true;
    setSheet(false);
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

  /* ---- Boot ---------------------------------------------------------------------------- */

  global.addEventListener('resize', queueRelayout);
  el.main.addEventListener('scroll', queueRelayout);
  Strekoza.Motion.onChange(queueRelayout);
  if (doc.fonts && doc.fonts.ready) {
    doc.fonts.ready.then(queueRelayout);
  }

  VPN.subscribe(update);
  refresh();
})(window);
