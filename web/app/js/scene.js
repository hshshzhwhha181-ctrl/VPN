/*
 * Strekoza VPN - what happens around the power button: the light of the ring and the
 * grid (web/shared/neon.js), the drone (web/shared/drone.js) and the parallax. The
 * screen works without any of it. Plain script, ES2017 max. Load before app.js.
 *
 * var scene = Strekoza.Scene.create({ backdrop, far, near, stage, dial, button, pad })
 *   backdrop, far, near   full-screen layers: under the page, under it but above the
 *                         backdrop, above the page; the drone flies through the last two
 *   stage, dial, button, pad   the box the scene has, the round dial in it, its button
 *                         and the landing pad
 * scene.show(key)         a status of the State, or 'setup' | 'permission'
 * scene.layout()          places moved: resize, another font, another text
 * scene.press()           the button was pressed
 * scene.ping()            one ping was measured
 * scene.flow(down, up)    bytes per second right now
 *
 * Without WebGL body gets the class "no-neon": app.css then draws the ring and the
 * halo, Strekoza.Backdrop the grid.
 */
(function (global) {
  'use strict';

  var doc = global.document;
  var Strekoza = global.Strekoza;

  // Fractions of the dial's diameter, the same as in app.css
  var RING = 0.302;
  var DRONE = 0.31;
  var ORBIT = 0.475;

  var MOODS = {
    setup: 'calm', permission: 'calm', connecting: 'active', connected: 'calm',
    disconnecting: 'standby', error: 'alert', disconnected: 'standby'
  };

  function create(nodes) {
    var neon = Strekoza.Neon.create(nodes.backdrop, { mood: 'standby' });
    var backdrop = neon ? null : Strekoza.Backdrop.create(nodes.backdrop);
    doc.body.classList.toggle('no-neon', !neon);
    var drone = Strekoza.Drone.create(nodes.near, {
      size: 96,
      behind: nodes.far,
      at: { x: -120, y: global.innerHeight * 0.6 }
    });
    var shown = null;
    var trickTimer = 0;
    var trickCount = 0;
    var queued = false;

    function geometry() {
      if (shown === 'setup' || shown === 'permission') {
        var stage = nodes.stage.getBoundingClientRect();
        var middle = { x: stage.left + stage.width / 2, y: stage.top + stage.height * 0.46 };
        return { size: Math.max(150, Math.min(420, stage.height * 1.5, stage.width * 0.86)), centre: middle, hero: middle, ring: 0 };
      }
      var box = nodes.dial.getBoundingClientRect();
      var pad = nodes.pad.getBoundingClientRect();
      var centre = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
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
        pad: { x: pad.left + pad.width / 2, y: pad.bottom - size * 0.14 }
      };
    }

    function light(name) {
      if (neon) {
        neon.setMood(name);
      } else {
        backdrop.setMood(name);
      }
    }

    function burst(first, second) {
      if (neon) {
        neon.wave(first, 1);
        global.setTimeout(function () { neon.wave(second, 0.75); }, 150);
      }
    }

    /* ---- Connected: hold a place, now and then show off ------------------------ */

    function hold(g) {
      global.clearTimeout(trickTimer);
      drone.set({ lights: 'blink', trail: 0, cone: 0.95, brightness: 1, wobble: 0 });
      drone.hover(g.bay, { radius: g.size * 0.08 });
      if (!Strekoza.Motion.reduced) {
        trickTimer = global.setTimeout(trick, 5200 + Math.random() * 3600);
      }
    }

    function trick() {
      if (shown !== 'connected') {
        return;
      }
      var g = geometry();
      trickCount += 1;
      if (trickCount % 3 === 0) {
        drone.roll();
        trickTimer = global.setTimeout(trick, 4200);
        return;
      }
      drone.set({ lights: 'steady', trail: 0.9, cone: 0 });
      drone.ring(g.centre, { radius: g.orbit, squash: 0.5, tilt: trickCount % 2 ? -0.32 : 0.36, period: 2.3, laps: 2.2 }).then(function (done) {
        if (done && shown === 'connected') {
          hold(geometry());
        }
      });
    }

    /* ---- One scene per status --------------------------------------------------- */

    function play(key, before, g) {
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
            drone.roll();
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
          drone.set({ lights: 'alarm', trail: 0, cone: 0, brightness: 1, wobble: before ? 1 : 0 });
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
      drone.setSize(g.size);
      if (neon) {
        neon.setRing(g.centre.x, g.centre.y, g.ring);
      } else {
        backdrop.setFocus(g.centre.x, g.centre.y);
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
        drone.jumpTo({ x: -g.size, y: goal.y - 40 });
      }
      play(key, before, g);
    }

    var lastPlace = '';

    function layout() {
      if (queued || !shown) {
        return;
      }
      queued = true;
      global.requestAnimationFrame(function () {
        queued = false;
        var g = geometry();
        place(g);
        // The same scene again only where its points really moved
        var spot = [g.size, g.centre.x, g.centre.y, g.pad ? g.pad.y : 0].map(Math.round).join(' ');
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
        // However the phone is held becomes the level after a few seconds
        tilt.restX = tilt.restX === null ? event.gamma : tilt.restX + (event.gamma - tilt.restX) * 0.01;
        tilt.restY = tilt.restY === null ? event.beta : tilt.restY + (event.beta - tilt.restY) * 0.01;
        lean((event.gamma - tilt.restX) / 22, (event.beta - tilt.restY) / 22);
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
      press: function () {
        if (neon) {
          neon.wave(shown === 'connected' || shown === 'connecting' ? 1 : 0, 0.6);
        }
      },
      ping: function () {
        if (neon && shown === 'connected') {
          neon.ping();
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
