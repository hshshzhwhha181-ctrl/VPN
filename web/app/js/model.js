/*
 * Strekoza VPN - what the app screen says and in which order. Pure functions
 * from the State of bridge.js to texts and lists, without the DOM, so that they
 * can be tested in Node. Plain script, ES2017 max; load before app.js.
 *
 * window.Strekoza.Model = {
 *   formatDuration(ms), formatAgo(ms)
 *   createSessionClock() -> (since, now, steady) -> ms, see there
 *   place(server, geo) -> { cc, title, sub, line, lat, lon }
 *   arrange(servers, placeOf) -> [{ country, cc, items: [{ server, place, sub }] }]
 *   signalLevel(ms) -> 0...4
 *   answered(server, before, since), freshFrom(servers, testedAt) -> ms | null,
 *   isOld(server, from), fastest(servers, from) -> url | null,
 *   testOutcome(servers, before, since) -> 'done' | 'silent' | 'failed' | ''
 *   isOn(state)       what the button means: a tap switches off what is on
 *   say(state, options) -> { chip, tone, a, b, sub, label, wait, help, update, look }
 *   seen(state) -> { label, plain, share } | null, what the network can read and how
 *                     much of it is cipher
 *   whitelistAdvice(networkType) -> { who, way }, each [sentence, explanation]
 *   directHint(state.direct) -> what the row "Белый список" of the settings says
 *   pauseText(state) -> what the sheet of the pause says about it
 *   createAttempts() -> { ask(bypass), show(state) -> state }
 *   createWish() -> { ask() -> true | false | null, on(), drop(), show(state) -> state }
 *   createPingLog(limit) -> { values, push(state) -> boolean }
 *   sparkline(values, width, height, limit) -> { path, base, x, y }
 * }
 * In Node the file exports the same object.
 */
