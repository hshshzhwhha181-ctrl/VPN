/*
 * Strekoza VPN - owner console. Plain script, ES2017 max.
 * Needs ../shared/{core,icons,backdrop}.js and ../assets/site.js.
 *
 * GET    ../api/v1/admin/peers            list + limits
 * DELETE ../api/v1/admin/peers/<key>      revoke
 * The admin token lives in sessionStorage only and goes out in the
 * Authorization header, never in a URL.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var Site = Strekoza.Site;
  var Icons = Strekoza.Icons;
  var TOKEN_KEY = 'strekoza.admin.token';
  var PEERS_URL = '../api/v1/admin/peers';
  var HEADER_SAFE = /^[\x21-\x7e]{1,512}$/;
  var ONLINE_WINDOW_MS = 3 * 60 * 1000;     // WireGuard re-handshakes every 2 minutes while traffic flows
  var PLATFORMS = { android: 'Android', windows: 'Windows', linux: 'Linux', macos: 'macOS', ios: 'iOS', other: 'Другое' };

  function byId(id) {
    return doc.getElementById(id);
  }

  var el = {
    login: byId('login'),
    loginForm: byId('login-form'),
    tokenField: byId('token-field'),
    token: byId('token'),
    tokenError: byId('token-error'),
    loginSubmit: byId('login-submit'),
    logout: byId('logout'),
    console: byId('console'),
    refresh: byId('refresh'),
    stamp: byId('stamp'),
    used: byId('used'),
    max: byId('max'),
    meter: byId('meter'),
    meterFill: byId('meter-fill'),
    online: byId('online'),
    traffic: byId('traffic'),
    listError: byId('list-error'),
    listErrorTitle: byId('list-error-title'),
    listErrorText: byId('list-error-text'),
    tableWrap: byId('table-wrap'),
    rows: byId('rows'),
    empty: byId('empty'),
    scrim: byId('scrim'),
    confirm: byId('confirm'),
    confirmName: byId('confirm-name'),
    confirmAddress: byId('confirm-address'),
    confirmCancel: byId('confirm-cancel'),
    confirmOk: byId('confirm-ok')
  };
  var pageParts = [doc.querySelector('.masthead'), byId('main'), doc.querySelector('.footer')];

  var backdrop = Strekoza.Backdrop.create(byId('backdrop'), { mood: 'standby', focus: { x: 0.78, y: 0.3 } });
  var token = null;
  var peers = [];
  var seenBadges = [];       // { peer, badge, text } for in-place updates of relative times
  var loadedAt = 0;
  var loading = false;
  var pending = null;        // { peer, opener } while the confirm dialog is open

  function node(tag, className, text) {
    var element = doc.createElement(tag);
    if (className) {
      element.className = className;
    }
    if (text !== undefined) {
      element.textContent = text;
    }
    return element;
  }

  /* ---- Token ------------------------------------------------------------------- */

  function readToken() {
    try {
      return global.sessionStorage.getItem(TOKEN_KEY);
    } catch (error) {
      return null;
    }
  }

  function storeToken(value) {
    try {
      if (value) {
        global.sessionStorage.setItem(TOKEN_KEY, value);
      } else {
        global.sessionStorage.removeItem(TOKEN_KEY);
      }
    } catch (error) {
      // No storage: the token simply lives until the page is reloaded.
    }
  }

  function request(url, method) {
    return Site.api(url, { method: method, headers: { Authorization: 'Bearer ' + token } });
  }

  /* ---- Views ------------------------------------------------------------------- */

  function showLogin(message) {
    token = null;
    storeToken(null);
    peers = [];
    seenBadges = [];
    el.rows.textContent = '';
    el.console.hidden = true;
    el.logout.hidden = true;
    el.login.hidden = false;
    backdrop.setMood(message ? 'alert' : 'standby');
    el.tokenField.classList.toggle('is-invalid', Boolean(message));
    el.tokenError.textContent = message || '';
    if (message) {
      el.token.setAttribute('aria-invalid', 'true');
    } else {
      el.token.removeAttribute('aria-invalid');
    }
    el.token.focus();
  }

  function showConsole() {
    el.login.hidden = true;
    el.console.hidden = false;
    el.logout.hidden = false;
    el.token.value = '';
    backdrop.setMood('calm');
  }

  // What a failed request means for the person at the screen.
  function describe(error) {
    switch (error.code) {
      case 'unauthorized':
        return 'Токен не подошёл. Проверьте значение ADMIN_TOKEN на сервере.';
      case 'not_found':
        return 'Панель выключена: на сервере не задан ADMIN_TOKEN.';
      case 'rate_limited':
        return 'Слишком много неверных попыток. Подождите ' + (error.retryAfter || 60) + ' с и попробуйте снова.';
      case 'network':
        return global.location.protocol === 'file:' ?
          'Страница открыта как файл. Откройте её по адресу сервера Стрекозы.' :
          'Сервер не ответил. Проверьте соединение и попробуйте ещё раз.';
      case 'internal':
        return 'На сервере произошла ошибка. Попробуйте через минуту.';
      default:
        return 'Сервер ответил непонятно. Возможно, по этому адресу нет сервера Стрекозы.';
    }
  }

  function setLoading(next) {
    loading = next;
    [el.refresh, el.loginSubmit].forEach(function (button) {
      button.classList.toggle('is-loading', next);
      button.setAttribute('aria-busy', next ? 'true' : 'false');
      button.disabled = next;
    });
  }

  /* ---- Rendering ------------------------------------------------------------------ */

  function stripPrefix(address) {
    return typeof address === 'string' ? address.replace(/\/\d+$/, '') : '';
  }

  function shortKey(key) {
    return key.length > 16 ? key.slice(0, 8) + '…' + key.slice(-5) : key;
  }

  function isOnline(peer, now) {
    return typeof peer.latestHandshake === 'number' && now - peer.latestHandshake < ONLINE_WINDOW_MS;
  }

  function trafficLine(iconName, bytes, label) {
    var line = node('span');
    line.appendChild(Icons.create(iconName, 'icon'));
    line.appendChild(node('span', 'sr-only', label));
    line.appendChild(doc.createTextNode(Site.formatBytes(bytes)));
    return line;
  }

  // The label repeats the column heading: on a phone a row becomes a card (admin.css).
  function cell(label, text) {
    var element = node('td', '', text);
    element.setAttribute('data-label', label);
    return element;
  }

  function peerRow(peer) {
    var row = doc.createElement('tr');
    var name = peer.deviceName || '';

    var device = doc.createElement('td');
    device.appendChild(node('span', 'peer__name' + (name ? '' : ' peer__name--none'), name || 'Без названия'));
    var key = node('span', 'peer__sub mono', shortKey(peer.publicKey));
    key.title = 'Публичный ключ: ' + peer.publicKey;
    device.appendChild(key);
    row.appendChild(device);

    row.appendChild(cell('Платформа', PLATFORMS[peer.platform] || PLATFORMS.other));

    var address = cell('Адрес в туннеле');
    address.appendChild(node('span', 'peer__nowrap mono', stripPrefix(peer.address)));
    if (peer.address6) {
      address.appendChild(node('span', 'peer__sub mono', stripPrefix(peer.address6)));
    }
    row.appendChild(address);

    var created = cell('Добавлено');
    if (typeof peer.createdAt === 'number') {
      var date = new Date(peer.createdAt);
      var time = node('time', 'peer__nowrap', date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }));
      time.dateTime = date.toISOString();
      time.title = date.toLocaleString('ru-RU');
      created.appendChild(time);
    } else {
      created.textContent = '—';
    }
    row.appendChild(created);

    var seen = cell('Рукопожатие');
    var badge = node('span', 'peer__seen');
    var badgeText = doc.createTextNode('');
    badge.appendChild(node('span', 'peer__dot'));
    badge.appendChild(badgeText);
    if (typeof peer.latestHandshake === 'number') {
      badge.title = new Date(peer.latestHandshake).toLocaleString('ru-RU');
    }
    seenBadges.push({ peer: peer, badge: badge, text: badgeText });
    seen.appendChild(badge);
    row.appendChild(seen);

    // Server counters seen from the device: what the server sent is its download.
    var traffic = cell('Трафик устройства');
    var lines = node('span', 'peer__traffic');
    lines.appendChild(trafficLine('arrow-down', peer.txBytes, 'Получено устройством: '));
    lines.appendChild(trafficLine('arrow-up', peer.rxBytes, 'Отправлено устройством: '));
    traffic.appendChild(lines);
    row.appendChild(traffic);

    var actions = doc.createElement('td');
    var revoke = node('button', 'btn btn--tint-red btn--sm');
    revoke.type = 'button';
    revoke.appendChild(Icons.create('trash', 'icon'));
    revoke.appendChild(doc.createTextNode('Отозвать'));
    revoke.setAttribute('aria-label', 'Отозвать доступ: ' + (name || stripPrefix(peer.address)));
    revoke.addEventListener('click', function () {
      openConfirm(peer, revoke);
    });
    actions.appendChild(revoke);
    row.appendChild(actions);

    return row;
  }

  // Everything that ages with the clock; runs on a timer without touching the rows.
  function renderTimes() {
    var now = Date.now();
    var online = 0;
    seenBadges.forEach(function (entry) {
      var live = isOnline(entry.peer, now);
      online += live ? 1 : 0;
      entry.badge.classList.toggle('is-online', live);
      entry.text.nodeValue = typeof entry.peer.latestHandshake === 'number' ?
        Site.formatAgo(now - entry.peer.latestHandshake) : 'ещё не было';
    });
    el.online.textContent = String(online);
    el.stamp.textContent = loadedAt ? 'Обновлено ' + Site.formatAgo(now - loadedAt) : '';
  }

  function render(limits) {
    var sorted = peers.slice().sort(function (a, b) {
      return (b.latestHandshake || 0) - (a.latestHandshake || 0) || (b.createdAt || 0) - (a.createdAt || 0);
    });
    el.rows.textContent = '';
    seenBadges = [];
    sorted.forEach(function (peer) {
      el.rows.appendChild(peerRow(peer));
    });
    el.tableWrap.hidden = sorted.length === 0;
    el.empty.hidden = sorted.length !== 0;
    el.traffic.textContent = Site.formatBytes(sorted.reduce(function (sum, peer) {
      return sum + (peer.rxBytes || 0) + (peer.txBytes || 0);
    }, 0));

    var max = Math.max(0, Number(limits.maxPeers) || 0);
    var used = Math.max(0, Number(limits.used) || 0);
    el.used.textContent = String(used);
    el.max.textContent = max ? 'из ' + max : '';
    el.meter.setAttribute('aria-valuemax', String(max));
    el.meter.setAttribute('aria-valuenow', String(Math.min(used, max)));
    el.meterFill.style.width = (max ? Math.min(100, used / max * 100) : 0) + '%';
    renderTimes();
  }

  /* ---- Loading ------------------------------------------------------------------- */

  function validPeer(peer) {
    return peer && typeof peer === 'object' && typeof peer.publicKey === 'string' && peer.publicKey.length > 0;
  }

  // fromForm: the person has just submitted the token, so focus follows into the console.
  function load(fromForm) {
    if (loading) {
      return;
    }
    var firstLoad = el.console.hidden;
    setLoading(true);
    request(PEERS_URL, 'GET').then(function (body) {
      setLoading(false);
      storeToken(token);
      peers = (Array.isArray(body.peers) ? body.peers : []).filter(validPeer);
      loadedAt = Date.now();
      el.listError.hidden = true;
      showConsole();
      render(body.limits || { maxPeers: 0, used: peers.length });
      if (fromForm === true) {
        el.refresh.focus();
      }
    }, function (error) {
      setLoading(false);
      // Auth problems always lead back to the token field.
      if (firstLoad || error.code === 'unauthorized' || error.code === 'not_found') {
        showLogin(describe(error));
        return;
      }
      el.listErrorTitle.textContent = 'Список не обновился';
      el.listErrorText.textContent = describe(error);
      el.listError.hidden = false;
      backdrop.setMood('alert');
    });
  }

  /* ---- Revoke dialog ------------------------------------------------------------- */

  function setDialog(open) {
    el.scrim.classList.toggle('is-open', open);
    el.confirm.classList.toggle('is-open', open);
    pageParts.forEach(function (part) {
      part.setAttribute('aria-hidden', open ? 'true' : 'false');
      if ('inert' in part) {
        part.inert = open;
      }
    });
  }

  function openConfirm(peer, opener) {
    pending = { peer: peer, opener: opener };
    el.confirmName.textContent = peer.deviceName || 'Без названия';
    el.confirmAddress.textContent = stripPrefix(peer.address);
    setDialog(true);
    el.confirmCancel.focus();
  }

  function closeConfirm() {
    if (!pending) {
      return;
    }
    var opener = pending.opener;
    pending = null;
    el.confirmOk.classList.remove('is-loading');
    el.confirmOk.disabled = false;
    el.confirmCancel.disabled = false;
    setDialog(false);
    if (doc.body.contains(opener)) {
      opener.focus();
    } else {
      el.refresh.focus();
    }
  }

  function revoke() {
    if (!pending || el.confirmOk.disabled) {
      return;
    }
    var peer = pending.peer;
    el.confirmOk.classList.add('is-loading');
    el.confirmOk.disabled = true;
    el.confirmCancel.disabled = true;
    request(PEERS_URL + '/' + encodeURIComponent(peer.publicKey), 'DELETE').then(function () {
      return 'Доступ отозван.';
    }, function (error) {
      if (error.code === 'not_found') {
        return 'Этого устройства уже нет в списке.';
      }
      throw error;
    }).then(function (message) {
      peers = peers.filter(function (item) { return item.publicKey !== peer.publicKey; });
      var used = Math.max(0, Number(el.used.textContent) - 1);
      closeConfirm();
      render({ maxPeers: Number(el.meter.getAttribute('aria-valuemax')), used: used });
      Strekoza.toast(message);
    }, function (error) {
      closeConfirm();
      if (error.code === 'unauthorized') {
        showLogin(describe(error));
        return;
      }
      Strekoza.toast('Не удалось отозвать. ' + describe(error), { tone: 'error', duration: 6000 });
    });
  }

  /* ---- Events -------------------------------------------------------------------- */

  el.loginForm.addEventListener('submit', function (event) {
    event.preventDefault();
    var value = el.token.value.trim();
    if (!value) {
      showLogin('Введите токен.');
      return;
    }
    if (!HEADER_SAFE.test(value)) {
      showLogin('В токене бывают только латинские буквы, цифры и знаки, без пробелов.');
      return;
    }
    el.tokenField.classList.remove('is-invalid');
    token = value;
    load(true);
  });

  el.token.addEventListener('input', function () {
    el.tokenField.classList.remove('is-invalid');
    el.token.removeAttribute('aria-invalid');
  });

  el.refresh.addEventListener('click', function () { load(false); });
  el.logout.addEventListener('click', function () { showLogin(''); });
  el.confirmCancel.addEventListener('click', closeConfirm);
  el.scrim.addEventListener('click', function () {
    if (!el.confirmOk.disabled) {
      closeConfirm();
    }
  });
  el.confirmOk.addEventListener('click', revoke);

  doc.addEventListener('keydown', function (event) {
    if (!pending) {
      return;
    }
    if (event.key === 'Escape' || event.key === 'Esc') {
      if (!el.confirmOk.disabled) {
        closeConfirm();
      }
      return;
    }
    if (event.key !== 'Tab') {
      return;
    }
    // Two controls: keep the focus between them
    var active = doc.activeElement;
    if (event.shiftKey && (active === el.confirmCancel || active === el.confirm)) {
      event.preventDefault();
      el.confirmOk.focus();
    } else if (!event.shiftKey && active === el.confirmOk) {
      event.preventDefault();
      el.confirmCancel.focus();
    }
  });

  // Relative times age on screen without another request.
  global.setInterval(function () {
    if (!el.console.hidden && !doc.hidden) {
      renderTimes();
    }
  }, 15000);

  token = readToken();
  if (token) {
    load(false);
  } else {
    showLogin('');
  }
})(window);
