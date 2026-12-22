/*
 * Strekoza VPN - helpers shared by the landing, setup and admin pages.
 * Plain script, ES2017 max; loadable in Node for tests.
 *
 * Strekoza.Site = {
 *   detectPlatform(nav?) -> 'android' | 'ios' | 'macos' | 'windows' | 'linux' | 'other'
 *   formatBytes(n)       -> '14,2 МБ' (number and unit joined by a no-break space)
 *   formatAgo(ms)        -> '5 мин назад' (ms = elapsed time)
 *   plural(n, one, few, many) -> Russian plural form for n
 *   inviteKey(hash)      -> enroll key from a '#k=KEY' fragment, or null
 *   api(url, options)    -> Promise<parsed JSON | null>; rejects with an Error that has
 *                           .code ('network' | 'bad_response' | server error code),
 *                           .status (0 when the server was not reached) and
 *                           .retryAfter (seconds, or null)
 *   copyText(text)       -> Promise<void>
 *   pageHref(dir)        -> dir itself ('./setup/'); from file:// 'dir + index.html',
 *                           because a browser lists the folder instead of opening the page
 * }
 * In a browser the script also applies pageHref to every static link to a folder.
 */
(function (root) {
  'use strict';

  /* ---- Platform ---------------------------------------------------------- */

  function detectPlatform(nav) {
    var n = nav || root.navigator || {};
    var ua = String(n.userAgent || '');
    if (/Android/i.test(ua)) {
      return 'android';
    }
    if (/iPhone|iPad|iPod/i.test(ua)) {
      return 'ios';
    }
    if (/Macintosh|Mac OS X/i.test(ua)) {
      // iPadOS asks for the desktop site and reports itself as a Mac with a touch screen
      return n.maxTouchPoints > 1 ? 'ios' : 'macos';
    }
    if (/Windows/i.test(ua)) {
      return 'windows';
    }
    if (/Linux|X11|CrOS/i.test(ua)) {
      return 'linux';
    }
    return 'other';
  }

  /* ---- Formatting -------------------------------------------------------- */

  var BYTE_UNITS = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];

  // Same rounding as the app screen, so numbers read alike everywhere.
  function formatBytes(bytes) {
    var value = typeof bytes === 'number' && isFinite(bytes) && bytes > 0 ? bytes : 0;
    var unit = 0;
    while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
      value /= 1024;
      unit++;
    }
    var digits = unit === 0 || value >= 100 ? 0 : 1;
    return value.toFixed(digits).replace('.', ',') + '\u00a0' + BYTE_UNITS[unit];
  }

  function plural(n, one, few, many) {
    var mod10 = n % 10;
    var mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) {
      return one;
    }
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
      return few;
    }
    return many;
  }

  function formatAgo(elapsedMs) {
    var seconds = Math.max(0, Math.floor(elapsedMs / 1000));
    if (seconds < 10) {
      return 'только что';
    }
    if (seconds < 60) {
      return seconds + ' с назад';
    }
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
      return minutes + ' мин назад';
    }
    var hours = Math.floor(minutes / 60);
    if (hours < 24) {
      return hours + ' ч назад';
    }
    var days = Math.floor(hours / 24);
    return days + ' ' + plural(days, 'день', 'дня', 'дней') + ' назад';
  }

  /* ---- Invite key -------------------------------------------------------- */

  function inviteKey(hash) {
    var match = /^#?k=([^&]{1,256})$/.exec(String(hash || ''));
    if (!match) {
      return null;
    }
    try {
      return decodeURIComponent(match[1]);
    } catch (error) {
      return match[1];
    }
  }

  /* ---- API --------------------------------------------------------------- */

  function apiError(code, status, retryAfter) {
    var error = new Error(code);
    error.code = code;
    error.status = status;
    error.retryAfter = retryAfter;
    return error;
  }

  function api(url, options) {
    // Opened from disk there is no server; do not even try (the browser would
    // log a failed request for every call).
    if (root.location && root.location.protocol === 'file:') {
      return Promise.reject(apiError('network', 0, null));
    }
    var settings = Object.assign({ cache: 'no-store', credentials: 'omit' }, options);
    return root.fetch(url, settings).then(function (response) {
      if (response.status === 204) {
        return null;
      }
      return response.text().then(function (text) {
        var body = null;
        try {
          body = JSON.parse(text);
        } catch (error) {
          body = null;
        }
        if (response.ok && body !== null && typeof body === 'object') {
          return body;
        }
        var code = body && body.error && typeof body.error.code === 'string' ? body.error.code : 'bad_response';
        var retry = parseInt(response.headers.get('Retry-After'), 10);
        throw apiError(code, response.status, retry > 0 ? retry : null);
      });
    }, function () {
      throw apiError('network', 0, null);
    });
  }

  /* ---- Clipboard --------------------------------------------------------- */

  function copyWithSelection(text) {
    var doc = root.document;
    var area = doc.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'sr-only';
    doc.body.appendChild(area);
    area.select();
    var ok = false;
    try {
      ok = doc.execCommand('copy');
    } catch (error) {
      ok = false;
    }
    doc.body.removeChild(area);
    return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
  }

  function copyText(text) {
    var clipboard = root.navigator && root.navigator.clipboard;
    // navigator.clipboard exists only in secure contexts; plain-http servers get the fallback.
    if (clipboard && typeof clipboard.writeText === 'function') {
      return clipboard.writeText(text).catch(function () { return copyWithSelection(text); });
    }
    return copyWithSelection(text);
  }

  /* ---- Links to sibling pages -------------------------------------------- */

  var FOLDER_LINK = /^(\.{1,2}\/(?:[\w-]+\/)*)(#.*)?$/;

  function pageHref(dir) {
    if (!root.location || root.location.protocol !== 'file:') {
      return dir;
    }
    return dir.replace(FOLDER_LINK, function (match, folder, fragment) {
      return folder + 'index.html' + (fragment || '');
    });
  }

  if (root.document && root.location && root.location.protocol === 'file:') {
    Array.prototype.forEach.call(root.document.querySelectorAll('a[href]'), function (link) {
      link.setAttribute('href', pageHref(link.getAttribute('href')));
    });
  }

  var exported = {
    detectPlatform: detectPlatform,
    formatBytes: formatBytes,
    formatAgo: formatAgo,
    plural: plural,
    inviteKey: inviteKey,
    api: api,
    copyText: copyText,
    pageHref: pageHref
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = exported;
  } else {
    root.Strekoza = root.Strekoza || {};
    root.Strekoza.Site = exported;
  }
})(typeof self !== 'undefined' ? self : globalThis);
