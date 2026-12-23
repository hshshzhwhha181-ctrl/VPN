/*
 * Strekoza VPN - the sheet "Белый список" (Android): the sites and apps that go past
 * the VPN. Plain script, ES2017 max; load after bridge.js and before app.js.
 *
 * var sheet = Strekoza.Direct.create({ sheet, enabled, search, message, sets, ownForm,
 *                                      ownInput, ownError, ownList, apps });
 *   sheet.open(state.direct)   asks the native for the list and draws it
 *   sheet.finish() -> boolean  false when the site being typed cannot be added: the sheet
 *                              stays open and says why
 *   sheet.save() -> Promise    sends the choice, once, if the user changed anything: the
 *                              native restarts a running tunnel for it, so ticks are not
 *                              sent one by one
 *
 * The rest has no page and is exported in Node for the tests:
 *   parseSite(text) -> 'example.ru'   from an address or a link, xn-- for other letters;
 *                                     throws Error with a Russian message
 *   showSite(domain)                  the same with its letters back
 *   fold(text)                        what two spellings of one name have in common
 *   createChoice(list, direct)        what is chosen while the sheet is open
 */
(function (global) {
  'use strict';

  var MAX_OWN = 50;

  /* ---- Domains ------------------------------------------------------------- */

  function parseSite(input) {
    var value = String(input).trim();
    // "Share" in a shop gives a sentence with a link in it
    var link = /https?:\/\/\S+/i.exec(value);
    value = link ? link[0] : value;
    if (!value) {
      throw new Error('Введите адрес сайта.');
    }
    if (/\s/.test(value)) {
      throw new Error('В адресе не должно быть пробелов.');
    }
    var parsed;
    try {
      parsed = new URL(link ? value : 'https://' + value);
    } catch (e) {
      throw new Error('Не похоже на адрес сайта. Пример: example.ru');
    }
    var host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    var labels = host.split('.');
    if (host.charAt(0) === '[' || /^[\d.]+$/.test(host)) {
      throw new Error('Нужно имя сайта, а не цифры. Пример: example.ru');
    }
    if (labels.length < 2 && !parsed.username) {
      throw new Error('Нужен адрес целиком. Пример: example.ru');
    }
    var fits = host.length <= 253 && !parsed.username && !/^\d+$/.test(labels[labels.length - 1]) && labels.every(function (label) {
      return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label);
    });
    if (!fits) {
      throw new Error('Не похоже на адрес сайта. Пример: example.ru');
    }
    return host;
  }

  // Punycode of one label, RFC 3492: a browser gives a Cyrillic name only in this form
  function decodeLabel(label) {
    var cut = label.lastIndexOf('-');
    var out = cut > 0 ? label.slice(0, cut).split('').map(function (char) { return char.charCodeAt(0); }) : [];
    var code = 128;
    var bias = 72;
    var index = 0;
    var at = cut > 0 ? cut + 1 : 0;
    while (at < label.length) {
      var before = index;
      var weight = 1;
      for (var k = 36; ; k += 36) {
        var digit = at < label.length ? '0123456789abcdefghijklmnopqrstuvwxyz'.indexOf(label.charAt(at++)) : -1;
        if (digit < 0) {
          return null;
        }
        digit = digit < 10 ? digit + 26 : digit - 10;
        var threshold = Math.min(26, Math.max(1, k - bias));
        index += digit * weight;
        if (digit < threshold) {
          break;
        }
        weight *= 36 - threshold;
      }
      var size = out.length + 1;
      var delta = before === 0 ? Math.floor(index / 700) : Math.floor((index - before) / 2);
      delta += Math.floor(delta / size);
      for (bias = 0; delta > 455; bias += 36) {
        delta = Math.floor(delta / 35);
      }
      bias += Math.floor(36 * delta / (delta + 38));
      code += Math.floor(index / size);
      if (code > 0xffff) {
        return null;             // no name of a site has such letters
      }
      index %= size;
      out.splice(index++, 0, code);
    }
    return String.fromCharCode.apply(null, out);
  }

  function showSite(domain) {
    return domain.split('.').map(function (label) {
      return (/^xn--/.test(label) && decodeLabel(label.slice(4))) || label;
    }).join('.');
  }

  /* ---- Search ---------------------------------------------------------------- */

  var LATIN = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y',
    'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f',
    'х': 'h', 'ц': 'c', 'ч': 'ch', 'ш': 'sh', 'щ': 'sch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya'
  };

  // A name in Russian letters finds the one in Latin and the other way round; spaces,
  // quotes and hyphens do not count
  function fold(textValue) {
    return textValue.toLowerCase().replace(/кс/g, 'x').replace(/[а-яё]/g, function (letter) { return LATIN[letter]; }).replace(/[^a-z0-9.]/g, '');
  }

  /* ---- The choice -------------------------------------------------------------- */

  // An app follows its group until the user decides about it. Only such decisions are
  // kept: an app that a later list adds to a group is then past the VPN by itself.
  function createChoice(list, direct) {
    var groups = Object.assign({}, direct.groups);
    var decided = {};            // app id -> boolean
    var own = direct.own.map(function (domain) { return domain; });

    function follows(app) {
      return groups[app.group] === true;
    }

    list.apps.forEach(function (app) {
      if (app.selected !== follows(app)) {
        decided[app.id] = app.selected;
      }
    });

    var choice = {
      enabled: direct.enabled,
      changed: false,
      own: own,
      group: function (id) { return groups[id] === true; },
      app: function (app) { return decided.hasOwnProperty(app.id) ? decided[app.id] : follows(app); },
      // Whatever is let past turns the list on: nobody ticks a thing for later
      enable: function (on) {
        choice.enabled = on;
        choice.changed = true;
      },
      setGroup: function (id, on) {
        groups[id] = on;
        choice.enable(choice.enabled || on);
      },
      setApp: function (app, on) {
        decided[app.id] = on;
        choice.enable(choice.enabled || on);
      },
      // Returns the domain, throws what the user should read
      addSite: function (input) {
        var domain = parseSite(input);
        // Only the same name: a part of a listed site may answer from somewhere else
        var same = function (other) { return showSite(other) === showSite(domain); };
        if (own.some(same)) {
          throw new Error('Этот сайт уже добавлен.');
        }
        list.groups.forEach(function (group) {
          var known = groups[group.id] && group.services.filter(function (service) { return service.domains.some(same); })[0];
          if (known) {
            throw new Error('Этот сайт уже в списке: «' + known.name + '».');
          }
        });
        if (own.length >= MAX_OWN) {
          throw new Error('Можно добавить не больше ' + MAX_OWN + ' сайтов.');
        }
        own.push(domain);
        choice.enable(true);
        return domain;
      },
      removeSite: function (domain) {
        own.splice(own.indexOf(domain), 1);
        choice.enable(choice.enabled);
      },
      // For VPN.setDirect()
      toSend: function () {
        var apps = {};
        list.apps.forEach(function (app) {
          if (choice.app(app) !== follows(app)) {
            apps[app.id] = choice.app(app);
          }
        });
        return { enabled: choice.enabled, groups: groups, apps: apps, own: own.slice() };
      }
    };
    return choice;
  }

  var Direct = { parseSite: parseSite, showSite: showSite, fold: fold, createChoice: createChoice, MAX_OWN: MAX_OWN };

  if (typeof module === 'object' && module.exports) {
    module.exports = Direct;
  }
  if (!global) {
    return;
  }

  /* ---- The sheet ----------------------------------------------------------------- */

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var VPN = global.VPN;
  var SETS = [
    { id: 'banks', title: 'Банки', icon: 'bank' },
    { id: 'markets', title: 'Маркетплейсы', icon: 'bag' },
    { id: 'max', title: 'Max', icon: 'chat' }
  ];

  function element(tag, className, textValue) {
    var node = doc.createElement(tag);
    node.className = className;
    if (textValue) {
      node.textContent = textValue;
    }
    return node;
  }

  function checkbox(onChange) {
    var input = doc.createElement('input');
    input.type = 'checkbox';
    input.addEventListener('change', function () { onChange(input.checked); });
    return input;
  }

  // The first letter stands in until the picture has come, or when there is none
  function buildIcon(app) {
    var icon = element('span', 'app-row__icon', app.label.charAt(0).toUpperCase());
    icon.setAttribute('aria-hidden', 'true');
    if (VPN.platform === 'android') {
      var image = doc.createElement('img');
      image.alt = '';
      image.width = 36;
      image.height = 36;
      image.loading = 'lazy';
      image.addEventListener('error', function () {
        icon.removeChild(image);
      });
      image.src = '/appicon/' + encodeURIComponent(app.id);
      icon.appendChild(image);
    }
    return icon;
  }

  Direct.create = function (nodes) {
    var choice = null;           // null until the native has answered
    var groups = [];             // the installed apps: [{ node, rows: [{ app, node, input, key }], all }]
    var request = 0;

    // The switches and ticks as the choice has them: a set takes its apps along
    function render() {
      nodes.enabled.checked = choice.enabled;
      nodes.sheet.classList.toggle('is-off', !choice.enabled);
      sets.forEach(function (set) {
        set.input.checked = choice.group(set.id);
      });
      groups.forEach(function (group) {
        group.rows.forEach(function (row) { row.input.checked = choice.app(row.app); });
        if (group.all) {
          group.all.textContent = group.rows.every(function (row) { return row.input.checked; }) ? 'Снять все' : 'Выбрать все';
        }
      });
    }

    /* ---- Ready sets ---- */

    function buildSet(about) {
      var set = { id: about.id, open: false, services: [], rows: null };
      var head = element('div', 'set__head');
      var words = element('span', 'set__words');
      var icon = element('span', 'set__icon');
      var track = element('label', 'switch set__switch');
      set.node = element('section', 'set');
      set.button = element('button', 'set__open');
      set.count = element('span', 'set__count');
      set.list = element('ul', 'set__list');
      set.input = checkbox(function (on) {
        choice.setGroup(set.id, on);
        render();
      });
      set.input.setAttribute('role', 'switch');
      set.input.setAttribute('aria-label', about.title + ' напрямую');
      set.button.type = 'button';
      set.list.id = 'set-' + set.id;
      set.button.setAttribute('aria-controls', set.list.id);
      set.button.addEventListener('click', function () { openSet(set, !set.open); });
      icon.appendChild(Strekoza.Icons.create(about.icon, 'icon'));
      words.appendChild(element('span', 'set__title', about.title));
      words.appendChild(set.count);
      set.button.appendChild(icon);
      set.button.appendChild(words);
      set.button.appendChild(Strekoza.Icons.create('chevron-right', 'icon set__chevron'));
      track.appendChild(set.input);
      track.appendChild(element('span', 'switch__track'));
      head.appendChild(set.button);
      head.appendChild(track);
      set.node.appendChild(head);
      set.node.appendChild(set.list);
      nodes.sets.appendChild(set.node);
      return set;
    }

    // Hundreds of rows: made when somebody wants to see them. A service without domains is
    // there for its app, and nobody should expect its site to go past the VPN.
    function rowsOf(set) {
      set.rows = set.rows || set.services.map(function (service) {
        var row = { service: service, node: element('li', 'site'), domains: element('span', 'site__domains') };
        row.name = fold(service.name);
        row.keys = service.domains.map(fold);
        row.node.appendChild(element('span', 'site__name', service.name));
        row.node.appendChild(row.domains);
        set.list.appendChild(row.node);
        return row;
      });
      return set.rows;
    }

    // Returns how many services fit. The domain that was looked for comes first.
    function filterSet(set, query) {
      var shown = 0;
      if (set.open || query) {
        rowsOf(set).forEach(function (row) {
          var hits = query ? row.service.domains.filter(function (domain, index) { return row.keys[index].indexOf(query) !== -1; }) : [];
          var rest = row.service.domains.filter(function (domain) { return hits.indexOf(domain) === -1; });
          var fits = !query || hits.length > 0 || row.name.indexOf(query) !== -1;
          row.node.hidden = !fits;
          row.domains.textContent = hits.concat(rest).join(', ') || (set.told ? 'Только приложение' : '');
          shown += fits ? 1 : 0;
        });
      }
      var open = query ? shown > 0 : set.open;
      set.node.hidden = !!query && !shown;
      set.list.hidden = !open;
      set.button.disabled = !!query || !choice;
      set.button.setAttribute('aria-expanded', open ? 'true' : 'false');
      return shown;
    }

    // The head of a long set stays at the top; closing it there must not lose the place
    function openSet(set, open) {
      set.open = open;
      filterSet(set, '');
      if (!open && set.node.offsetTop < nodes.sheet.scrollTop) {
        nodes.sheet.scrollTop = set.node.offsetTop;
      }
    }

    var sets = SETS.map(buildSet);

    nodes.sheet.addEventListener('scroll', function () {
      sets.forEach(function (set) {
        set.node.classList.toggle('is-stuck', !set.list.hidden && nodes.sheet.scrollTop > set.node.offsetTop);
      });
    }, { passive: true });

    /* ---- Own sites ---- */

    function showError(textValue) {
      nodes.ownError.textContent = textValue;
      nodes.ownForm.classList.toggle('is-invalid', !!textValue);
      if (textValue) {
        nodes.ownInput.setAttribute('aria-invalid', 'true');
      } else {
        nodes.ownInput.removeAttribute('aria-invalid');
      }
    }

    function drawOwn() {
      nodes.ownList.textContent = '';
      nodes.ownList.hidden = !choice || !choice.own.length;
      (choice ? choice.own : []).forEach(function (domain, index) {
        var name = showSite(domain);
        var chip = element('li', 'own__chip');
        var remove = element('button', 'own__remove');
        remove.type = 'button';
        remove.setAttribute('aria-label', 'Убрать ' + name);
        remove.appendChild(Strekoza.Icons.create('close', 'icon'));
        remove.addEventListener('click', function () {
          choice.removeSite(domain);
          drawOwn();
          (nodes.ownList.querySelectorAll('button')[Math.max(0, index - 1)] || nodes.ownInput).focus();
        });
        chip.appendChild(element('span', 'own__name', name));
        chip.appendChild(remove);
        nodes.ownList.appendChild(chip);
      });
    }

    // Returns false and says why when the text in the field is no site to add
    function addTyped() {
      if (!choice || !nodes.ownInput.value.trim()) {
        return true;
      }
      try {
        choice.addSite(nodes.ownInput.value);
      } catch (error) {
        showError(error.message);
        return false;
      }
      nodes.ownInput.value = '';
      showError('');
      drawOwn();
      render();
      return true;
    }

    nodes.ownInput.addEventListener('input', function () { showError(''); });
    nodes.ownForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!nodes.ownInput.value.trim()) {
        showError('Введите адрес сайта.');
      }
      if (!addTyped() || nodes.ownError.textContent) {
        nodes.ownInput.focus();
      }
    });

    /* ---- Installed apps ---- */

    function buildRow(app) {
      var node = element('label', 'app-row');
      var mark = element('span', 'app-row__mark');
      var input = checkbox(function (on) {
        choice.setApp(app, on);
        render();
      });
      mark.appendChild(Strekoza.Icons.create('check', 'icon'));
      node.appendChild(input);
      node.appendChild(buildIcon(app));
      node.appendChild(element('span', 'app-row__name', app.label));
      node.appendChild(mark);
      return { app: app, node: node, input: input, key: fold(app.label) };
    }

    function buildGroup(title, apps, withAll) {
      if (!apps.length) {
        return;
      }
      var node = element('section', 'apps__group');
      var head = element('div', 'apps__head');
      var group = { node: node, rows: apps.map(buildRow), all: null };
      head.appendChild(element('h3', 'apps__title', title));
      if (withAll) {
        group.all = element('button', 'apps__all');
        group.all.type = 'button';
        group.all.addEventListener('click', function () {
          var select = group.rows.some(function (row) { return !row.input.checked; });
          group.rows.forEach(function (row) { choice.setApp(row.app, select); });
          render();
        });
        head.appendChild(group.all);
      }
      node.appendChild(head);
      group.rows.forEach(function (row) { node.appendChild(row.node); });
      nodes.apps.appendChild(node);
      groups.push(group);
    }

    function drawApps(apps) {
      var sorted = apps.slice().sort(function (a, b) {
        return (choice.app(b) - choice.app(a)) || a.label.localeCompare(b.label, 'ru');
      });
      var of = function (test) { return sorted.filter(function (app) { return test(app.group); }); };
      buildGroup('Приложения из наборов', of(function (group) { return group !== null && group !== 'services'; }), false);
      buildGroup('Российские сервисы', of(function (group) { return group === 'services'; }), true);
      buildGroup('Остальные приложения', of(function (group) { return group === null; }), false);
    }

    function filterApps(query) {
      return groups.reduce(function (found, group) {
        var shown = group.rows.filter(function (row) {
          row.node.hidden = !!query && row.key.indexOf(query) === -1;
          return !row.node.hidden;
        }).length;
        group.node.hidden = !shown;
        if (group.all) {
          group.all.hidden = !!query;    // the button means the group, not the search result
        }
        return found + shown;
      }, 0);
    }

    /* ---- All of it ---- */

    function filter() {
      var query = fold(nodes.search.value);
      var found = sets.reduce(function (sum, set) { return sum + filterSet(set, query); }, 0) + filterApps(query);
      var own = !!choice && choice.own.some(function (domain) { return fold(showSite(domain)).indexOf(query) !== -1; });
      nodes.sheet.classList.toggle('is-searching', !!query);
      // Out of the way of the results; without any it is what helps
      nodes.ownForm.hidden = !!query && found > 0 && !own;
      say(query && !found && !own ? 'Ничего не нашлось. Сайт можно добавить ниже.' : '');
    }

    function say(textValue) {
      nodes.message.textContent = textValue;
      nodes.message.hidden = !textValue;
    }

    // An old Android takes few sites, and a bank with none has its app past the VPN all the same.
    // Which sites those are is not known of a set that was off.
    function countSites(set) {
      var n = set.services.reduce(function (sum, service) { return sum + service.domains.length; }, 0);
      var tail = n % 100 > 10 && n % 100 < 20 ? 0 : n % 10;
      return n ? n + '\u00a0' + (tail === 1 ? 'сайт' : tail > 1 && tail < 5 ? 'сайта' : 'сайтов') : set.told ? 'Только приложения' : 'Сайты и приложения';
    }

    // The choice is sent as a whole, so nothing can be touched before the list has come
    function setReady(on) {
      [nodes.enabled, nodes.search, nodes.ownInput, nodes.ownForm.querySelector('button')].concat(sets.map(function (set) { return set.input; })).forEach(function (control) {
        control.disabled = !on;
      });
    }

    nodes.search.addEventListener('input', filter);
    nodes.search.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        nodes.search.blur();     // the keyboard goes, the results stay
      }
    });
    nodes.enabled.addEventListener('change', function () {
      choice.enable(nodes.enabled.checked);
      render();
    });

    return {
      open: function (direct) {
        var turn = ++request;
        choice = null;
        groups = [];
        nodes.apps.textContent = '';
        nodes.search.value = '';
        nodes.ownInput.value = '';
        nodes.enabled.checked = direct.enabled;
        nodes.sheet.classList.toggle('is-off', !direct.enabled);
        showError('');
        sets.forEach(function (set) {
          set.open = false;
          set.rows = null;
          set.services = [];
          set.list.textContent = '';
          set.count.textContent = 'Загружаю';
          set.input.checked = direct.groups[set.id];
        });
        setReady(false);
        drawOwn();
        filter();
        VPN.requestDirect().then(function (list) {
          if (turn !== request) {
            return;
          }
          choice = createChoice(list, direct);
          sets.forEach(function (set) {
            set.services = list.groups.filter(function (group) { return group.id === set.id; })[0].services;
            set.told = direct.enabled && !direct.blocked && direct.groups[set.id];
            set.count.textContent = countSites(set);
          });
          drawApps(list.apps);
          drawOwn();
          setReady(true);
          filter();
          render();
        }, function () {
          if (turn === request) {
            sets.forEach(function (set) { set.count.textContent = ''; });
            say('Не удалось получить список. Закройте его и откройте ещё раз.');
          }
        });
      },
      finish: function () {
        var done = addTyped();
        if (!done) {
          nodes.ownInput.focus();
        }
        return done;
      },
      save: function () {
        addTyped();              // typed and left without a tap on "Добавить"
        if (!choice || !choice.changed) {
          return Promise.resolve();
        }
        choice.changed = false;
        return VPN.setDirect(choice.toSend());
      }
    };
  };

  Strekoza.Direct = Direct;
})(typeof window !== 'undefined' ? window : null);
