/*
 * Strekoza VPN - the drone seen from the front, large: the picture of the setup
 * and permission views. A photo with code-drawn propellers and lights on one
 * canvas. Plain script (no modules), ES2017 max. Load after core.js.
 *
 * var hero = Strekoza.Hero.create(node)
 *   node    element with a size; the craft is fitted into it with its propellers
 *           (best about 2.6 : 1, at least 260 px wide) and hovers in its middle
 * hero.setStatus(status)   the State status of web/app: disconnected - propellers
 *                          idle, lights low; error - the same with only the red
 *                          light; every other state hovers
 * hero.resize()            re-measure (also runs by itself)
 * hero.destroy()
 *
 * It uses frames only while node has a size and the page is visible. Under
 * prefers-reduced-motion it is a still.
 */
(function (global) {
  'use strict';

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;
  var TAU = Math.PI * 2;
  var MAX_DPR = 3;

  // drone-front.webp: motor centres, propeller radii and lights as fractions of its
  // width (x, r) and height (y). The rear pair is further away and seen flatter.
  var CRAFT = {
    src: 'art/drone-front.webp',
    ratio: 322 / 900,
    rear: [
      { x: 0.2154, y: 0.112, r: 0.165, flat: 0.075, way: 1 },
      { x: 0.7878, y: 0.112, r: 0.165, flat: 0.075, way: -1 }
    ],
    front: [
      { x: 0.0918, y: 0.262, r: 0.2, flat: 0.1, way: -1 },
      { x: 0.9113, y: 0.262, r: 0.2, flat: 0.1, way: 1 }
    ],
    lamps: [
      { x: 0.0556, y: 0.497, rgb: '41,182,246', side: 'blue' },
      { x: 0.9467, y: 0.497, rgb: '255,59,78', side: 'red' }
    ]
  };
  var SPAN = 1.3;        // width with the propellers, in widths of the picture

  // Levels the picture eases to
  var HOVER = { rotor: 1, lift: 1, blue: 1, red: 1 };
  var MODES = {
    disconnected: { rotor: 0, lift: 0, blue: 0.25, red: 0.25 },
    error: { rotor: 0, lift: 0, blue: 0.1, red: 1 }
  };
  var KEYS = ['rotor', 'lift', 'blue', 'red'];

  function create(node) {
    var canvas = doc.createElement('canvas');
    canvas.className = 'sz-hero';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'absolute';
    canvas.style.left = '0';
    canvas.style.top = '0';
    canvas.style.pointerEvents = 'none';
    if (global.getComputedStyle(node).position === 'static') {
      node.style.position = 'relative';
    }
    node.appendChild(canvas);
    var ctx = canvas.getContext('2d');

    var size = null;       // { width, height, dpr } null while there is no room
    var craft = 0;         // width of the picture in px
    var sprite = null;     // the picture at its size on the screen
    var picture = new global.Image();
    var mode = HOVER;
    var level = { rotor: 1, lift: 1, blue: 1, red: 1 };
    var clock = 0;
    var angle = 0.6;
    var arrival = 0;       // 0..1, the craft fades in once
    var stopTicker = null;

    function measure() {
      var width = node.clientWidth;
      var height = node.clientHeight;
      if (!width || !height) {
        size = null;
        return;
      }
      size = { width: width, height: height, dpr: Math.min(global.devicePixelRatio || 1, MAX_DPR) };
      canvas.width = Math.round(width * size.dpr);
      canvas.height = Math.round(height * size.dpr);
      canvas.style.width = canvas.width / size.dpr + 'px';
      canvas.style.height = canvas.height / size.dpr + 'px';
      craft = Math.min(width / SPAN, height / (CRAFT.ratio + 0.12), 620);
      if (picture.naturalWidth) {
        sprite = doc.createElement('canvas');
        sprite.width = Math.round(craft * size.dpr);
        sprite.height = Math.round(craft * CRAFT.ratio * size.dpr);
        var c = sprite.getContext('2d');
        c.imageSmoothingQuality = 'high';
        c.drawImage(picture, 0, 0, sprite.width, sprite.height);
      }
    }

    // A flat disc with two blades smeared along it. The blade that points at the
    // viewer or away is short, sideways it is long: the smear is drawn as sectors
    // of a circle that is then pressed flat.
    function paintRotor(rotor, height) {
      var r = rotor.r * craft;
      var fast = level.rotor;
      ctx.save();
      ctx.translate((rotor.x - 0.5) * craft, (rotor.y - 0.5) * height);
      ctx.scale(1, rotor.flat);
      var disc = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
      disc.addColorStop(0, 'rgba(200,214,230,.02)');
      disc.addColorStop(0.75, 'rgba(200,214,230,' + 0.13 * fast + ')');
      disc.addColorStop(1, 'rgba(214,226,240,' + (0.03 + 0.2 * fast) + ')');
      ctx.fillStyle = disc;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, TAU);
      ctx.fill();

      var turn = rotor.way * angle + rotor.x * 5;
      if (fast > 0.02) {
        var ink = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
        ink.addColorStop(0, 'rgba(150,164,182,.9)');
        ink.addColorStop(0.5, 'rgba(176,190,208,.7)');
        ink.addColorStop(1, 'rgba(214,226,240,.35)');
        ctx.fillStyle = ink;
        // Wider and weaker layers over each other make the edges of the smear soft
        for (var i = 0; i < 10; i++) {
          var middle = turn + (i % 2) * Math.PI;
          var spread = 0.2 + 0.08 * i;
          ctx.globalAlpha = 0.23 * fast / (1 + i * 0.27);
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.arc(0, 0, r * 0.985, middle - spread, middle + spread);
          ctx.fill();
        }
      }
      ctx.restore();
      if (fast < 0.98) {
        paintBlades((rotor.x - 0.5) * craft, (rotor.y - 0.5) * height, r, rotor.flat, turn, 1 - fast);
      }
    }

    // The same two blades standing still: a tapered plank through the hub, never
    // thinner than a line, because real blades are pitched
    function paintBlades(x, y, r, flat, turn, alpha) {
      var cos = Math.cos(turn);
      var sin = Math.sin(turn);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = 'rgb(58,65,75)';
      ctx.strokeStyle = 'rgb(104,114,128)';
      ctx.lineWidth = 0.7;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      [[-1, -0.03], [-0.4, -0.075], [0.4, 0.075], [1, 0.03], [1, -0.01], [0.4, -0.03], [-0.4, 0.03], [-1, 0.01]].forEach(function (p, index) {
        var px = x + (p[0] * cos - p[1] * sin) * r;
        var py = y + (p[0] * sin + p[1] * cos) * r * flat;
        if (index) {
          ctx.lineTo(px, py);
        } else {
          ctx.moveTo(px, py);
        }
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    function paintLamp(lamp, height) {
      var power = level[lamp.side];
      var x = (lamp.x - 0.5) * craft;
      var y = (lamp.y - 0.5) * height;
      var r = craft * 0.06;
      if (power < 0.98) {
        // The photo was taken with both lights on: this turns one down
        var veil = ctx.createRadialGradient(x, y, 0, x, y, craft * 0.05);
        veil.addColorStop(0, 'rgba(0,0,0,' + 0.82 * (1 - power) + ')');
        veil.addColorStop(0.5, 'rgba(0,0,0,' + 0.7 * (1 - power) + ')');
        veil.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = veil;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      var glow = ctx.createRadialGradient(x, y, 0, x, y, r);
      glow.addColorStop(0, 'rgba(' + lamp.rgb + ',' + 0.6 * power + ')');
      glow.addColorStop(0.25, 'rgba(' + lamp.rgb + ',' + 0.22 * power + ')');
      glow.addColorStop(1, 'rgba(' + lamp.rgb + ',0)');
      ctx.fillStyle = glow;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }

    function paint() {
      var height = craft * CRAFT.ratio;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!sprite) {
        return;
      }
      // Holding a point in the air: three slow movements of unequal length
      var sway = level.lift * (Strekoza.Motion.reduced ? 0 : 1);
      var x = Math.sin(clock * 0.62) * craft * 0.006 * sway;
      var y = (Math.sin(clock * 1.07) * craft * 0.009 + (1 - arrival) * craft * 0.05) * sway;
      var tilt = Math.sin(clock * 0.62 + 0.5) * 0.009 * sway;
      ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
      ctx.translate(size.width / 2 + x, size.height / 2 + craft * 0.03 + y);
      ctx.rotate(tilt);
      canvas.style.opacity = String(arrival);

      CRAFT.rear.forEach(function (rotor) {
        paintRotor(rotor, height);
      });
      ctx.drawImage(sprite, -craft / 2, -height / 2, craft, height);
      CRAFT.lamps.forEach(function (lamp) {
        paintLamp(lamp, height);
      });
      CRAFT.front.forEach(function (rotor) {
        paintRotor(rotor, height);
      });
    }

    function tick(dt) {
      clock += dt;
      angle = (angle + dt * TAU * (0.16 + 1.5 * level.rotor)) % TAU;
      if (sprite) {
        arrival = Math.min(1, arrival + dt / 0.9);
      }
      KEYS.forEach(function (key) {
        level[key] += (mode[key] - level[key]) * Math.min(1, dt * 2.6);
      });
      paint();
    }

    function refresh() {
      var moving = !!size && !Strekoza.Motion.reduced;
      if (moving && !stopTicker) {
        stopTicker = Strekoza.Ticker.add(tick);
      } else if (!moving && stopTicker) {
        stopTicker();
        stopTicker = null;
      }
      if (size && !moving) {
        KEYS.forEach(function (key) {
          level[key] = mode[key];
        });
        arrival = 1;
        paint();
      }
    }

    function resize() {
      if (size && size.width === node.clientWidth && size.height === node.clientHeight &&
          size.dpr === Math.min(global.devicePixelRatio || 1, MAX_DPR)) {
        return;
      }
      measure();
      if (size) {
        paint();
      }
      refresh();
    }

    var watcher = null;
    if (global.ResizeObserver) {
      watcher = new global.ResizeObserver(resize);
      watcher.observe(node);
    }
    global.addEventListener('resize', resize);
    var offMotion = Strekoza.Motion.onChange(refresh);

    picture.onload = function () {
      measure();
      refresh();
    };
    picture.src = Strekoza.asset(CRAFT.src);
    resize();

    return {
      element: canvas,
      setStatus: function (status) {
        var next = MODES[status] || HOVER;
        if (next !== mode) {
          mode = next;
          refresh();
        }
      },
      resize: resize,
      destroy: function () {
        if (stopTicker) {
          stopTicker();
          stopTicker = null;
        }
        size = null;
        if (watcher) {
          watcher.disconnect();
        }
        global.removeEventListener('resize', resize);
        offMotion();
        picture.onload = null;
        if (canvas.parentNode) {
          canvas.parentNode.removeChild(canvas);
        }
      }
    };
  }

  Strekoza.Hero = { create: create };
})(window);