(function (global) {
  'use strict';

  var DASH = '—';

  /* ---- Figures ------------------------------------------------------------- */

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatDuration(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    return pad2(Math.floor(total / 3600)) + ':' + pad2(Math.floor(total / 60) % 60) + ':' + pad2(total % 60);
  }

  // How long the session has lasted. The network may set the clock of the phone back while
  // the tunnel is up: the figure then goes on from where it was. steady: ms of a clock that
  // nobody sets (performance.now()); it may stop while the phone sleeps, so the larger of
  // the two counts.
  function createSessionClock() {
    var last = { since: null, ms: 0, steady: 0 };
    return function (since, now, steady) {
      var ms = now - since;
      if (since === last.since) {
        ms = Math.max(ms, last.ms + steady - last.steady);
      }
      last = { since: since, ms: ms, steady: steady };
      return ms;
    };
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

  /* ---- Servers -------------------------------------------------------------- */

  // Addresses are never shown. Words that are one or hold one (12.0.0.1, vpn.example.com,
  // [::1]:443) count as no words; "St. Gallen" and "Узел 2.0" are none.
  function label(text) {
    var words = (text || '').trim();
    var address = /(\d{1,3}[.-]){3}\d|[^\s.]{2}\.[^\s.]{2}|[a-z\d-]\.[a-z]{2}|:\S*:|:\d/i.test(words) ||
      (!/\s/.test(words) && /[^.]\.[^.]|:/.test(words));
    return address ? null : words || null;
  }

  // Has the server a site to send people to? Without a domain the browser would show
  // its address.
  function hasSite(url) {
    return !!url && !/^https?:\/\/(\[|[\d.]+(:|\/|$))/i.test(url);
  }

  // Where a server is, in Russian. An unknown place keeps the words of its owner.
  // geo: Strekoza.Geo or null.
  function place(server, geo) {
    var found = null;
    if (geo && (server.location || server.name)) {
      found = geo.locate(server.location, label(server.name));
    }
    if (found) {
      // Гонконг, Сингапур: the country is the city
      var city = found.city && found.city !== found.country ? found.city : '';
      return {
        cc: found.cc || null,
        title: found.country,
        sub: city,
        line: found.country + (city ? ', ' + city : ''),
        lat: typeof found.lat === 'number' ? found.lat : null,
        lon: typeof found.lon === 'number' ? found.lon : null
      };
    }
    var where = label(server.location);
    var name = label(server.name);
    var title = where || name || (server.url ? 'Сервер' : DASH);
    return {
      cc: null,
      title: title,
      sub: where && name ? name : '',
      line: title,
      lat: null,
      lon: null
    };
  }

  // The servers in the order of the native, each as { server, place, sub, line }: the line is
  // title and sub in one. Those that would
  // look the same are told apart by their names, or by numbers when the names do not do it.
  // A number stays with its server, whatever becomes of the others.
  function describe(servers, placeOf) {
    var rows = servers.map(function (server) {
      var place = placeOf(server);
      return { server: server, place: place, sub: place.sub, look: place.title + '\n' + place.sub };
    });
    rows.forEach(function (row) {
      var alike = rows.filter(function (other) { return other.look === row.look; });
      if (alike.length < 2) {
        return;
      }
      var names = alike.map(function (other) { return label(other.server.name); });
      var named = names.every(function (name, index) { return name && names.indexOf(name) === index; });
      var mark = named ? label(row.server.name) : String(alike.indexOf(row) + 1);
      if (row.place.cc || row.sub) {
        row.sub = row.sub ? row.sub + ' · ' + mark : mark;
      } else {
        var title = row.place.title + ' ' + mark;
        row.place = Object.assign({}, row.place, { title: title, line: title });
      }
    });
    rows.forEach(function (row) {
      row.line = row.place.title + (row.sub ? ', ' + row.sub : '');
    });
    return rows;
  }

  // Order of the list: as the native sends it, the silent ones last. A country
  // with several cities is one block under its name; every other server is a
  // block of its own.
  function arrange(servers, placeOf) {
    var rows = describe(servers, placeOf);
    var isDown = function (row) { return row.server.status === 'down'; };
    rows = rows.filter(function (row) { return !isDown(row); }).concat(rows.filter(isDown));
    var cities = {};             // cc -> the different cities of that country
    rows.forEach(function (row) {
      var cc = row.place.cc;
      if (cc) {
        cities[cc] = cities[cc] || [];
        if (cities[cc].indexOf(row.place.sub) === -1) {
          cities[cc].push(row.place.sub);
        }
      }
    });
    var blocks = [];
    var byCountry = {};
    rows.forEach(function (row) {
      var cc = row.place.cc;
      var grouped = !!cc && cities[cc].length > 1;
      var item = { server: row.server, place: row.place, sub: row.sub };
      if (grouped && !row.place.sub) {
        // Under the name of the country, but which city is not known
        item.sub = row.place.title + (row.sub ? ' · ' + row.sub : '');
      }
      if (grouped && byCountry.hasOwnProperty(cc)) {
        byCountry[cc].items.push(item);
        return;
      }
      var block = { country: grouped ? row.place.title : null, cc: cc, items: [item] };
      if (grouped) {
        byCountry[cc] = block;
      }
      blocks.push(block);
    });
    return blocks;
  }

  /* ---- Age of the figures ------------------------------------------------------
     A native keeps the last figure of a server that it cannot reach just now, for
     example past a full tunnel. latencyAt says when it was measured; a native that
     does not report it leaves null, and then only a change proves a measurement.   */

  var CLOCK_SLACK_MS = 2000;     // a test may have begun just before the page heard of it
  var ONE_ROUND_MS = 600000;     // figures further apart than this are not compared

  function reading(server) {
    return server.status === 'down' ? 'down' : String(server.latencyMs);
  }

  // Has the test that began at `since` said anything about this server yet?
  // before: url -> reading(server) at that moment
  function answered(server, before, since) {
    return reading(server) !== before[server.url] ||
      (server.latencyAt !== null && server.latencyAt >= since - CLOCK_SLACK_MS);
  }

  // Figures measured before this moment are old ones: older than the last test, or
  // left behind by the newest. testedAt: when the last test began, 0 without one.
  function freshFrom(servers, testedAt) {
    var newest = servers.reduce(function (latest, server) { return Math.max(latest, server.latencyAt || 0); }, 0);
    return newest ? Math.max(testedAt - CLOCK_SLACK_MS, newest - ONE_ROUND_MS) : null;
  }

  function isOld(server, from) {
    return server.latencyMs !== null && server.latencyAt !== null && from !== null && server.latencyAt < from;
  }

  // What a finished test may claim. silent: nobody answers; failed: every figure is
  // still the old one; '': the native does not say, so the screen does not either
  function testOutcome(servers, before, since) {
    if (servers.length && servers.every(function (server) { return server.status === 'down'; })) {
      return 'silent';
    }
    if (servers.some(function (server) { return answered(server, before, since); })) {
      return 'done';
    }
    return servers.some(function (server) { return server.latencyAt !== null; }) ? 'failed' : '';
  }

  // Only among several servers measured in one round does the word "fastest" mean
  // anything. from: see freshFrom, null when the ages are not known
  function fastest(servers, from) {
    var measured = servers.filter(function (server) {
      return server.latencyMs !== null && server.status !== 'down' && !isOld(server, from === undefined ? null : from);
    });
    if (measured.length < 2) {
      return null;
    }
    return measured.reduce(function (best, server) {
      return server.latencyMs < best.latencyMs ? server : best;
    }).url;
  }

  function signalLevel(ms) {
    return ms === null ? 0 : ms <= 60 ? 4 : ms <= 120 ? 3 : ms <= 200 ? 2 : 1;
  }

  /* ---- What the button means -------------------------------------------------------
     On is what the person wants, not what works: a client that tries again by itself is
     switched on, as the tile in the quick settings says too. The word on the button, its
     picture and what a tap does all follow from this.                                  */

  function isOn(state) {
    return state.status === 'connected' || state.status === 'connecting' ||
      (state.status === 'error' && !!state.error && state.error.retrying);
  }

  /* ---- Headline ---------------------------------------------------------------- */

  var COPY = {
    setup: { chip: 'Нет сервера', tone: '', a: 'Укажите сервер.', b: 'Вставьте ссылку.', sub: 'Дальше приложение подключается само.', label: '' },
    editing: { chip: 'Смена сервера', tone: '', a: 'Новый сервер.', b: 'Вставьте ссылку.', sub: 'Текущее подключение заменится новым.', label: '' },
    permission: { chip: 'Ждёт разрешения', tone: '', a: 'Нужно разрешение.', b: 'Один раз.', sub: '', label: '' },
    disconnected: { chip: 'Отключено', tone: '', a: 'Не защищён.', b: 'Один тап.', sub: 'Трафик идёт напрямую.', label: 'Старт' },
    connecting: { chip: 'Подключение', tone: 'busy', a: 'Взлетаю.', b: 'Секунду.', sub: 'Соединяюсь с сервером.', label: 'Отмена' },
    connected: { chip: 'Защищено', tone: 'blue', a: 'Защищён.', b: 'Летим.', sub: 'Туннель работает.', label: 'Стоп' },
    disconnecting: { chip: 'Отключение', tone: 'busy', a: 'Сажусь.', b: 'Отключаю.', sub: 'Закрываю туннель.', label: 'Секунду' },
    error: { chip: 'Нет связи', tone: 'red', a: 'Сбой связи.', b: 'Повторите.', sub: '', label: 'Повтор' }
  };

  // Shown only when the native reports the step
  var STEP_TEXT = { servers: 'Проверяю серверы.', key: 'Получаю ключ.', handshake: 'Жду ответа сервера.' };

  // The tunnel is up, but what it needs is missing for the moment. Why nobody answers is not
  // known yet: with a dead server the network is as good as ever
  var WEAK_TEXT = { offline: 'Нет сети. Держу туннель.', servers: 'Нет ответа. Держу туннель.' };

  // "Пробую снова." and the like only when the client says it retries
  function sayError(state) {
    var error = state.error || {};
    switch (error.code) {
      case 'update_required':
        // Nothing is broken and a repeat would not help: the picture is that of rest
        return { chip: 'Обновление', tone: '', a: 'Старая версия.', b: 'Обновите.', sub: hasSite(state.server.url) ? error.message : 'Новую версию попросите у того, кто дал вам приложение.', label: COPY.disconnected.label, update: true, look: 'disconnected' };
      case 'offline':
        return {
          a: 'Нет интернета.',
          b: error.retrying ? 'Жду сеть.' : COPY.error.b,
          sub: 'Проверьте Wi-Fi или мобильную сеть.'
        };
      case 'whitelist':
        return {
          a: 'Белый список.',
          b: state.networkType === 'cellular' ? 'Оператор закрыл путь.' : 'Сеть закрыла путь.',
          sub: error.message,
          help: true
        };
      default:
        return {
          a: error.code === 'all_servers_down' ? 'Серверы молчат.' : COPY.error.a,
          b: error.retrying ? 'Пробую снова.' : COPY.error.b,
          sub: error.message || ''
        };
    }
  }

  // Under an error behind which the client goes on by itself
  function sayWait(state) {
    if (state.checking && state.step) {
      return STEP_TEXT[state.step];
    }
    switch (state.error.code) {
      case 'whitelist':
        return 'Проверяю сам. Подключусь, когда откроют.';
      case 'offline':
        return 'Подключусь сам, когда сеть появится.';
      default:
        return 'Подключусь сам, как только получится.';
    }
  }

  // The time of day on this device
  function clock(ms) {
    var date = new Date(ms);
    return date.getHours() + ':' + ('0' + date.getMinutes()).slice(-2);
  }

  // "Block connections without VPN" of Android: without a tunnel the other apps have no
  // internet at all, whatever this app does
  function isShut(state) {
    return !!state.direct && state.direct.blocked;
  }

  // Where the traffic of the other apps goes while the client keeps trying, if it says so
  function aside(state) {
    var error = state.error || {};
    if (!error.retrying || error.code === 'offline' || typeof state.tunnelUp !== 'boolean') {
      return '';
    }
    if (isShut(state)) {
      return 'Android не пускает в интернет без VPN.';
    }
    if (state.stalled) {
      // As wide as the sentence in whose place it stands for some seconds: no other line moves
      return 'Пока интернет на паузе, жду.';
    }
    if (!state.tunnelUp) {
      return 'Пока интернет идёт без VPN.';
    }
    // The client holds the tunnel for its own switch, and for "Always-on VPN" of Android
    return 'Интернет на паузе: ' + (state.holdOnBreak || state.platform !== 'android' ? 'включена защита при обрыве.' : 'в Android включена «Постоянная VPN».');
  }

  // options: { editing, switching, restoring, mouse, line } - line is the place of
  // the server in use ("Швеция, Стокгольм") or '' when nobody knows it.
  // wait: what the client does by itself behind an error, '' when it does nothing;
  // help: the white list is explained; update: the way to a new version is offered;
  // look: the status whose picture and colours fit the words.
  function say(state, options) {
    var copy = COPY[options.editing && state.status !== 'setup' ? 'editing' : state.status];
    var out = { chip: copy.chip, tone: copy.tone, a: copy.a, b: copy.b, sub: copy.sub, label: copy.label, wait: '', help: false, update: false, look: state.status };
    if (options.editing) {
      return out;
    }
    if (state.again) {
      out.label = COPY.connected.label;     // nobody has started anything that could be cancelled
    }
    if (state.status === 'error') {
      var error = sayError(state);
      Object.keys(error).forEach(function (key) {
        out[key] = error[key];
      });
      out.sub = (out.sub + ' ' + aside(state)).trim();
      if (isOn(state)) {
        out.label = COPY.connected.label;
        out.wait = out.update ? '' : sayWait(state);     // an old version waits in vain
      }
      if (state.checking) {
        out.chip = 'Проверяю';
        out.tone = 'busy';
      }
    } else if (state.status === 'connecting' && state.viaBypass) {
      out.a = 'Иду в обход.';
      out.sub = STEP_TEXT[state.step] || 'Пробую другой путь к серверу.';
    } else if (state.status === 'connecting') {
      out.sub = STEP_TEXT[state.step] ||
        (options.switching ? 'Меняю сервер.' : options.restoring ? 'Восстанавливаю связь.' : copy.sub);
    } else if (state.status === 'connected' && state.weak) {
      out.sub = WEAK_TEXT[state.weak];
    } else if (state.status === 'connected' && options.line) {
      out.sub = 'Маршрут: ' + options.line + '.';
    } else if (state.status === 'disconnected' && state.pausedUntil) {
      out.chip = 'Пауза';
      out.a = 'Пауза.';
      out.b = 'Вернусь сам.';
      out.sub = 'VPN включится в ' + clock(state.pausedUntil) + '.' + (isShut(state) ? ' До этого Android не пускает в интернет.' : '');
    } else if (state.status === 'disconnected') {
      out.b = options.mouse ? 'Один клик.' : copy.b;
      out.sub = isShut(state) ? 'Android не пускает в интернет без VPN.' : copy.sub;
    }
    return out;
  }

  // What somebody who listens on the network can read; what goes past the VPN is read as
  // ever, and then the line speaks of the tunnel only. plain: the words without a tunnel;
  // share: how much of them is cipher, one more part with each step that is over. null
  // after a failure, unless the client says that no tunnel is up.
  var STEP_SHARE = { servers: 0.12, key: 0.4, handshake: 0.7 };

  function seen(state) {
    var line = { label: 'Сеть видит', plain: 'какие сайты вы открываете', share: 0 };
    if (state.status === 'connected' && state.weak === 'offline') {
      line.plain = 'ничего: сети нет';
    } else if (state.status === 'connected') {
      line.share = 1;
      var direct = state.direct;
      if (direct && direct.enabled && !direct.blocked && direct.apps + direct.sites > 0) {
        line.label = 'В туннеле';
      }
    } else if (state.status === 'connecting') {
      line.label = 'Шифрую';
      line.share = STEP_SHARE[state.step] || STEP_SHARE.servers;
    } else if (state.status === 'error') {
      if ((!state.error || state.error.code !== 'offline') && state.tunnelUp !== false) {
        return null;
      }
      if (isShut(state) || (state.error && state.error.code === 'offline')) {
        line.plain = 'ничего: интернета нет';
      }
    } else if (isShut(state)) {
      line.plain = 'ничего: интернета нет';
    }
    return line;
  }

  function directHint(direct) {
    if (!direct || !direct.enabled) {
      return 'Для банков, маркетплейсов и Max.';
    }
    if (direct.blocked) {
      return 'Не действует: Android не пускает мимо VPN.';
    }
    var names = [['banks', 'банки'], ['markets', 'маркетплейсы'], ['max', 'Max']].filter(function (set) {
      return direct.groups[set[0]];
    }).map(function (set) { return set[1]; });
    if (!names.length) {
      return direct.apps + direct.sites > 0 ? 'Напрямую открывается то, что вы добавили.' : 'Пока в нём ничего нет.';
    }
    var line = names.length > 1 ? names.slice(0, -1).join(', ') + ' и ' + names[names.length - 1] : names[0];
    return line.charAt(0).toUpperCase() + line.slice(1) + (line === 'Max' ? ' открывается' : ' открываются') + ' напрямую.';
  }

  // What a pause is good for. Where Android lets nothing past the VPN it only cuts the phone off
  function pauseText(state) {
    return isShut(state) ? 'Сейчас пауза не поможет: в Android включено «Блокировать соединения без VPN», и до её конца интернета не будет.' :
      'Банк или Госуслуги не открываются с VPN? Он выключится на время и включится сам.';
  }

  // Who has switched the white list on and what helps, in the words of the headline:
  // the operator is named on a mobile network only
  function whitelistAdvice(networkType) {
    switch (networkType) {
      case 'cellular':
        return {
          who: ['Его включает оператор, а не приложение.', 'Обычно только в мобильной сети и на время.'],
          way: ['Домашний Wi-Fi обычно работает.', 'Если он рядом, переключитесь на него.']
        };
      case 'wifi':
        return {
          who: ['Его включает сеть, а не приложение.', 'Ограничение стоит на этом Wi-Fi или у его провайдера.'],
          way: ['Попробуйте другую сеть.', 'Подойдёт другой Wi-Fi или мобильный интернет.']
        };
      default:
        return {
          who: ['Его включает сеть, а не приложение.', 'Ограничение стоит в этой сети или у её провайдера.'],
          way: ['Попробуйте другую сеть.', 'Подойдёт домашний Wi-Fi или мобильный интернет.']
        };
    }
  }

  /* ---- Attempts ---------------------------------------------------------------------
     A client that cannot get through tries again by itself: error, connecting, error
     and so on every few seconds. The explanation and its buttons stay on screen during
     these attempts; only the chip and the line below tell of them. An attempt the user
     has asked for looks like a connection.                                             */

  var ASK_LASTS_MS = 5000;       // a tap that starts nothing is forgotten

  function createAttempts() {
    var kept = null;             // { error, networkType, tunnelUp } of the last error, while the client goes on
    var asked = null;            // { bypass, running, until } the attempt of the last tap
    var on = false;              // it was connected or trying, and what comes next is its own doing

    function withFields(state, fields) {
      return Object.assign({}, state, fields);
    }

    return {
      ask: function (bypass) {
        asked = { bypass: !!bypass, running: false, until: Date.now() + ASK_LASTS_MS };
      },
      // The state to put on screen. checking: an automatic attempt behind an error;
      // stalled: its tunnel is up, and until it works the other apps have no internet;
      // again: the client restores by itself what was there a moment ago;
      // viaBypass: the attempt goes around the white list.
      show: function (state) {
        if (asked && !asked.running && Date.now() > asked.until) {
          asked = null;
        }
        if (state.status === 'error') {
          if (asked && asked.running) {
            asked = null;
          }
          on = isOn(state);
          kept = on ? { error: state.error, networkType: state.networkType, tunnelUp: state.tunnelUp } : null;
          return state;
        }
        if (state.status === 'connecting') {
          if (asked) {
            asked.running = true;
            on = false;
            return asked.bypass ? withFields(state, { viaBypass: true }) : state;
          }
          // On another network the reason is another one
          if (kept && kept.networkType === state.networkType) {
            return withFields(state, {
              status: 'error', error: kept.error, checking: true,
              tunnelUp: kept.tunnelUp, stalled: kept.tunnelUp === false && state.tunnelUp === true
            });
          }
          kept = null;
          return on ? withFields(state, { again: true }) : state;
        }
        asked = null;
        kept = null;
        on = state.status === 'connected';
        return state;
      }
    };
  }

  /* ---- The last tap on the button ---------------------------------------------------
     A tap is answered at once. Until the native has followed the screen shows what the
     person asked for; a native that does not follow in time gets the last word.        */

  var WISH_LASTS_MS = 1500;
  // So long after a change of the button a tap is no new wish
  var STEADY_MS = 700;           // it was on its way already, or the finger trembled
  var STARTED_MS = 1500;         // after "Старт": nothing seems to happen, so people tap again
  var UNASKED_MS = 3000;         // after a start that came by itself: the tap was meant for "Старт"
  var OPENING_MS = 5000;         // the app connects while it opens, sometimes before it can be seen
  var LEAVING_MS = 5000;         // "Секунду" asks for patience; a phone that hangs gets no more than this

  function createWish() {
    var wish = null;             // { on, until }
    var meaning = null;          // what the button shows: true = on
    var leaving = false;         // it is off, and the tunnel is still on its way down
    var steady = { from: 0, until: 0 };
    var unasked = false;         // it went on by itself, and no tap has come since

    return {
      LASTS_MS: WISH_LASTS_MS,
      // Called for a tap. Returns true (on) or false (off), or null for a tap to ignore
      ask: function () {
        var now = Date.now();
        if (meaning === null) {
          return null;
        }
        // from: a clock that was set back must not leave a dead button behind
        if (now >= steady.from && now < steady.until) {
          if (unasked) {
            unasked = false;     // from here on this start is as good as asked for
            steady = { from: now, until: now + STARTED_MS };
          }
          return null;
        }
        wish = { on: !meaning, until: now + WISH_LASTS_MS };
        return wish.on;
      },
      // For an attempt asked for with another button
      on: function () {
        wish = { on: true, until: Date.now() + WISH_LASTS_MS };
      },
      drop: function () {
        wish = null;
      },
      // The state to put on screen
      show: function (state) {
        var now = Date.now();
        var asked = !!wish && wish.on;
        // A client that tries again by itself is on, but it has not followed a wish yet
        if (wish && (now > wish.until || state.status === 'setup' || state.status === 'permission' ||
            (wish.on ? isOn(state) && state.status !== 'error' : !isOn(state)))) {
          wish = null;
        }
        var shown = !wish ? state : Object.assign({}, state, {
          status: wish.on ? 'connecting' : 'disconnecting',
          step: null, error: null, connectedSince: null, pingMs: null, pingAt: null
        });
        if (isOn(shown) !== meaning || (shown.status === 'disconnecting') !== leaving) {
          // The first picture of all is no change, unless the app connects while it opens
          var starting = shown.status === 'connecting' ||
            (meaning === null && shown.status === 'connected' && now - shown.connectedSince < OPENING_MS);
          unasked = starting && !asked;
          leaving = shown.status === 'disconnecting';
          steady = { from: now, until: now + (starting ? (asked ? STARTED_MS : UNASKED_MS) :
            leaving ? LEAVING_MS : meaning === null ? 0 : STEADY_MS) };
          meaning = isOn(shown);
        }
        return shown;
      }
    };
  }

  /* ---- Live ping ------------------------------------------------------------------ */

  // The last samples of the tunnel in use, null for one without an answer.
  // push() returns true when the state brought a new sample.
  function createPingLog(limit) {
    var lastAt = null;
    var url = null;
    var log = {
      values: [],
      push: function (state) {
        if (state.status !== 'connected' || state.server.url !== url) {
          log.values = [];
          lastAt = null;
          url = state.status === 'connected' ? state.server.url : null;
        }
        if (state.status !== 'connected' || state.pingAt === null || state.pingAt === lastAt) {
          return false;
        }
        lastAt = state.pingAt;
        log.values.push(state.pingMs);
        if (log.values.length > limit) {
          log.values.shift();
        }
        return true;
      }
    };
    return log;
  }

  var SPARK_SPAN = 16;           // ms: smaller changes stay small on the chart
  var SPARK_EDGE = 2;            // px of air for the line and the end dot
  var SPARK_FROM = 6;            // samples

  // The newest sample is at the right edge; a missing answer is a gap. x and y
  // are the place of the newest sample, null when it is missing. base is a plain
  // line where there are no samples yet; with fewer than SPARK_FROM of them it is all
  // there is besides the dot, for a stroke of a few px would look like dirt.
  function sparkline(values, width, height, limit) {
    var known = values.filter(function (value) { return value !== null; });
    var middle = height / 2;
    if (values.length < SPARK_FROM) {
      var last = values.length && values[values.length - 1] !== null;
      return { path: '', base: 'M0 ' + middle + 'H' + width, x: last ? width - SPARK_EDGE : null, y: last ? middle : null };
    }
    if (!known.length) {
      return { path: '', base: 'M0 ' + middle + 'H' + width, x: null, y: null };
    }
    var low = Math.min.apply(null, known);
    var high = Math.max.apply(null, known);
    var spare = Math.max(0, SPARK_SPAN - (high - low)) / 2;
    low -= spare;
    high += spare;
    var step = (width - 2 * SPARK_EDGE) / (limit - 1);
    var path = '';
    var drawing = false;
    var x = null;
    var y = null;
    values.forEach(function (value, index) {
      x = null;
      y = null;
      if (value !== null) {
        x = Math.round((width - SPARK_EDGE - (values.length - 1 - index) * step) * 10) / 10;
        y = Math.round((height - SPARK_EDGE - (value - low) / (high - low) * (height - 2 * SPARK_EDGE)) * 10) / 10;
        // h0: a lone sample between two gaps is still a dot
        path += (drawing ? 'L' : 'M') + x + ' ' + y + (drawing ? '' : 'h0');
      }
      drawing = value !== null;
    });
    var start = Math.round(width - SPARK_EDGE - (values.length - 1) * step) - 4;
    return { path: path, base: start > 4 ? 'M0 ' + middle + 'H' + start : '', x: x, y: y };
  }

  var Model = {
    formatDuration: formatDuration,
    createSessionClock: createSessionClock,
    formatAgo: formatAgo,
    label: label,
    hasSite: hasSite,
    place: place,
    describe: describe,
    arrange: arrange,
    signalLevel: signalLevel,
    reading: reading,
    answered: answered,
    freshFrom: freshFrom,
    isOld: isOld,
    fastest: fastest,
    testOutcome: testOutcome,
    isOn: isOn,
    say: say,
    seen: seen,
    pauseText: pauseText,
    whitelistAdvice: whitelistAdvice,
    directHint: directHint,
    createAttempts: createAttempts,
    createWish: createWish,
    createPingLog: createPingLog,
    sparkline: sparkline
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = Model;
  }
  if (global) {
    global.Strekoza = global.Strekoza || {};
    global.Strekoza.Model = Model;
  }
})(typeof window !== 'undefined' ? window : null);
