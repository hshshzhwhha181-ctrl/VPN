/*
 * Strekoza VPN - ambient background canvas: drifting grid, radar rings with a
 * blue sweep and a counter-rotating red sweep, sparse rising particles.
 * Plain script (no modules), ES2017 max. Load after core.js.
 *
 * var backdrop = Strekoza.Backdrop.create(container, options)
 *   container       positioned element the canvas fills (give it a size and,
 *                   usually, position: fixed + pointer-events: none)
 *   options.mood    initial mood, see setMood (default 'standby')
 *   options.focus   {x, y} radar centre as fractions of the container, 0..1
 *                   (default {x: .5, y: .42})
 *   options.fps     frame cap; default 30 on phones / coarse pointers, else 60
 *   options.density canvas pixels per CSS pixel; default 1 on phones / coarse
 *                   pointers (the layer is soft by design and pixel count is
 *                   what costs), else devicePixelRatio capped at 2
 *   options.cell    grid cell in px (default 44)
 *
 * backdrop.setMood('standby' | 'active' | 'calm' | 'alert')
 *     standby  dim, red-leaning, slow          (disconnected)
 *     active   bright blue + red, fast sweeps  (connecting)
 *     calm     blue-dominant, slow             (connected)
 *     alert    red-dominant                    (error)
 * backdrop.setFocus(xPx, yPx)   move the radar centre (container px)
 * backdrop.resize()             re-measure (also runs on window resize)
 * backdrop.destroy()
 *
 * Cost control: pixel density and frame cap as above, the shared
 * ticker pauses when the page is hidden, and under prefers-reduced-motion a
 * single static frame is drawn (redrawn only on resize / mood change). Per
 * frame the canvas only gets flat fills and hairlines; the edge darkening is
 * a separate static CSS gradient layer, so it costs nothing per frame.
 */
