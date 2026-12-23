/*
 * Strekoza VPN - landing page behaviour. Plain script, ES2017 max.
 * Needs ../shared/{core,icons,hero,flight}.js and site.js.
 *
 *   1. Platform detection: main call to action, "your device" row.
 *   2. Downloads: rows filled from ./api/v1/downloads and ./api/v1/info.
 *   3. The night behind the page: a photo; on wide screens also the video, but
 *      only after the page has loaded and while the hero is in view.
 *   4. The drone of the hero and the live demo in the phone. The demo connects
 *      when it comes into view, and the drone obeys it: a tap on its button
 *      stops and starts the propellers.
 *   5. The drone on the route of "how it works".
 *
 * Traffic: below 700 px and with the browser's data saver on, no video is
 * requested, by this page or by the demo. With the data saver the demo waits
 * for a tap.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var Site = Strekoza.Site;
  var Icons = Strekoza.Icons;

  function byId(id) {
    return doc.getElementById(id);
  }

  function node(tag, className, text) {
    var element = doc.createElement(tag);
    if (className) {
      element.className = className;
    }
    if (text) {
      element.textContent = text;
    }
    return element;
  }

  /* ---- Platform and invite key ------------------------------------------------ */

  var APPS = { android: 'Android', windows: 'Windows', linux: 'Linux' };
  var platform = Site.detectPlatform();
  var hasApp = APPS.hasOwnProperty(platform);
  var viaAmneziaWG = platform === 'ios' || platform === 'macos';
  // Read once: in-page anchors replace the fragment later.
  var inviteKey = Site.inviteKey(global.location.hash);
  var setupHref = Site.pageHref('./setup/') + (inviteKey ? '#k=' + encodeURIComponent(inviteKey) : '');

  var cta = byId('hero-cta');
  var ctaLabel = byId('hero-cta-label');
  var ctaIcon = byId('hero-cta-icon');
  var heroMeta = byId('hero-meta');

  Array.prototype.forEach.call(doc.querySelectorAll('[data-setup-link]'), function (link) {
    link.setAttribute('href', setupHref);
  });

  function setCta(label, href, options) {
    ctaLabel.textContent = label;
    cta.setAttribute('href', href);
    ctaIcon.setAttribute('href', '#sz-' + ((options && options.icon) || 'download'));
    if (options && options.download) {
      cta.setAttribute('download', options.download);
    } else {
      cta.removeAttribute('download');
    }
    if (options && options.external) {
      cta.setAttribute('target', '_blank');
      cta.setAttribute('rel', 'noopener noreferrer');
    } else {
      cta.removeAttribute('target');
      cta.removeAttribute('rel');
    }
  }

  (function markOwnDevice() {
    var row = byId('download-' + (viaAmneziaWG ? 'amneziawg' : platform));
    if (row) {
      row.classList.add('is-yours');
      row.querySelector('.hangar__yours').hidden = false;
    }
    if (hasApp) {
      setCta('Скачать для ' + APPS[platform], '#download-' + platform);
    } else if (viaAmneziaWG) {
      setCta('Настроить через AmneziaWG', setupHref, { icon: 'qr' });
      heroMeta.textContent = platform === 'ios' ?
        'На iPhone и iPad — через приложение AmneziaWG: страница покажет QR-код.' :
        'На Mac — через приложение AmneziaWG: страница создаст файл конфигурации.';
    }
  })();

  /* ---- Downloads ---------------------------------------------------------------- */

  var EXTENSIONS = ['.apk', '.exe', '.appimage', '.deb'];
  var EXTENSION_LABELS = { '.appimage': 'AppImage', '.deb': '.deb', '.apk': 'APK', '.exe': '.exe' };
  var MAX_FILES_PER_PLATFORM = 4;

  function extensionOf(name) {
    var dot = name.lastIndexOf('.');
    return dot < 0 ? '' : name.slice(dot).toLowerCase();
  }

  // Keeps only well-formed entries and groups them by platform, preferred format first.
  function groupFiles(files) {
    var groups = { android: [], windows: [], linux: [] };
    (Array.isArray(files) ? files : []).forEach(function (file) {
      if (!file || typeof file.name !== 'string' || !/^[^\/\\\u0000-\u001f]{1,200}$/.test(file.name) || !groups[file.platform]) {
        return;
      }
      groups[file.platform].push({
        name: file.name,
        size: typeof file.size === 'number' ? file.size : 0,
        extension: extensionOf(file.name),
        // Relative on purpose: the site may be mounted under a path prefix.
        href: './downloads/' + encodeURIComponent(file.name)
      });
    });
    Object.keys(groups).forEach(function (key) {
      groups[key].sort(function (a, b) {
        var order = EXTENSIONS.indexOf(a.extension) - EXTENSIONS.indexOf(b.extension);
        // Within one format the highest version goes first.
        return order || b.name.localeCompare(a.name, 'en', { numeric: true });
      });
      groups[key] = groups[key].slice(0, MAX_FILES_PER_PLATFORM);
    });
    return groups;
  }

  function safeHttpUrl(value) {
    if (typeof value !== 'string') {
      return null;
    }
    try {
      var url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch (error) {
      return null;
    }
  }

  function fileMeta(file) {
    return file.name + ' ·\u00a0' + Site.formatBytes(file.size);
  }

  function disabledButton(label) {
    var button = node('span', 'btn btn--ghost', label);
    button.setAttribute('aria-disabled', 'true');
    return button;
  }

  function renderRow(key, files, releasesUrl, reachable) {
    var row = byId('download-' + key);
    var actions = row.querySelector('[data-actions]');
    var own = row.classList.contains('is-yours');
    actions.textContent = '';

    if (files.length) {
      var several = files.length > 1;
      files.forEach(function (file, index) {
        var wrap = node('div', 'hangar__file');
        var link = node('a', 'btn ' + (own && index === 0 ? 'btn--primary' : 'btn--ghost'));
        link.href = file.href;
        link.setAttribute('download', file.name);
        link.appendChild(Icons.create('download', 'icon'));
        link.appendChild(doc.createTextNode(several ? 'Скачать ' + (EXTENSION_LABELS[file.extension] || '') : 'Скачать'));
        wrap.appendChild(link);
        wrap.appendChild(node('span', 'hangar__meta', fileMeta(file)));
        actions.appendChild(wrap);
      });
      return;
    }
    if (releasesUrl) {
      var releases = node('a', 'btn btn--ghost');
      releases.href = releasesUrl;
      releases.target = '_blank';
      releases.rel = 'noopener noreferrer';
      releases.appendChild(doc.createTextNode('Страница релизов'));
      releases.appendChild(Icons.create('external', 'icon'));
      actions.appendChild(releases);
      return;
    }
    actions.appendChild(disabledButton(reachable ? 'Скоро' : 'Недоступно'));
  }

  function renderDownloads(groups, releasesUrl, reachable) {
    Object.keys(APPS).forEach(function (key) {
      renderRow(key, groups[key], releasesUrl, reachable);
    });
    if (!hasApp) {
      return;
    }
    var best = groups[platform][0];
    var label = 'Скачать для ' + APPS[platform];
    if (best) {
      setCta(label, best.href, { download: best.name });
      heroMeta.textContent = fileMeta(best);
    } else if (releasesUrl) {
      setCta(label, releasesUrl, { external: true, icon: 'external' });
      heroMeta.textContent = 'Установщики лежат на странице релизов.';
    }
  }

  function showServer(info) {
    var chip = byId('server-chip');
    var location = typeof info.location === 'string' ? info.location.trim().slice(0, 60) : '';
    byId('server-chip-text').textContent = location ? 'Сервер на связи · ' + location : 'Сервер на связи';
    chip.hidden = false;

    // The link people paste into an app that was built without a server address.
    var base = global.location.origin + global.location.pathname.replace(/[^\/]*$/, '');
    var link = base + (inviteKey ? '#k=' + encodeURIComponent(inviteKey) : '');
    byId('invite-link').textContent = link;
    byId('invite').hidden = false;
    byId('invite-copy').addEventListener('click', function () {
      Site.copyText(link).then(function () {
        Strekoza.toast('Ссылка скопирована.');
      }, function () {
        Strekoza.toast('Не удалось скопировать. Выделите ссылку вручную.', { tone: 'error' });
      });
    });
  }

  function showDownloadNotice(text) {
    byId('download-notice-text').textContent = text;
    byId('download-notice').hidden = false;
  }

  (function loadDownloads() {
    var none = groupFiles([]);
    if (global.location.protocol === 'file:') {
      renderDownloads(none, null, false);
      showDownloadNotice('Страница открыта как файл, без сервера. Ссылки на установщики появятся, когда её отдаёт сервер Стрекозы.');
      return;
    }
    // Either request may fail on its own; the page works with whatever arrived.
    var settle = function (promise) {
      return promise.then(function (value) { return value; }, function () { return null; });
    };
    Promise.all([settle(Site.api('./api/v1/downloads')), settle(Site.api('./api/v1/info'))]).then(function (results) {
      var downloads = results[0];
      var info = results[1];
      var releasesUrl = info ? safeHttpUrl(info.releasesUrl) : null;
      renderDownloads(downloads ? groupFiles(downloads.files) : none, releasesUrl, downloads !== null);
      if (!downloads) {
        showDownloadNotice(releasesUrl ?
          'Сервер не отдал список файлов. Установщики можно взять на странице релизов.' :
          'Сервер не ответил. Обновите страницу чуть позже.');
      }
      if (info) {
        showServer(info);
      }
    });
  })();

  /* ---- What this visitor's device and network allow ------------------------------ */

  var connection = global.navigator.connection;
  var saveData = !!(connection && connection.saveData);

  // A media query that is asked again by whoever needs it; false where there is none
  function media(query) {
    return global.matchMedia ? global.matchMedia(query) : { matches: false };
  }

  var roomy = media('(min-width: 700px)');
  var sideBySide = media('(min-width: 860px)');   // the route runs from left to right, see landing.css

  function videoAllowed() {
    return roomy.matches && !saveData;
  }

  // Calls back with true or false as the element comes and goes. Without the
  // observer (old browsers) everything counts as seen.
  function watch(element, share, callback) {
    if (!('IntersectionObserver' in global)) {
      callback(true);
      return;
    }
    new global.IntersectionObserver(function (entries) {
      var entry = entries[entries.length - 1];
      callback(entry.isIntersecting && entry.intersectionRatio >= share);
    }, { threshold: [share] }).observe(element);
  }

  /* ---- The night behind the page --------------------------------------------------- */

  var heroSeen = true;
  var pageLoaded = false;
  var night = Strekoza.Flight.create(byId('backdrop'));

  function updateNight() {
    night.setActive(pageLoaded && heroSeen && videoAllowed());
  }

  /* ---- The drone and the live demo ---------------------------------------------------- */

  var drone = Strekoza.Hero.create(byId('drone'));

  var demo = (function () {
    var frame = byId('demo');
    var startButton = byId('demo-start');
    var opaque = global.location.protocol === 'file:';   // the frame then is another origin to us
    var requested = false;
    var app = null;            // window of the demo once it runs
    var seen = false;
    var launched = false;

    function launch() {
      if (app && seen && !launched) {
        launched = true;
        app.VPN.connect().catch(function () { /* the demo shows its own errors */ });
      }
    }

    // The app plays the same video while it is connected. Where this page may not
    // load it, neither may the demo: its Flight then keeps the photo.
    function withoutVideo(target) {
      var asset = target.Strekoza.asset;
      target.Strekoza.asset = function (path) {
        return /\.(mp4|webm)$/.test(path) ? '' : asset(path);
      };
    }

    function reveal() {
      if (!requested) {
        return;
      }
      if (!opaque) {
        // A 404 page also fires "load": make sure that the app has really started
        var target = frame.contentWindow;
        if (!target || !target.VPN || !target.Strekoza) {
          return;
        }
        app = target;
        if (!videoAllowed()) {
          withoutVideo(app);
        }
        app.VPN.subscribe(function (state) {
          if (launched) {
            drone.setStatus(state.status);
          }
        });
      }
      frame.classList.add('is-ready');
      byId('demo-caption').textContent = 'Живое демо. Кнопка на экране работает.';
      launch();
    }

    function request() {
      if (requested) {
        return;
      }
      requested = true;
      startButton.hidden = true;
      frame.src = './app/index.html?autoplay=' + (opaque ? 1 : 0);
    }

    frame.addEventListener('load', reveal);
    startButton.addEventListener('click', request);

    return {
      offer: function () {
        if (saveData) {
          startButton.hidden = requested;
        } else {
          request();
        }
      },
      see: function (value) {
        seen = value;
        launch();
      },
      // A frame that is not rendered gets no animation frames, so the demo rests
      rest: function (value) {
        frame.classList.toggle('is-paused', value);
      }
    };
  })();

  watch(byId('phone'), 0.4, demo.see);

  watch(byId('hero'), 0, function (visible) {
    heroSeen = visible;
    byId('hero').classList.toggle('is-resting', !visible);
    demo.rest(!visible);
    updateNight();
  });

  // One blue button at a time: the one in the bar takes over from the one in the hero
  watch(cta, 0, function (visible) {
    var bar = byId('masthead-cta');
    bar.classList.toggle('btn--primary', !visible);
    bar.classList.toggle('btn--ghost', visible);
  });

  function onLoaded() {
    // Leave the first moments to the text and the pictures
    global.setTimeout(function () {
      pageLoaded = true;
      updateNight();
      demo.offer();
    }, 300);
  }

  if (doc.readyState === 'complete') {
    onLoaded();
  } else {
    global.addEventListener('load', onLoaded);
  }

  /* ---- The route of the three steps ------------------------------------------------------ */

  (function initRoute() {
    var route = byId('route');
    var stops = route.querySelectorAll('.steps__item');
    var READING_LINE = 0.62;   // the drone keeps to this share of the height of the window
    var queued = false;
    var reached = false;       // side by side: the flight has begun

    function update() {
      queued = false;
      var length = stops[stops.length - 1].offsetTop - stops[0].offsetTop;
      var share = 1;
      if (!Strekoza.Motion.reduced) {
        if (sideBySide.matches) {
          share = reached ? 1 : 0;
        } else if (length > 0) {
          var ahead = global.innerHeight * READING_LINE - route.getBoundingClientRect().top;
          share = Math.min(1, Math.max(0, ahead / length));
        }
      }
      route.style.setProperty('--length', length + 'px');
      route.style.setProperty('--p', share.toFixed(3));
    }

    function queue() {
      if (!queued) {
        queued = true;
        global.requestAnimationFrame(update);
      }
    }

    update();
    global.addEventListener('scroll', function () {
      if (!sideBySide.matches) {
        queue();
      }
    }, { passive: true });
    global.addEventListener('resize', function () {
      updateNight();
      queue();
    });
    if (doc.fonts && doc.fonts.ready) {
      doc.fonts.ready.then(queue);
    }
    Strekoza.Motion.onChange(queue);
    watch(route, 0.6, function (visible) {
      reached = reached || visible;
      queue();
    });
  })();
})(window);
