/*
 * Strekoza VPN - landing page behaviour. Plain script, ES2017 max.
 * Needs ../shared/{core,icons,drone,backdrop}.js and site.js.
 *
 *   1. Platform detection: main call to action, "your device" row.
 *   2. Downloads: rows filled from ./api/v1/downloads and ./api/v1/info.
 *   3. Live demo in the phone frame (static mock until it has loaded).
 *   4. The hero flight: the drone circles the phone on the tilted ring
 *      (behind it on the far half, in front on the near half) and every
 *      few laps leaves for a pass along the free lane of the hero.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;
  var Site = Strekoza.Site;
  var Icons = Strekoza.Icons;
  var TAU = Math.PI * 2;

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
  var viaWireGuard = platform === 'ios' || platform === 'macos';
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
    var row = byId('download-' + (viaWireGuard ? 'wireguard' : platform));
    if (row) {
      row.classList.add('is-yours');
      row.querySelector('.hangar__yours').hidden = false;
    }
    if (hasApp) {
      setCta('Скачать для ' + APPS[platform], '#download-' + platform);
    } else if (viaWireGuard) {
      setCta('Настроить через WireGuard', setupHref, { icon: 'qr' });
      heroMeta.textContent = platform === 'ios' ?
        'На iPhone и iPad — через официальное приложение WireGuard: страница покажет QR-код.' :
        'На Mac — через официальное приложение WireGuard: страница создаст файл конфигурации.';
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
        var link = node('a', 'btn ' + (own && index === 0 ? 'btn--primary' : 'btn--tint-blue'));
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

  /* ---- Live demo ---------------------------------------------------------------- */

  (function initDemo() {
    var frame = byId('demo');

    // Same-origin: make sure the app really booted (a 404 page also fires "load").
    // From file:// the frame is opaque to us; trust the load event.
    function booted() {
      try {
        return Boolean(frame.contentWindow.VPN);
      } catch (error) {
        return true;
      }
    }

    function reveal() {
      if (booted()) {
        frame.classList.add('is-ready');
      }
    }

    frame.addEventListener('load', reveal);
    try {
      var inner = frame.contentDocument;
      if (inner && inner.readyState === 'complete' && inner.location.href !== 'about:blank') {
        reveal();
      }
    } catch (error) {
      // Cross-origin (file://): wait for the load event.
    }
  })();

  /* ---- Backdrop ------------------------------------------------------------------ */

  var stage = byId('stage');
  var copy = byId('hero-copy');
  var title = byId('hero-title');
  var flight = byId('flight');
  var orbit = byId('orbit');
  var phone = byId('phone');
  var backdrop = Strekoza.Backdrop.create(byId('backdrop'), { mood: 'calm' });

  /* ---- Hero flight --------------------------------------------------------------- */

  var LAP_SECONDS = 7.5;
  var OMEGA = TAU / LAP_SECONDS;
  var FAR_SCALE = 0.56;                 // craft scale at the far point of the ring
  var SIDE_SCALE = (1 + FAR_SCALE) / 2; // and at its left and right ends
  var POSE_ANGLE = 0.1 * Math.PI;       // where the craft sits at t = 0 (and under reduced motion)
  var FOLLOW_LAG = 0.22;                // seconds the craft trails its target (spring follower)

  var geometry = null;
  var route = null;
  var drone = Strekoza.Drone.create(flight, { size: 96 });
  var airborne = false;
  var inFront = null;

  function ringPoint(theta) {
    var g = geometry;
    var lx = g.radius * Math.cos(theta);
    var ly = g.radius * g.squash * Math.sin(theta);
    var depth = Math.sin(theta);        // 1 = nearest to the viewer
    return {
      x: g.cx + lx * g.cos - ly * g.sin,
      y: g.cy + lx * g.sin + ly * g.cos,
      scale: FAR_SCALE + (1 - FAR_SCALE) * (depth + 1) / 2,
      front: depth > 0
    };
  }

  // Catmull-Rom through timed waypoints; first and last entries only shape the tangents.
  function splineAt(points, time) {
    var i = 1;
    while (i < points.length - 3 && time > points[i + 1].at) {
      i++;
    }
    var p0 = points[i - 1];
    var p1 = points[i];
    var p2 = points[i + 1];
    var p3 = points[i + 2];
    var u = Math.min(1, Math.max(0, (time - p1.at) / (p2.at - p1.at)));
    var u2 = u * u;
    var u3 = u2 * u;
    function blend(key) {
      return 0.5 * (2 * p1[key] + (p2[key] - p0[key]) * u +
        (2 * p0[key] - 5 * p1[key] + 4 * p2[key] - p3[key]) * u2 +
        (3 * p1[key] - p0[key] - 3 * p2[key] + p3[key]) * u3);
    }
    return { x: blend('x'), y: blend('y'), scale: blend('scale'), front: false };
  }

  /*
   * One cycle = laps on the ring from `joinAngle` to `leaveAngle` (the left end,
   * where the craft is heading away from the viewer), then the excursion back
   * to `joinAngle`. The excursion keeps clear of the copy:
   *   side by side - along the free band above the headline and back;
   *   stacked      - over the top of the phone through the gap under the copy.
   */
  function buildRoute() {
    var g = geometry;
    var leaveAngle;
    var joinAngle;
    var legs;
    var cruise = g.wide ? 0.8 : 0.9;
    if (g.wide) {
      joinAngle = 1.32 * Math.PI;
      leaveAngle = 5 * Math.PI;
      legs = [
        { x: g.laneRight, y: g.laneY + 26, scale: cruise, after: 1.5 },
        { x: (g.laneLeft + g.laneRight) / 2, y: g.laneY, scale: cruise, after: 1.5 },
        { x: g.laneLeft, y: g.laneY, scale: cruise, after: 1.5 },
        { x: g.laneLeft - 6, y: g.laneY - 4, scale: cruise, after: 0.9 },
        { x: (g.laneLeft + g.laneRight) / 2, y: g.laneY + 4, scale: cruise, after: 1.5 },
        { x: g.laneRight, y: g.laneY + 10, scale: cruise * 0.9, after: 1.4 }
      ];
    } else {
      joinAngle = 0;
      leaveAngle = 3 * Math.PI;
      legs = [
        { x: g.laneLeft, y: g.laneY + 14, scale: cruise, after: 1.1 },
        { x: (g.laneLeft + g.laneRight) / 2, y: g.laneY, scale: cruise, after: 1.2 },
        { x: g.laneRight, y: g.laneY + 14, scale: cruise, after: 1.2 }
      ];
    }
    var ringTime = (leaveAngle - joinAngle) / OMEGA;
    var returnTime = g.wide ? 1.3 : 1.1;
    var lead = 0.4; // seconds of ring on each side of the excursion, for the tangents

    var points = [];
    function push(point, at) {
      points.push({ x: point.x, y: point.y, scale: point.scale, at: at });
    }
    push(ringPoint(leaveAngle - OMEGA * lead), -lead);
    push(ringPoint(leaveAngle), 0);
    var clock = 0;
    legs.forEach(function (leg) {
      clock += leg.after;
      push(leg, clock);
    });
    clock += returnTime;
    push(ringPoint(joinAngle), clock);
    push(ringPoint(joinAngle + OMEGA * lead), clock + lead);

    return {
      joinAngle: joinAngle,
      ringTime: ringTime,
      total: ringTime + clock,
      points: points,
      // Start the clock where the craft looks best standing still.
      offset: ((POSE_ANGLE - joinAngle) % TAU + TAU) % TAU / OMEGA
    };
  }

  function poseAt(time) {
    var t = ((time + route.offset) % route.total + route.total) % route.total;
    if (t <= route.ringTime) {
      return ringPoint(route.joinAngle + OMEGA * t);
    }
    return splineAt(route.points, t - route.ringTime);
  }

  function setFront(front) {
    if (front !== inFront) {
      inFront = front;
      flight.classList.toggle('is-front', front);
    }
  }

  function measure() {
    var box = flight.getBoundingClientRect();
    var ring = orbit.getBoundingClientRect();      // box of the tilted ring; same centre
    var copyBox = copy.getBoundingClientRect();
    var stageBox = stage.getBoundingClientRect();
    var phoneBox = phone.getBoundingClientRect();
    var style = global.getComputedStyle(stage);
    var tilt = (parseFloat(style.getPropertyValue('--orbit-tilt')) || 0) * Math.PI / 180;
    var wide = stageBox.left >= copyBox.right - 1;
    var size = Math.round(Math.min(150, Math.max(78, box.width * 0.105 + 34)));

    var cx = ring.left + ring.width / 2 - box.left;
    var reach = size * SIDE_SCALE / 2;             // half of the craft at the ends of the ring
    // Between the two rings, pulled in where that would carry the craft out of
    // the hero or, side by side, into the headline.
    var radius = Math.min(orbit.offsetWidth / 2 * 0.915, Math.min(cx, box.width - cx) - reach - 4);
    if (wide) {
      var text = doc.createRange();
      text.selectNodeContents(title);
      radius = Math.min(radius, cx - (text.getBoundingClientRect().right - box.left) - reach - 20);
    }
    geometry = {
      wide: wide,
      cx: cx,
      cy: ring.top + ring.height / 2 - box.top,
      radius: radius,
      squash: parseFloat(style.getPropertyValue('--orbit-squash')) || 0.3,
      cos: Math.cos(tilt),
      sin: Math.sin(tilt)
    };
    if (wide) {
      // The band between the top of the hero and the first line of the copy
      geometry.laneY = Math.max(size * 0.36, (copyBox.top - box.top) * 0.42);
      geometry.laneLeft = copyBox.left - box.left + size * 0.62;
      geometry.laneRight = stageBox.left - box.left - size * 0.2;
    } else {
      // The gap between the copy and the phone; a large craft keeps to its lower part
      geometry.laneY = Math.max((copyBox.bottom + phoneBox.top) / 2 - 4, copyBox.bottom + size * 0.42 + 8) - box.top;
      geometry.laneLeft = Math.max(size * 0.6, geometry.cx - geometry.radius * 0.8);
      geometry.laneRight = Math.min(box.width - size * 0.6, geometry.cx + geometry.radius * 0.8);
    }
    route = buildRoute();
    drone.setSize(size);
    backdrop.setFocus(phoneBox.left + phoneBox.width / 2, Math.min(global.innerHeight * 0.62, phoneBox.top + phoneBox.height * 0.4 + global.pageYOffset));
  }

  function takeOff() {
    airborne = true;
    drone.set({ lights: 'blink', trail: 1, cone: 0.55, brightness: 1 });
    drone.jumpTo(poseAt(0));
    setFront(poseAt(0).front);
    drone.patrol(function (t) {
      setFront(poseAt(t - FOLLOW_LAG).front);
      return poseAt(t);
    }, { stiffness: 26, speed: 1200 });
  }

  // Out of sight: land where it is, which also frees the frame loop.
  function land() {
    airborne = false;
    drone.park(drone.position());
  }

  var relayoutQueued = false;
  function queueRelayout() {
    if (relayoutQueued) {
      return;
    }
    relayoutQueued = true;
    global.requestAnimationFrame(function () {
      relayoutQueued = false;
      measure();
      if (Strekoza.Motion.reduced) {
        takeOff(); // re-pose the static frame
      }
    });
  }

  measure();
  takeOff();

  global.addEventListener('resize', queueRelayout);
  Strekoza.Motion.onChange(queueRelayout);
  if (doc.fonts && doc.fonts.ready) {
    doc.fonts.ready.then(queueRelayout);
  }

  if ('IntersectionObserver' in global) {
    new global.IntersectionObserver(function (entries) {
      var visible = entries[entries.length - 1].isIntersecting;
      // Out of sight nothing in the hero animates; a frame that is not rendered
      // gets no animation frames, so the demo rests too.
      byId('hero').classList.toggle('is-resting', !visible);
      byId('demo').classList.toggle('is-paused', !visible);
      if (visible && !airborne) {
        takeOff();
      } else if (!visible && airborne) {
        land();
      }
    }).observe(byId('hero'));
  }
})(window);