(function (global) {
  'use strict';

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;
  var MAX_DPR = 2;
  var TAU = Math.PI * 2;

  // Per-mood targets; live values ease towards them.
  var MOODS = {
    standby: { blue: 0.3, red: 0.6, sweep: 0.22, grid: 0.075, drift: 0.35 },
    active: { blue: 1, red: 1, sweep: 1.7, grid: 0.13, drift: 1.8 },
    calm: { blue: 1, red: 0.3, sweep: 0.4, grid: 0.1, drift: 0.7 },
    alert: { blue: 0.12, red: 1, sweep: 0.8, grid: 0.085, drift: 0.5 }
  };
  var LEVEL_KEYS = ['blue', 'red', 'sweep', 'grid', 'drift'];

  function isHandheld() {
    var coarse = global.matchMedia && global.matchMedia('(pointer: coarse)').matches;
    return coarse || Math.min(global.screen.width, global.screen.height) < 600;
  }

  function create(container, options) {
    options = options || {};
    var cell = options.cell || 44;
    var handheld = isHandheld();
    var frameInterval = 1 / (options.fps || (handheld ? 30 : 60));
    var focusFraction = options.focus || { x: 0.5, y: 0.42 };

    var canvas = doc.createElement('canvas');
    canvas.className = 'sz-backdrop';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'absolute';
    canvas.style.left = '0';
    canvas.style.top = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    container.appendChild(canvas);

    // Static vignette above the canvas: fades the drawing into the black page
    var shade = doc.createElement('div');
    shade.className = 'sz-backdrop-shade';
    shade.style.position = 'absolute';
    shade.style.left = '0';
    shade.style.top = '0';
    shade.style.width = '100%';
    shade.style.height = '100%';
    shade.style.pointerEvents = 'none';
    container.appendChild(shade);

    var ctx = canvas.getContext('2d');
    var width = 0;
    var height = 0;
    var focus = { x: 0, y: 0 };
    var focusPinned = false;
    var reach = 0;       // distance from focus to the farthest corner
    var ringGap = 0;
    var particles = [];
    var moodName = MOODS[options.mood] ? options.mood : 'standby';
    var level = {};
    var clock = 0;
    var sweepAngle = 0.9;
    var gridOffset = 0;
    var pending = 0;
    var stopTicker = null;

    LEVEL_KEYS.forEach(function (key) {
      level[key] = MOODS[moodName][key];
    });

    function seedParticles() {
      var count = Math.max(12, Math.min(36, Math.round(width * height / 26000)));
      particles = [];
      for (var i = 0; i < count; i++) {
        particles.push({
          x: Math.random() * width,
          y: Math.random() * height,
          speed: 6 + Math.random() * 14,
          sway: Math.random() * TAU,
          size: Math.random() < 0.25 ? 2 : 1.25,
          red: i % 3 === 0
        });
      }
    }

    function measure() {
      var dpr = Math.min(options.density || (handheld ? 1 : global.devicePixelRatio || 1), MAX_DPR);
      width = container.clientWidth;
      height = container.clientHeight;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!focusPinned) {
        focus.x = width * focusFraction.x;
        focus.y = height * focusFraction.y;
      }
      updateFocus();
      seedParticles();
    }

    function updateFocus() {
      var dx = Math.max(focus.x, width - focus.x);
      var dy = Math.max(focus.y, height - focus.y);
      reach = Math.sqrt(dx * dx + dy * dy);
      ringGap = Math.max(72, Math.min(width, height) * 0.2);
      var r = Math.round(reach);
      shade.style.background = 'radial-gradient(circle ' + r + 'px at ' + Math.round(focus.x) + 'px ' + Math.round(focus.y) +
        'px, rgba(0,0,0,0) 20%, rgba(0,0,0,.42) 62%, rgba(0,0,0,.94) 100%)';
    }

    function drawGrid() {
      ctx.beginPath();
      var startX = (focus.x % cell) - cell + gridOffset;
      var startY = (focus.y % cell) - cell + gridOffset * 0.5;
      for (var gx = startX; gx < width + cell; gx += cell) {
        var px = Math.round(gx) + 0.5;
        ctx.moveTo(px, 0);
        ctx.lineTo(px, height);
      }
      for (var gy = startY; gy < height + cell; gy += cell) {
        var py = Math.round(gy) + 0.5;
        ctx.moveTo(0, py);
        ctx.lineTo(width, py);
      }
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(150,185,255,' + level.grid.toFixed(3) + ')';
      ctx.stroke();
    }

    function drawRings() {
      var gap = ringGap;
      ctx.lineWidth = 1;
      for (var i = 1; gap * i < reach; i++) {
        var red = i % 2 === 0;
        var alpha = (red ? level.red : level.blue) * 0.2 / (1 + i * 0.35);
        ctx.strokeStyle = red ? 'rgba(255,59,78,' + alpha.toFixed(3) + ')' : 'rgba(41,182,246,' + alpha.toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(focus.x, focus.y, gap * i, 0, TAU);
        ctx.stroke();
      }
    }

    // A sweep is a fan of thin flat-coloured sectors fading behind the leading
    // edge. It starts at the first radar ring, so nothing converges on the focus.
    function drawSweep(angle, direction, rgb, strength) {
      if (strength < 0.02) {
        return;
      }
      var slices = 6;
      var sliceWidth = 0.11;
      ctx.fillStyle = 'rgb(' + rgb + ')';
      for (var i = 0; i < slices; i++) {
        var from = angle - direction * i * sliceWidth;
        var to = from - direction * sliceWidth;
        ctx.globalAlpha = strength * 0.075 * (1 - i / slices);
        ctx.beginPath();
        ctx.arc(focus.x, focus.y, ringGap, from, to, direction > 0);
        ctx.arc(focus.x, focus.y, reach, to, from, direction < 0);
        ctx.closePath();
        ctx.fill();
      }
      ctx.globalAlpha = strength * 0.4;
      ctx.strokeStyle = 'rgb(' + rgb + ')';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(focus.x + Math.cos(angle) * ringGap, focus.y + Math.sin(angle) * ringGap);
      ctx.lineTo(focus.x + Math.cos(angle) * reach, focus.y + Math.sin(angle) * reach);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    function drawParticles() {
      for (var i = 0; i < particles.length; i++) {
        var p = particles[i];
        var twinkle = 0.35 + 0.65 * Math.abs(Math.sin(clock * 0.9 + p.sway));
        var strength = (p.red ? level.red : level.blue) * twinkle;
        ctx.fillStyle = p.red ? 'rgba(255,90,105,' + (strength * 0.8).toFixed(3) + ')' : 'rgba(120,205,255,' + (strength * 0.8).toFixed(3) + ')';
        ctx.fillRect(p.x, p.y, p.size, p.size);
      }
    }

    function draw() {
      ctx.clearRect(0, 0, width, height);
      drawGrid();
      drawRings();
      drawSweep(sweepAngle, 1, '41,182,246', level.blue);
      drawSweep(-sweepAngle * 0.72 + 2.4, -1, '255,59,78', level.red);
      drawParticles();
    }

    function advance(dt) {
      var mood = MOODS[moodName];
      LEVEL_KEYS.forEach(function (key) {
        level[key] += (mood[key] - level[key]) * Math.min(1, dt * 2.2);
      });
      clock += dt;
      sweepAngle = (sweepAngle + level.sweep * dt) % (TAU * 25);
      gridOffset = (gridOffset + level.drift * 5 * dt) % cell;
      for (var i = 0; i < particles.length; i++) {
        var p = particles[i];
        p.y -= p.speed * level.drift * dt;
        p.x += Math.sin(clock * 0.6 + p.sway) * 4 * dt;
        if (p.y < -4) {
          p.y = height + 4;
          p.x = Math.random() * width;
        }
      }
    }

    function tick(dt) {
      pending += dt;
      if (pending < frameInterval) {
        return;
      }
      advance(pending);
      pending = 0;
      draw();
    }

    function drawStatic() {
      var mood = MOODS[moodName];
      LEVEL_KEYS.forEach(function (key) {
        level[key] = mood[key];
      });
      draw();
    }

    function sync() {
      if (Strekoza.Motion.reduced) {
        if (stopTicker) {
          stopTicker();
          stopTicker = null;
        }
        drawStatic();
      } else if (!stopTicker) {
        stopTicker = Strekoza.Ticker.add(tick);
      }
    }

    function resize() {
      measure();
      if (Strekoza.Motion.reduced) {
        drawStatic();
      } else {
        draw();
      }
    }

    var stopMotionWatch = Strekoza.Motion.onChange(sync);
    global.addEventListener('resize', resize);
    measure();
    draw();
    sync();

    return {
      element: canvas,
      setMood: function (name) {
        if (!MOODS[name] || name === moodName) {
          return;
        }
        moodName = name;
        if (Strekoza.Motion.reduced) {
          drawStatic();
        }
      },
      setFocus: function (xPx, yPx) {
        if (focusPinned && Math.abs(xPx - focus.x) < 0.5 && Math.abs(yPx - focus.y) < 0.5) {
          return;
        }
        focusPinned = true;
        focus.x = xPx;
        focus.y = yPx;
        updateFocus();
        if (Strekoza.Motion.reduced) {
          drawStatic();
        }
      },
      resize: resize,
      destroy: function () {
        if (stopTicker) {
          stopTicker();
          stopTicker = null;
        }
        stopMotionWatch();
        global.removeEventListener('resize', resize);
        if (canvas.parentNode) {
          canvas.parentNode.removeChild(canvas);
          container.removeChild(shade);
        }
      }
    };
  }

  Strekoza.Backdrop = { create: create };
})(window);
