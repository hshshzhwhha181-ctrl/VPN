/*
 * Strekoza VPN - what the app screen says and in which order. Pure functions
 * from the State of bridge.js to texts and lists, without the DOM, so that they
 * can be tested in Node. Plain script, ES2017 max; load before app.js.
 *
 * window.Strekoza.Model = {
 *   formatDuration(ms), formatAgo(ms)
 *   place(server, geo) -> { cc, title, sub, line, lat, lon }
 *   arrange(servers, placeOf) -> [{ country, cc, items: [{ server, place, sub }] }]
 *   signalLevel(ms) -> 0...4
 *   answered(server, before, since), freshFrom(servers, testedAt) -> ms | null,
 *   isOld(server, from), fastest(servers, from) -> url | null,
 *   testOutcome(servers, before, since) -> 'done' | 'silent' | 'failed' | ''
 *   say(state, options) -> { chip, tone, a, b, sub, label, help, update, look }
 *   seen(state) -> { label, plain, share } | null, what the network can read and how
 *                     much of it is cipher
 *   whitelistAdvice(networkType) -> { who, way }, each [sentence, explanation]
 *   createAttempts() -> { ask(bypass), show(state) -> state }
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

  // "Пробую снова." and the like only when the client says it retries
  function sayError(state) {
    var error = state.error || {};
    switch (error.code) {
      case 'update_required':
        // Nothing is broken and a repeat would not help: the picture is that of rest
        return { chip: 'Нужно обновление', tone: '', a: 'Старая версия.', b: 'Обновите.', sub: hasSite(state.server.url) ? error.message : 'Новую версию попросите у того, кто дал вам приложение.', label: COPY.disconnected.label, update: true, look: 'disconnected' };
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

  // The time of day on this device
  function clock(ms) {
    var date = new Date(ms);
    return date.getHours() + ':' + ('0' + date.getMinutes()).slice(-2);
  }

  // Where the traffic of the other apps goes while the client keeps trying, if it says so
  function aside(state) {
    var error = state.error || {};
    if (!error.retrying || error.code === 'offline') {
      return '';
    }
    return state.tunnelUp === true ? 'Интернет на паузе: включена защита при обрыве.' :
      state.tunnelUp === false ? 'Пока интернет идёт без VPN.' : '';
  }

  // options: { editing, switching, restoring, mouse, line } - line is the place of
  // the server in use ("Швеция, Стокгольм") or '' when nobody knows it.
  // help: the white list is explained; update: the way to a new version is offered;
  // look: the status whose picture and colours fit the words.
  function say(state, options) {
    var copy = COPY[options.editing && state.status !== 'setup' ? 'editing' : state.status];
    var out = { chip: copy.chip, tone: copy.tone, a: copy.a, b: copy.b, sub: copy.sub, label: copy.label, help: false, update: false, look: state.status };
    if (options.editing) {
      return out;
    }
    if (state.status === 'error') {
      var error = sayError(state);
      Object.keys(error).forEach(function (key) {
        out[key] = error[key];
      });
      out.sub = (out.sub + ' ' + aside(state)).trim();
      if (state.checking) {
        out.chip = 'Проверяю связь';
        out.tone = 'busy';
      }
    } else if (state.status === 'connecting' && state.viaBypass) {
      out.a = 'Иду в обход.';
      out.sub = STEP_TEXT[state.step] || 'Пробую другой путь к серверу.';
    } else if (state.status === 'connecting') {
      out.sub = STEP_TEXT[state.step] ||
        (options.switching ? 'Меняю сервер.' : options.restoring ? 'Восстанавливаю связь.' : copy.sub);
    } else if (state.status === 'connected' && options.line) {
      out.sub = 'Маршрут: ' + options.line + '.';
    } else if (state.status === 'disconnected' && state.pausedUntil) {
      out.chip = 'Пауза';
      out.a = 'Пауза.';
      out.b = 'Вернусь сам.';
      out.sub = 'VPN включится в ' + clock(state.pausedUntil) + '.';
    } else if (state.status === 'disconnected' && options.mouse) {
      out.b = 'Один клик.';
    }
    return out;
  }

  // What somebody who listens on the network can read; apps that go past the VPN are read
  // as ever, and then the line speaks of the tunnel only. plain: the words without a tunnel;
  // share: how much of them is cipher, one more part with each step that is over. null
  // after a failure, unless the client says that no tunnel is up.
  var STEP_SHARE = { servers: 0.12, key: 0.4, handshake: 0.7 };

  function seen(state) {
    var line = { label: 'Сеть видит', plain: 'какие сайты вы открываете', share: 0 };
    if (state.status === 'connected') {
      line.share = 1;
      if (state.bypassApps && state.bypassApps.enabled && state.bypassApps.count > 0) {
        line.label = 'В туннеле';
      }
    } else if (state.status === 'connecting') {
      line.label = 'Шифрую';
      line.share = STEP_SHARE[state.step] || STEP_SHARE.servers;
    } else if (state.status === 'error') {
      if (!state.error || state.error.code !== 'offline') {
        return state.tunnelUp === false ? line : null;
      }
      line.plain = 'ничего: интернета нет';
    }
    return line;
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
     and so on every few seconds. While the network is known to be the reason, the
     explanation and its buttons stay on screen during these attempts; only an attempt
     the user has asked for looks like a connection.                                    */

  var LASTING = ['whitelist', 'offline'];
  var ASK_LASTS_MS = 5000;       // a tap that starts nothing is forgotten

  function createAttempts() {
    var kept = null;             // { error, networkType } of the last lasting error
    var asked = null;            // { bypass, running, until } the attempt of the last tap

    function withFields(state, fields) {
      return Object.assign({}, state, fields);
    }

    return {
      ask: function (bypass) {
        asked = { bypass: !!bypass, running: false, until: Date.now() + ASK_LASTS_MS };
      },
      // The state to put on screen. checking: an automatic attempt behind a lasting
      // error; viaBypass: the attempt goes around the white list.
      show: function (state) {
        if (asked && !asked.running && Date.now() > asked.until) {
          asked = null;
        }
        if (state.status === 'error') {
          if (asked && asked.running) {
            asked = null;
          }
          kept = state.error && state.error.retrying && LASTING.indexOf(state.error.code) !== -1 ?
            { error: state.error, networkType: state.networkType } : null;
          return state;
        }
        if (state.status === 'connecting') {
          if (asked) {
            asked.running = true;
            return asked.bypass ? withFields(state, { viaBypass: true }) : state;
          }
          // On another network the reason is another one
          if (kept && kept.networkType === state.networkType) {
            return withFields(state, { status: 'error', error: kept.error, checking: true });
          }
        } else {
          asked = null;
        }
        kept = null;
        return state;
      }
    };
  }

  /* ---- The last tap on the button ---------------------------------------------------
     A tap is answered at once. Until the native has followed the screen shows what the
     person asked for; a native that does not follow in time gets the last word.        */

  var WISH_LASTS_MS = 1500;
  var STEADY_MS = 700;           // a second touch this soon after a change is no new wish

  function isOn(state) {
    return state.status === 'connected' || state.status === 'connecting';
  }

  function createWish() {
    var wish = null;             // { on, until }
    var meaning = null;          // what the button shows: true = on
    var changedAt = 0;

    return {
      LASTS_MS: WISH_LASTS_MS,
      // Called for a tap. Returns true (on) or false (off), or null for a tap to ignore:
      // the button changed its meaning under the finger or the finger trembled.
      ask: function () {
        var now = Date.now();
        if (meaning === null || now - changedAt < STEADY_MS) {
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
        if (wish && (Date.now() > wish.until || state.status === 'setup' || state.status === 'permission' ||
            (wish.on ? isOn(state) : !isOn(state)))) {
          wish = null;
        }
        var shown = !wish ? state : Object.assign({}, state, {
          status: wish.on ? 'connecting' : 'disconnecting',
          step: null, error: null, connectedSince: null, pingMs: null, pingAt: null
        });
        if (isOn(shown) !== meaning) {
          changedAt = meaning === null ? 0 : Date.now();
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
    say: say,
    seen: seen,
    whitelistAdvice: whitelistAdvice,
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
