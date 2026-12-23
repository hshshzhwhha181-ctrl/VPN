/*
 * Strekoza VPN - shared runtime core. Plain script (no modules), ES2017 max.
 * Load before icons.js, drone.js and backdrop.js.
 *
 * window.Strekoza.Ticker    one shared requestAnimationFrame loop.
 *     var stop = Strekoza.Ticker.add(function (dt, now) { ... });  // dt in seconds
 *     stop();                         // unsubscribe
 *   The loop runs only while there are subscribers and the page is visible.
 *
 * window.Strekoza.Motion    prefers-reduced-motion state.
 *     Strekoza.Motion.reduced                    // boolean, live
 *     var off = Strekoza.Motion.onChange(function (reduced) { ... });
 *
 * window.Strekoza.toast(message, { tone: 'info' | 'error', duration: ms })
 *   Shows a transient message (needs components.css).
 *
 * window.Strekoza.asset(path)   URL of a file in web/shared, relative to the page
 *   ('art/drone-neon.webp' -> '../shared/art/drone-neon.webp'), wherever the page lives.
 */
(function (global) {
  'use strict';

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;

  /* ---- Files of this directory ------------------------------------------- */

  // Taken from the src this script was linked with, so it stays relative
  var script = doc.currentScript;
  var base = script ? (script.getAttribute('src') || '').replace(/[^/]*$/, '') : '';

  Strekoza.asset = function (path) {
    return base + path;
  };

  /* ---- Shared frame loop ------------------------------------------------ */

  var subscribers = [];
  var frameId = 0;
  var lastTime = 0;
  var resting = false;
  var MAX_DT = 0.05; // clamp long frames so physics never jumps after a stall

  function frame(now) {
    frameId = 0;
    var dt = lastTime ? Math.min((now - lastTime) / 1000, MAX_DT) : 1 / 60;
    lastTime = now;
    // Iterate over a copy: subscribers may unsubscribe themselves mid-frame.
    var list = subscribers.slice();
    for (var i = 0; i < list.length; i++) {
      list[i](dt, now);
    }
    schedule();
  }

  function schedule() {
    if (!frameId && subscribers.length && !doc.hidden && !resting) {
      frameId = global.requestAnimationFrame(frame);
    }
  }

  function halt() {
    if (frameId) {
      global.cancelAnimationFrame(frameId);
      frameId = 0;
    }
    lastTime = 0;
  }

  doc.addEventListener('visibilitychange', function () {
    if (doc.hidden) {
      halt();
    } else {
      schedule();
    }
  });

  Strekoza.Ticker = {
    add: function (fn) {
      subscribers.push(fn);
      schedule();
      return function remove() {
        var index = subscribers.indexOf(fn);
        if (index !== -1) {
          subscribers.splice(index, 1);
        }
        if (!subscribers.length) {
          halt();
        }
      };
    },
    /** true: no frames at all until rest(false), for a page in a frame nobody sees. */
    rest: function (on) {
      resting = !!on;
      if (resting) {
        halt();
      } else {
        schedule();
      }
    },
    /** Number of active subscribers (useful in tests). */
    size: function () {
      return subscribers.length;
    }
  };

  /* ---- Reduced motion --------------------------------------------------- */

  var motionListeners = [];
  var motionQuery = global.matchMedia ? global.matchMedia('(prefers-reduced-motion: reduce)') : null;

  Strekoza.Motion = {
    reduced: !!(motionQuery && motionQuery.matches),
    onChange: function (fn) {
      motionListeners.push(fn);
      return function () {
        var index = motionListeners.indexOf(fn);
        if (index !== -1) {
          motionListeners.splice(index, 1);
        }
      };
    }
  };

  function onMotionChange(event) {
    Strekoza.Motion.reduced = !!event.matches;
    motionListeners.slice().forEach(function (fn) {
      fn(Strekoza.Motion.reduced);
    });
  }

  if (motionQuery) {
    if (motionQuery.addEventListener) {
      motionQuery.addEventListener('change', onMotionChange);
    } else if (motionQuery.addListener) {
      motionQuery.addListener(onMotionChange); // old WebView
    }
  }

  /* ---- Toast ------------------------------------------------------------ */

  var toastRegion = null;

  Strekoza.toast = function (message, options) {
    var tone = options && options.tone === 'error' ? 'error' : 'info';
    var duration = options && options.duration ? options.duration : 3600;
    if (!toastRegion) {
      toastRegion = doc.createElement('div');
      toastRegion.className = 'toast-region';
      toastRegion.setAttribute('role', 'status');
      toastRegion.setAttribute('aria-live', 'polite');
      doc.body.appendChild(toastRegion);
    }
    var toast = doc.createElement('div');
    toast.className = 'toast' + (tone === 'error' ? ' toast--error' : '');
    toast.textContent = String(message);
    toastRegion.appendChild(toast);
    global.setTimeout(function () {
      toast.classList.add('is-leaving');
      global.setTimeout(function () {
        if (toast.parentNode) {
          toast.parentNode.removeChild(toast);
        }
      }, 300);
    }, duration);
    return toast;
  };
})(window);
