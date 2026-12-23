/*
 * Strekoza VPN - the night behind the screen: a dark aerial photo and, while the
 * tunnel is up, a slow video loop of the same flight. Plain script (no modules),
 * ES2017 max. Load after core.js.
 *
 * var night = Strekoza.Flight.create(node)
 *   node    element the backdrop fills (usually position: fixed over the whole
 *           page, pointer-events: none, below the content)
 * night.setActive(boolean)   true: fade the video in and play it; false: fade it
 *                            out, then pause
 * night.destroy()
 *
 * The video is a bonus: a missing file, an unknown codec or a refused play() leave
 * the photo in place without a word. It is requested only when it is first needed,
 * stands still on a hidden page and is never used under prefers-reduced-motion.
 * A black scrim keeps text readable (AA for --c-muted) over any frame.
 */
(function (global) {
  'use strict';

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;
  // H.264 first: every phone decodes it in hardware
  var SOURCES = [['art/flight.mp4', 'video/mp4'], ['art/flight.webm', 'video/webm']];
  var FADE = 1400;   // ms

  // The top shows the horizon; from a third down, where the figures are, it darkens
  var SCRIM = 'linear-gradient(to bottom, rgba(0,0,0,.3) 0%, rgba(0,0,0,.34) 30%, rgba(0,0,0,.5) 50%, rgba(0,0,0,.6) 100%)';

  function fill(element) {
    element.style.position = 'absolute';
    element.style.left = '0';
    element.style.top = '0';
    element.style.width = '100%';
    element.style.height = '100%';
    element.style.pointerEvents = 'none';
    return element;
  }

  function create(node) {
    var root = fill(doc.createElement('div'));
    root.className = 'sz-flight';
    root.setAttribute('aria-hidden', 'true');
    root.style.overflow = 'hidden';

    var photo = fill(doc.createElement('img'));
    photo.alt = '';
    photo.decoding = 'async';
    photo.src = Strekoza.asset('art/night.webp');
    photo.style.objectFit = 'cover';
    root.appendChild(photo);

    var scrim = fill(doc.createElement('div'));
    scrim.style.background = SCRIM;
    root.appendChild(scrim);
    node.appendChild(root);

    var video = null;
    var broken = false;      // no source works: do not ask again
    var active = false;
    var pauseTimer = 0;

    function drop() {
      if (video && video.parentNode) {
        video.parentNode.removeChild(video);
      }
      video = null;
    }

    function load() {
      video = fill(doc.createElement('video'));
      video.muted = true;
      video.defaultMuted = true;
      video.loop = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('tabindex', '-1');
      video.disablePictureInPicture = true;
      video.preload = 'auto';
      video.style.objectFit = 'cover';
      video.style.opacity = '0';
      video.style.transition = 'opacity ' + FADE + 'ms ease-in-out';
      video.addEventListener('playing', function () {
        if (active && video) {
          video.style.opacity = '1';
        }
      });
      // A server without byte ranges cannot rewind, so "loop" ends there: start over
      video.addEventListener('ended', function () {
        if (active && video) {
          video.load();
          play();
        }
      });
      SOURCES.forEach(function (item, index) {
        var source = doc.createElement('source');
        source.src = Strekoza.asset(item[0]);
        source.type = item[1];
        if (index === SOURCES.length - 1) {
          source.addEventListener('error', function () {
            broken = true;
            drop();
          });
        }
        video.appendChild(source);
      });
      root.insertBefore(video, scrim);
    }

    function play() {
      var promise = video.play();
      if (promise && promise.catch) {
        promise.catch(function () { /* refused or replaced by pause(): the photo stays */ });
      }
    }

    function apply() {
      var wanted = active && !broken && !doc.hidden && !Strekoza.Motion.reduced;
      global.clearTimeout(pauseTimer);
      if (wanted) {
        if (!video) {
          load();
        } else if (!video.paused) {
          video.style.opacity = '1';
        }
        play();
      } else if (video) {
        if (Strekoza.Motion.reduced) {
          drop();
        } else if (doc.hidden) {
          video.pause();
        } else {
          video.style.opacity = '0';
          pauseTimer = global.setTimeout(function () {
            if (video && !active) {
              video.pause();
            }
          }, FADE + 100);
        }
      }
    }

    doc.addEventListener('visibilitychange', apply);
    var offMotion = Strekoza.Motion.onChange(apply);

    return {
      element: root,
      setActive: function (value) {
        if (!!value !== active) {
          active = !!value;
          apply();
        }
      },
      destroy: function () {
        active = false;
        global.clearTimeout(pauseTimer);
        doc.removeEventListener('visibilitychange', apply);
        offMotion();
        if (video) {
          video.pause();
        }
        drop();
        if (root.parentNode) {
          root.parentNode.removeChild(root);
        }
      }
    };
  }

  Strekoza.Flight = { create: create };
})(window);
