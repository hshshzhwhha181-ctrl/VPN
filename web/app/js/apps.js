/*
 * Strekoza VPN - the sheet "Приложения мимо VPN" (Android). Plain script,
 * ES2017 max; load after bridge.js and before app.js.
 *
 * var sheet = Strekoza.Apps.create({ list, search, searchRow, enabled });
 *   sheet.open(bypassApps)   asks the native for the installed apps and draws them
 *   sheet.save() -> Promise  sends the choice, once, if the user changed anything:
 *                            the native restarts a running tunnel for it, so ticks
 *                            are not sent one by one
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var VPN = global.VPN;

  function element(tag, className, textValue) {
    var node = doc.createElement(tag);
    node.className = className;
    if (textValue) {
      node.textContent = textValue;
    }
    return node;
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

  function create(nodes) {
    var groups = [];             // [{ node, rows: [{ app, node, input }], all }]
    var dirty = false;
    var request = 0;

    function rows() {
      return groups.reduce(function (all, group) { return all.concat(group.rows); }, []);
    }

    // A tick means "past the VPN", so the first one also turns the whole thing on
    function touched(selected) {
      dirty = true;
      if (selected) {
        nodes.enabled.checked = true;
      }
      renderAll();
    }

    function buildRow(app) {
      var node = element('label', 'app-row');
      var input = doc.createElement('input');
      input.type = 'checkbox';
      input.checked = app.selected;
      input.addEventListener('change', function () {
        touched(input.checked);
      });
      node.appendChild(input);
      node.appendChild(buildIcon(app));
      node.appendChild(element('span', 'app-row__name', app.label));
      var mark = element('span', 'app-row__mark');
      mark.appendChild(Strekoza.Icons.create('check', 'icon'));
      node.appendChild(mark);
      return { app: app, node: node, input: input };
    }

    function buildGroup(title, apps, withAll) {
      var node = element('section', 'apps__group');
      var head = element('div', 'apps__head');
      head.appendChild(element('h3', 'apps__title', title));
      var group = { node: node, rows: apps.map(buildRow), all: null };
      if (withAll) {
        group.all = element('button', 'apps__all');
        group.all.type = 'button';
        group.all.addEventListener('click', function () {
          var select = group.rows.some(function (row) { return !row.input.checked; });
          group.rows.forEach(function (row) { row.input.checked = select; });
          touched(select);
        });
        head.appendChild(group.all);
      }
      node.appendChild(head);
      group.rows.forEach(function (row) { node.appendChild(row.node); });
      nodes.list.appendChild(node);
      groups.push(group);
    }

    function renderAll() {
      groups.forEach(function (group) {
        if (group.all) {
          var every = group.rows.every(function (row) { return row.input.checked; });
          group.all.textContent = every ? 'Снять все' : 'Выбрать все';
        }
      });
    }

    function message(textValue) {
      nodes.list.textContent = '';
      groups = [];
      nodes.list.appendChild(element('p', 'apps__message', textValue));
    }

    function draw(apps) {
      nodes.list.textContent = '';
      groups = [];
      apps.sort(function (a, b) {
        return (b.selected - a.selected) || a.label.localeCompare(b.label, 'ru');
      });
      var recommended = apps.filter(function (app) { return app.recommended; });
      var other = apps.filter(function (app) { return !app.recommended; });
      if (!apps.length) {
        message('Приложений не нашлось.');
      }
      if (recommended.length) {
        buildGroup('Российские сервисы', recommended, true);
      }
      if (other.length) {
        buildGroup(recommended.length ? 'Остальные приложения' : 'Приложения', other, false);
      }
      nodes.searchRow.hidden = apps.length < 8;
      renderAll();
      filter();
    }

    function filter() {
      var query = nodes.search.value.trim().toLowerCase().replace(/ё/g, 'е');
      var found = 0;
      groups.forEach(function (group) {
        var shown = 0;
        group.rows.forEach(function (row) {
          var fits = !query || row.app.label.toLowerCase().replace(/ё/g, 'е').indexOf(query) !== -1;
          row.node.hidden = !fits;
          shown += fits ? 1 : 0;
        });
        group.node.hidden = !shown;
        if (group.all) {
          group.all.hidden = !!query;    // the button means the group, not the search result
        }
        found += shown;
      });
      var empty = nodes.list.querySelector('.apps__nothing');
      if (!found && groups.length && !empty) {
        nodes.list.appendChild(element('p', 'apps__message apps__nothing', 'Ничего не нашлось.'));
      } else if (found && empty) {
        nodes.list.removeChild(empty);
      }
    }

    nodes.search.addEventListener('input', filter);
    nodes.enabled.addEventListener('change', function () {
      dirty = true;
    });

    return {
      open: function (bypassApps) {
        var turn = ++request;
        dirty = false;
        nodes.search.value = '';
        nodes.searchRow.hidden = true;
        nodes.enabled.checked = !!(bypassApps && bypassApps.enabled);
        // The switch is sent together with the list, so it waits for the list
        nodes.enabled.disabled = true;
        message('Загружаю список.');
        VPN.requestApps().then(function (apps) {
          if (turn === request) {
            nodes.enabled.disabled = false;
            draw(apps);
          }
        }, function () {
          if (turn === request) {
            message('Не удалось получить список приложений.');
          }
        });
      },
      save: function () {
        if (!dirty) {
          return Promise.resolve();
        }
        dirty = false;
        var ids = rows().filter(function (row) { return row.input.checked; }).map(function (row) { return row.app.id; });
        return VPN.setBypassApps(nodes.enabled.checked, ids);
      }
    };
  }

  Strekoza.Apps = { create: create };
})(window);
