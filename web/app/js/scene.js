/*
 * Strekoza VPN - what happens around the power button: the light of the ring and the
 * grid (web/shared/neon.js), the flag behind the headline (banner.js), the drone
 * (web/shared/drone.js) and the parallax. The screen works without any of it. Plain
 * script, ES2017 max. Load before app.js.
 *
 * var scene = Strekoza.Scene.create({ backdrop, far, near, head, emblem, stage, dial, button, pad })
 *   backdrop, far, near   full-screen layers: under the page, under it but above the
 *                         backdrop, above the page; the drone flies through the last two
 *   stage, dial, button, pad   the box the scene has, the round dial in it, its button
 *                         and the landing pad
 * scene.show(key)         a status of the State, or 'setup' | 'permission'
 * scene.layout()          places moved: resize, another font, another text
 * scene.scroll()          the page scrolled: light and drone go with it
 * scene.press()           the button was pressed
 * scene.ping()            one ping was measured
 * scene.key(share)        0..1, how far a connection has come: that part of the ring of
 *                         digits has settled
 * scene.flow(down, up)    bytes per second right now
 *
 * Without WebGL, or while it is lost, body has the class "no-neon": app.css then draws
 * the ring and the halo. Without WebGL from the start Strekoza.Backdrop draws the grid.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;

  // Fractions of the dial's diameter, the same as in app.css
  var RING = 0.302;
  var DRONE = 0.31;
  var ORBIT = 0.475;
  // The part of the flag's picture that is not empty: height, width, middle from above
  var SIGN = { height: 0.8, width: 1, middle: 0.485 };

  var MOODS = {
    setup: 'calm', permission: 'calm', connecting: 'active', connected: 'calm',
    disconnecting: 'standby', error: 'alert', disconnected: 'standby'
  };

  function create(nodes) {
    var neon = Strekoza.Neon.create(nodes.backdrop, {
      mood: 'standby',
      cipher: true,
      onLight: function (on) {
        doc.body.classList.toggle('no-neon', !on);
        if (banner) {
          banner.spare(!on);
        }
      }
    });
    var backdrop = neon ? null : Strekoza.Backdrop.create(nodes.backdrop);
    doc.body.classList.toggle('no-neon', !neon);
    // Before the drone: it flies in front of the cloth
    var banner = Strekoza.Banner ? Strekoza.Banner.create(nodes.far) : null;
    var drone = Strekoza.Drone.create(nodes.near, {
      size: 96,
      behind: nodes.far,
      at: { x: -120, y: global.innerHeight * 0.6 }
    });
    var shown = null;
    var trickTimer = 0;
    var trickCount = 0;
    var queued = false;
    var flown = null;        // the geometry the present flight was planned with

    // The flag hangs from the upper edge of the screen down to the button and dissolves
    // there; its picture takes the place that the page keeps free above the headline.
    // On a wide screen it dissolves towards the button on the right as well.
    function cloth() {
      var head = nodes.head.getBoundingClientRect();
      var free = nodes.emblem.getBoundingClientRect();
      var wide = head.right < global.innerWidth * 0.75;
      var size = Math.min(free.height / SIGN.height, free.width / SIGN.width);
      return {
        width: Math.round(wide ? Math.min(global.innerWidth, head.right + 260) : global.innerWidth),
        height: Math.max(1, Math.round(head.bottom + (wide ? 150 : 74))),
        fade: wide ? 220 : 104,
        side: wide ? 420 : 0,
        x: free.left + free.width / 2,
        y: free.top + free.height / 2 + (0.5 - SIGN.middle) * size,
        size: head.bottom > 0 && free.height > 24 ? size : 0
      };
    }

    function geometry() {
      var stage = nodes.stage.getBoundingClientRect();
      if (shown === 'setup' || shown === 'permission') {
        var middle = { x: stage.left + stage.width / 2, y: stage.top + stage.height * 0.46 };
        return { size: Math.max(150, Math.min(420, stage.height * 1.5, stage.width * 0.86)), centre: middle, hero: middle, ring: 0 };
      }
      // The dial sits in the middle of the stage; its own rectangle would include the shake
      var box = { width: nodes.dial.offsetWidth };
      var centre = { x: stage.left + stage.width / 2, y: stage.top + stage.height / 2 };
      var pad = nodes.pad;
      var size = box.width * DRONE;
      return {
        size: size,
        centre: centre,
        ring: box.width * RING,
        // The near point of the orbit is where the craft is largest
        orbit: Math.min(box.width * ORBIT, Math.min(centre.x, global.innerWidth - centre.x) - size * 0.42),
        bay: {
          x: Math.min(centre.x + box.width * 0.36, global.innerWidth - size * 0.62),
          y: centre.y - box.width * 0.4
        },
        pad: { x: centre.x - box.width / 2 + pad.offsetLeft + pad.offsetWidth / 2, y: centre.y - box.width / 2 + pad.offsetTop + pad.offsetHeight - size * 0.14 }
      };
    }

    function light(name) {
      if (neon) {
        neon.setMood(name);
      } else {
        backdrop.setMood(name);
      }
      if (banner) {
        banner.setMood(name);
      }
    }

    function burst(first, second) {
      if (neon) {
        neon.wave(first, 1);
        if (banner) {
          banner.gust(1);
        }
        global.setTimeout(function () { neon.wave(second, 0.75); }, 150);
      }
    }

    /* ---- Connected: hold a place, now and then show off ------------------------ */

    function hold(g) {
      global.clearTimeout(trickTimer);
      drone.set({ lights: 'blink', trail: 0, cone: 0.95, brightness: 1, wobble: 0 });
      drone.hover(g.bay, { radius: g.size * 0.08 });
      nextTrick();
    }

    function nextTrick() {
      if (!Strekoza.Motion.reduced) {
        trickTimer = global.setTimeout(trick, 5200 + Math.random() * 3600);
      }
    }

    // A roll at the bay; the lamps write two circles into the air
    function whirl(g) {
      drone.set({ lights: 'steady', trail: 1, cone: 0, brightness: 1, wobble: 0 });
      drone.hover(g.bay, { radius: g.size * 0.08 });
      drone.roll();
      trickTimer = global.setTimeout(function () { hold(geometry()); }, 850);
    }

    function trick() {
      if (shown !== 'connected') {
        return;
      }
      var g = geometry();
      if (!g.size) {
        nextTrick();
        return;
      }
      trickCount += 1;
      if (trickCount % 3 === 0) {
        whirl(g);
        return;
      }
      drone.set({ lights: 'steady', trail: 0.9, cone: 0 });
      drone.ring(g.centre, { radius: g.orbit, squash: 0.5, tilt: trickCount % 2 ? -0.32 : 0.36, period: 2.3, laps: 1.95 }).then(function (done) {
        if (done && shown === 'connected') {
          hold(geometry());
        }
      });
    }

    /* ---- One scene per status --------------------------------------------------- */

    function play(key, before, g) {
      flown = g;
      global.clearTimeout(trickTimer);
      switch (key) {
        case 'setup':
        case 'permission':
          drone.set({ lights: key === 'permission' ? 'alternate' : 'blink', trail: 0, cone: 0.8, brightness: 1, wobble: 0 });
          drone.hover(g.hero, { radius: g.size * 0.035 });
          break;
        case 'connecting':
          if (before) {
            burst(1, 0);
          }
          drone.set({ lights: 'alternate', trail: 1, cone: 0, brightness: 1, wobble: 0 });
          drone.ring(g.centre, { radius: g.orbit, squash: 0.52, tilt: -0.3, turn: 0.75, period: 1.45 });
          break;
        case 'connected':
          if (before === 'connecting') {
            if (neon) {
              neon.flash();
            }
            burst(0, 1);
            if (!Strekoza.Motion.reduced) {
              whirl(g);
              break;
            }
          }
          hold(g);
          break;
        case 'disconnecting':
          burst(1, 0);
          drone.set({ lights: 'blink', trail: 0.5, cone: 0, brightness: 1, wobble: 0 });
          drone.park(g.pad);
          break;
        case 'error':
          if (before && neon) {
            neon.glitch();
            neon.wave(1, 1);
          }
          drone.set({ lights: 'alarm', trail: 0, cone: 0, brightness: 1, wobble: before ? 1 : undefined });
          drone.park(g.pad).then(function (landed) {
            if (landed && shown === 'error') {
              drone.set({ wobble: 0 });
            }
          });
          break;
        default:
          drone.set({ lights: 'standby', trail: 0, cone: 0, brightness: 0.75, wobble: 0 });
          drone.park(g.pad);
      }
    }

    function place(g) {
      if (!g.size) {
        lastPlace = '';          // hidden: layout() starts the scene again when it is back
        return;
      }
      drone.setSize(g.size);
      if (neon) {
        neon.setRing(g.centre.x, g.centre.y, g.ring);
      } else {
        backdrop.setFocus(g.centre.x, g.centre.y);
      }
      if (banner) {
        banner.place(cloth());
      }
    }

    function show(key) {
      if (key === shown) {
        return;
      }
      var before = shown;
      shown = key;
      var g = geometry();
      place(g);
      light(MOODS[key] || 'standby');
      if (!before) {
        var goal = g.hero || (key === 'connected' ? g.bay : key === 'connecting' ? g.centre : g.pad);
        // From the side that has no text
        drone.jumpTo({ x: g.centre.x > global.innerWidth * 0.55 ? global.innerWidth + g.size : -g.size, y: goal.y - 40 });
      }
      play(key, before, g);
    }

    var lastPlace = '';

    function spotOf(g) {
      return [g.size, g.centre.x, g.centre.y, g.pad ? g.pad.y : 0].map(Math.round).join(' ');
    }

    function layout() {
      if (queued || !shown) {
        return;
      }
      queued = true;
      global.requestAnimationFrame(function () {
        queued = false;
        var g = geometry();
        place(g);
        if (!g.size) {
          return;
        }
        // The same scene again only where its points really moved
        var spot = spotOf(g);
        if (spot !== lastPlace) {
          lastPlace = spot;
          play(shown, null, g);
        }
      });
    }

    /* ---- Parallax: the grid and the button shift against each other -------------- */

    var tilt = { x: 0, y: 0, restX: null, restY: null };

    function lean(x, y) {
      tilt.x += (Math.max(-1, Math.min(1, x)) - tilt.x) * 0.12;
      tilt.y += (Math.max(-1, Math.min(1, y)) - tilt.y) * 0.12;
      if (neon) {
        neon.setTilt(-tilt.x, -tilt.y);
      }
      nodes.button.style.transform = 'translate3d(' + (tilt.x * 5).toFixed(1) + 'px,' + (tilt.y * 5).toFixed(1) + 'px,0)';
    }

    if (global.matchMedia && global.matchMedia('(pointer: coarse)').matches) {
      global.addEventListener('deviceorientation', function (event) {
        if (event.beta === null || event.gamma === null || Strekoza.Motion.reduced) {
          return;
        }
        // Gravity along the sides of the screen: no jump when the phone passes upright
        var beta = event.beta * Math.PI / 180;
        var gx = Math.cos(beta) * Math.sin(event.gamma * Math.PI / 180);
        var gy = Math.sin(beta);
        var angle = (global.screen.orientation ? global.screen.orientation.angle : global.orientation) || 0;
        var cos = Math.cos(angle * Math.PI / 180);
        var sin = Math.sin(angle * Math.PI / 180);
        var x = gx * cos + gy * sin;
        var y = gy * cos - gx * sin;
        if (tilt.angle !== angle) {
          tilt.angle = angle;
          tilt.restX = x;
          tilt.restY = y;
        }
        // However the phone is held becomes the level after a few seconds
        tilt.restX += (x - tilt.restX) * 0.01;
        tilt.restY += (y - tilt.restY) * 0.01;
        lean((x - tilt.restX) / 0.375, (y - tilt.restY) / 0.375);
      });
    } else {
      global.addEventListener('pointermove', function (event) {
        if (!Strekoza.Motion.reduced) {
          lean(event.clientX / global.innerWidth * 2 - 1, event.clientY / global.innerHeight * 2 - 1);
        }
      });
    }

    return {
      show: show,
      layout: layout,
      // The page scrolled: light and craft go with it, the flight goes on. Measured, for
      // the browser also scrolls by itself when the page changes its height.
      scroll: function () {
        if (!flown) {
          return;
        }
        var g = geometry();
        if (!g.size || Math.abs(g.size - flown.size) > 0.5 || Math.abs(g.centre.x - flown.centre.x) > 0.5) {
          layout();
          return;
        }
        place(g);
        lastPlace = spotOf(g);
        drone.shift(0, g.centre.y - flown.centre.y);
        flown = g;
      },
      press: function () {
        if (neon) {
          neon.wave(shown === 'connected' || shown === 'connecting' ? 1 : 0, 0.6);
        }
        if (banner) {
          banner.gust(0.7);
        }
      },
      ping: function () {
        if (neon && shown === 'connected') {
          neon.ping();
        }
      },
      key: function (share) {
        if (neon) {
          neon.setKey(share);
        }
      },
      flow: function (down, up) {
        if (neon) {
          neon.setFlow(down, up);
        }
      }
    };
  }

  Strekoza.Scene = { create: create };
})(window);
