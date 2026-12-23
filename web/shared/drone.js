/*
 * Strekoza VPN - the flying quadcopter: a lit picture with code-drawn propellers
 * and lights, and the two ribbons of light its lamps leave in the air. Plain
 * script (no modules), ES2017 max. Load after core.js.
 *
 * var drone = Strekoza.Drone.create(container, options)
 *   container        positioned element; all coordinates are CSS px relative to it
 *   options.size     craft width in px, propellers included (default 96; height is 60% of it)
 *   options.at       {x, y} start point (default: container centre)
 *   options.trail    false to disable the ribbons (default: enabled)
 *   options.behind   element with the same origin on a lower z-layer: the craft and
 *                    its ribbons move there while they are on the far half of a ring
 *
 * Flight behaviours (each replaces the previous one):
 *   drone.hover(at, { drift: 'eight' | 'none', radius: px })
 *   drone.flyTo(point, { speed: px/s })   -> Promise<boolean>  true on arrival,
 *                                            false if another behaviour took over
 *   drone.ring(center, { radius, squash: 0..1, tilt: rad, turn: rad/s, period: s, laps })
 *                                         a circle seen at an angle, behind `center` on the
 *                                         far half; turn: the whole ring rotates like a
 *                                         gyroscope. -> Promise<boolean>, true after `laps`
 *   drone.patrol(function (t) { return { x, y, z, scale }; }, { duration: s, stiffness, speed })
 *                                         t = seconds since start; z -1 (far) .. 1 (near)
 *                                         sets size and layer; -> Promise<boolean>
 *                                         true once `duration` has passed (never without it)
 *   drone.park(at)                        -> Promise<boolean>  lands, rotors spin down
 *   drone.roll()                          one full roll on top of any behaviour
 *
 * Appearance (any subset): drone.set({
 *   lights: 'off' | 'standby' | 'steady' | 'blink' | 'alternate' | 'alarm',
 *   trail: 0..1, cone: 0..1, brightness: 0..1, wobble: 0..1, rotor: 0..1 | null
 * })                                      rotor: null returns control to the behaviour
 * drone.shift(dx, dy)                     the page moved: the whole flight moves with it
 * drone.setSize(px), drone.position() -> {x, y}, drone.jumpTo(point), drone.resize(),
 * drone.destroy(), drone.element (the root node)
 *
 * The craft sleeps (no frame work at all) once parked with rotors stopped.
 * Under prefers-reduced-motion it renders static poses and never animates
 * (hover / flyTo / park: the point itself; ring: upper right of it; patrol:
 * pathFn(0)); promises resolve at once.
 */
(function (global) {
  'use strict';

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;
  var VIEW_W = 200;
  var VIEW_H = 120;
  var MAX_DPR = 2;
  var DEPTH = 0.3;        // the craft is this much larger at the near point of a ring
  var ROLL = 0.75;        // s
  var instanceCount = 0;

  // drone-neon.webp in viewBox units; its feet stand 14% of the width below the centre
  var PICTURE = { src: 'art/drone-neon.webp', x: 25, y: 36, w: 150, h: 53.7 };

  // Rotor discs in viewBox units. The rear pair is smaller (further away).
  var ROTORS = [
    { x: 57.3, y: 41.6, rx: 25, ry: 4.4, dir: 1, side: 'blue' },
    { x: 143.2, y: 41.6, rx: 25, ry: 4.4, dir: -1, side: 'red' },
    { x: 38.8, y: 49.6, rx: 31, ry: 6.2, dir: -1, side: 'blue' },
    { x: 161.7, y: 49.6, rx: 31, ry: 6.2, dir: 1, side: 'red' }
  ];
  var LAMP = { x: 67, y: 2.7 };          // the lamps from the centre, viewBox units
  var CAMERA = { x: 100, y: 72 };

  // Ribbons of light from young to old: white-hot, the colour itself, its deep end
  var RIBBONS = [
    [[226, 243, 255], [41, 182, 246], [30, 80, 255], [14, 30, 120]],
    [[255, 232, 234], [255, 59, 78], [240, 20, 50], [90, 4, 20]]
  ];

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function approach(current, target, rate, dt) {
    return current + (target - current) * Math.min(1, rate * dt);
  }

  /* ---- Trail: two fading ribbons on a canvas ----------------------------- */

  var TRAIL_STEPS = 20;
  var TRAIL_PIECE = 10;   // px of flight per ribbon segment, whatever the frame rate
  var TRAIL_LIFE = 0.95;  // s
  var PALETTES = RIBBONS.map(function (stops) {
    var colors = [];
    for (var i = 0; i < TRAIL_STEPS; i++) {
      var at = Math.pow(i / (TRAIL_STEPS - 1), 0.75) * (stops.length - 1);
      var from = stops[Math.floor(at)];
      var to = stops[Math.min(stops.length - 1, Math.floor(at) + 1)];
      var k = at - Math.floor(at);
      colors.push('rgb(' + [0, 1, 2].map(function (c) {
        return Math.round(from[c] + (to[c] - from[c]) * k);
      }).join(',') + ')');
    }
    return colors;
  });

  function createTrail(container) {
    var canvas = doc.createElement('canvas');
    canvas.className = 'sz-trail';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'absolute';
    canvas.style.left = '0';
    canvas.style.top = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    container.appendChild(canvas);

    var ctx = canvas.getContext('2d');
    var ribbons = [[], []];
    var clock = 0;
    var dirty = null;
    var width = 0;
    var height = 0;

    var dpr = 1;

    function resize() {
      dpr = Math.min(global.devicePixelRatio || 1, MAX_DPR);
      width = container.clientWidth;
      height = container.clientHeight;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      dirty = null;
    }

    // The ribbon is a strip of quads between consecutive points. Each point
    // gets a normal from its neighbours and a half-width that tapers with age;
    // neighbouring quads share an edge, so additive blending leaves no seams.
    function ribbonPass(points, colors, widthFactor, alphaFactor, youth) {
      var count = points.length;
      var prevLx = 0;
      var prevLy = 0;
      var prevRx = 0;
      var prevRy = 0;
      for (var i = 0; i < count; i++) {
        var p = points[i];
        // Across a gap the neighbour belongs to another stroke
        var before = i > 0 && p.level ? points[i - 1] : p;
        var after = i < count - 1 && points[i + 1].level ? points[i + 1] : p;
        var dx = after.x - before.x;
        var dy = after.y - before.y;
        var length = Math.sqrt(dx * dx + dy * dy) || 1;
        var age = clamp((clock - p.t) / TRAIL_LIFE, 0, 1);
        var half = Math.max(0.3, p.w * (1 - age * 0.8) * widthFactor / 2);
        var nx = -dy / length * half;
        var ny = dx / length * half;
        if (i > 0 && p.level && age < youth) {
          ctx.globalAlpha = p.level * (1 - age / youth) * alphaFactor;
          ctx.fillStyle = colors[Math.min(TRAIL_STEPS - 1, Math.floor(age * TRAIL_STEPS))];
          ctx.beginPath();
          ctx.moveTo(prevLx, prevLy);
          ctx.lineTo(p.x + nx, p.y + ny);
          ctx.lineTo(p.x - nx, p.y - ny);
          ctx.lineTo(prevRx, prevRy);
          ctx.closePath();
          ctx.fill();
        }
        prevLx = p.x + nx;
        prevLy = p.y + ny;
        prevRx = p.x - nx;
        prevRy = p.y - ny;
      }
    }

    function step(dt) {
      clock += dt;
      // Every time: a canvas that was lost with the GPU comes back without it
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (dirty) {
        ctx.clearRect(dirty.x, dirty.y, dirty.w, dirty.h);
        dirty = null;
      }
      var minX = Infinity;
      var minY = Infinity;
      var maxX = -Infinity;
      var maxY = -Infinity;
      var maxW = 0;
      ribbons.forEach(function (points) {
        while (points.length && clock - points[0].t > TRAIL_LIFE) {
          points.shift();
        }
        for (var i = 0; i < points.length; i++) {
          var p = points[i];
          if (p.x < minX) { minX = p.x; }
          if (p.x > maxX) { maxX = p.x; }
          if (p.y < minY) { minY = p.y; }
          if (p.y > maxY) { maxY = p.y; }
          if (p.w > maxW) { maxW = p.w; }
        }
      });
      if (ribbons[0].length < 2 && ribbons[1].length < 2) {
        return;
      }
      ctx.globalCompositeOperation = 'lighter';
      ribbons.forEach(function (points, index) {
        var colors = PALETTES[index];
        ribbonPass(points, colors, 7, 0.05, 1);    // the air around it
        ribbonPass(points, colors, 3.4, 0.13, 1);  // glow
        ribbonPass(points, colors, 1, 0.85, 1);    // the ribbon
        ribbonPass(points, colors, 0.45, 0.8, 0.5); // hot core near the craft
      });
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      var pad = maxW * 3.6 + 4;
      dirty = { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
    }

    resize();

    return {
      element: canvas,
      // level 0 lifts the pen: nothing is drawn on the way to this point
      push: function (index, x, y, lineWidth, level) {
        var points = ribbons[index];
        var last = points[points.length - 1];
        if (last && level) {
          var dx = x - last.x;
          var dy = y - last.y;
          if (dx * dx + dy * dy < 4) {
            return;
          }
        }
        points.push({ x: x, y: y, t: clock, w: lineWidth, level: level });
      },
      step: step,
      shift: function (dx, dy) {
        ribbons.forEach(function (points) {
          points.forEach(function (point) {
            point.x += dx;
            point.y += dy;
          });
        });
      },
      isEmpty: function () {
        return ribbons[0].length < 2 && ribbons[1].length < 2 && !dirty;
      },
      clear: function () {
        ribbons = [[], []];
        ctx.clearRect(0, 0, width, height);
        dirty = null;
      },
      resize: resize,
      destroy: function () {
        if (canvas.parentNode) {
          canvas.parentNode.removeChild(canvas);
        }
      }
    };
  }

  /* ---- Drone artwork ------------------------------------------------------ */

  function droneMarkup(id) {
    function rotorsOf(from, to) {
      return ROTORS.slice(from, to).map(function (r) {
        var ink = r.side === 'blue' ? '41,182,246' : '255,59,78';
        return '<g transform="translate(' + r.x + ' ' + r.y + ')">' +
            '<g class="sz-drone__disc" opacity="0">' +
              '<ellipse rx="' + r.rx + '" ry="' + r.ry + '" fill="url(#' + id + '-' + r.side + '-disc)"/>' +
              '<ellipse rx="' + r.rx + '" ry="' + r.ry + '" fill="none" stroke="rgba(' + ink + ',.3)" stroke-width="3.4"/>' +
              '<ellipse rx="' + r.rx + '" ry="' + r.ry + '" fill="none" stroke="rgba(' + ink + ',.95)" stroke-width="1"/>' +
            '</g>' +
            '<g transform="scale(1 ' + (r.ry / r.rx).toFixed(3) + ')">' +
              '<rect class="sz-drone__blade" x="' + (-r.rx) + '" y="-3.4" width="' + (r.rx * 2) + '" height="6.8" rx="3.4" fill="#aab6c8"/>' +
            '</g>' +
          '</g>';
      }).join('');
    }

    function glow(name, core, rim) {
      return '<radialGradient id="' + id + '-' + name + '">' +
          '<stop offset="0" stop-color="' + core + '" stop-opacity=".95"/><stop offset=".3" stop-color="' + core + '" stop-opacity=".38"/><stop offset="1" stop-color="' + rim + '" stop-opacity="0"/>' +
        '</radialGradient>' +
        '<radialGradient id="' + id + '-' + name + '-disc">' +
          '<stop offset="0" stop-color="' + core + '" stop-opacity="0"/><stop offset=".6" stop-color="' + core + '" stop-opacity=".1"/><stop offset="1" stop-color="' + core + '" stop-opacity=".42"/>' +
        '</radialGradient>';
    }

    function lamp(side, x, core) {
      return '<g class="sz-drone__nav sz-drone__nav--' + side + '">' +
          '<circle cx="' + x + '" cy="' + (VIEW_H / 2 + LAMP.y) + '" r="21" fill="url(#' + id + '-' + (side === 'port' ? 'blue' : 'red') + ')"/>' +
          '<circle cx="' + x + '" cy="' + (VIEW_H / 2 + LAMP.y) + '" r="2.8" fill="' + core + '"/>' +
        '</g>';
    }

    return '' +
      '<svg viewBox="0 0 ' + VIEW_W + ' ' + VIEW_H + '" width="100%" height="100%" focusable="false">' +
        '<defs>' + glow('blue', '#29b6f6', '#1e6bff') + glow('red', '#ff3b4e', '#ff1030') +
          '<linearGradient id="' + id + '-cone" gradientUnits="userSpaceOnUse" x1="0" y1="' + CAMERA.y + '" x2="0" y2="240">' +
            '<stop offset="0" stop-color="#bfe8ff" stop-opacity=".55"/><stop offset=".4" stop-color="#29b6f6" stop-opacity=".16"/><stop offset="1" stop-color="#1e6bff" stop-opacity="0"/>' +
          '</linearGradient>' +
        '</defs>' +
        // Light cone under the camera (layers fake a soft edge without filters)
        '<g class="sz-drone__cone" opacity="0">' +
          [26, 38, 50, 62, 74, 86].map(function (half) {
            return '<path d="M100 ' + CAMERA.y + 'L' + (100 - half) + ' 290h' + half * 2 + 'z" fill="url(#' + id + '-cone)" opacity=".26"/>';
          }).join('') +
        '</g>' +
        rotorsOf(0, 2) +
        '<image href="' + Strekoza.asset(PICTURE.src) + '" x="' + PICTURE.x + '" y="' + PICTURE.y + '" width="' + PICTURE.w + '" height="' + PICTURE.h + '" preserveAspectRatio="none"/>' +
        '<circle class="sz-drone__status" cx="' + CAMERA.x + '" cy="' + CAMERA.y + '" r="2.2" fill="#8fd8ff" opacity=".8"/>' +
        // Navigation lights: blue on the left, red on the right, as on the brand
        lamp('port', VIEW_W / 2 - LAMP.x, '#e2f3ff') + lamp('starboard', VIEW_W / 2 + LAMP.x, '#ffe8ea') +
        rotorsOf(2, 4) +
      '</svg>';
  }

  // Blink patterns: time (s) -> [blue, red] intensity 0..1
  var LIGHT_PATTERNS = {
    off: function () { return [0.08, 0.08]; },
    standby: function () { return [0.16, 0.5]; },
    steady: function () { return [1, 1]; },
    // Aviation-style double flash, blue leads red
    blink: function (t) {
      var phase = t % 1.6;
      var blue = (phase < 0.09 || (phase > 0.2 && phase < 0.29)) ? 1 : 0.28;
      var red = ((phase > 0.8 && phase < 0.89) || (phase > 1.0 && phase < 1.09)) ? 1 : 0.28;
      return [blue, red];
    },
    // Beacon: blue and red take turns
    alternate: function (t) {
      return (t % 0.44) < 0.22 ? [1, 0.1] : [0.1, 1];
    },
    alarm: function (t) {
      return [0.05, (t % 0.36) < 0.18 ? 1 : 0.15];
    }
  };

  // Static equivalents used under reduced motion
  var LIGHT_STATIC = {
    off: [0.08, 0.08],
    standby: [0.16, 0.5],
    steady: [1, 1],
    blink: [1, 1],
    alternate: [1, 1],
    alarm: [0.05, 1]
  };

  /* ---- Drone --------------------------------------------------------------- */

  function createDrone(container, options) {
    options = options || {};
    var id = 'sz-drone-' + (++instanceCount);
    var size = options.size || 96;

    var root = doc.createElement('div');
    root.className = 'sz-drone';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = droneMarkup(id);
    root.style.position = 'absolute';
    root.style.left = '0';
    root.style.top = '0';
    root.style.pointerEvents = 'none';
    root.style.willChange = 'transform';

    var svg = root.firstChild;
    svg.style.display = 'block';
    svg.style.overflow = 'visible';

    // One set of ribbons per layer: [near, far]
    var layers = [container].concat(options.behind || []);
    var trails = options.trail === false ? [] : layers.map(createTrail);
    var layer = 0;
    container.appendChild(root);

    var blades = root.querySelectorAll('.sz-drone__blade');
    var discs = root.querySelectorAll('.sz-drone__disc');
    var navPort = root.querySelector('.sz-drone__nav--port');
    var navStarboard = root.querySelector('.sz-drone__nav--starboard');
    var coneNode = root.querySelector('.sz-drone__cone');

    var start = options.at || { x: container.clientWidth / 2, y: container.clientHeight / 2 };
    var x = start.x;
    var y = start.y;
    var vx = 0;
    var vy = 0;
    var bank = 0;
    var scale = 1;
    var swell = 1;           // eases a new size in
    var z = 0;               // -1 far .. 1 near, on a ring only
    var vz = 0;
    var rolling = 0;         // seconds left of a roll
    var penDown = false;
    var pen = [null, null];  // where the lamps were a frame ago
    var penAngle = 0;        // and how the craft was turned, radians
    var time = 0;
    var bobLevel = 0;
    var rotor = 0;
    var rotorOverride = null;
    var rotorAngles = [0, 90, 45, 135];
    var look = { lights: 'off', trail: 0, cone: 0, brightness: 1, wobble: 0 };
    var cone = 0;
    var brightness = 1;
    var wobble = 0;
    var ink = 0;             // strength of the ribbons, follows look.trail
    var shown = { blue: -1, red: -1, cone: -1, disc: -1, opacity: -1 };
    var behaviour = null;
    var stopTicker = null;
    var destroyed = false;

    function applySize() {
      root.style.width = size + 'px';
      root.style.height = (size * VIEW_H / VIEW_W) + 'px';
    }

    /* Behaviours are plain objects:
       point(t) -> target {x, y, z?, scale?};  rest -> pose under reduced motion;
       stiffness, maxSpeed, rotor (target speed), flying (bob on/off),
       arrive (callback(boolean)) for one-shot manoeuvres. */
    function setBehaviour(next) {
      if (behaviour && behaviour.arrive && !behaviour.done) {
        behaviour.done = true;
        behaviour.arrive(false);
      }
      next.startedAt = time;
      next.dx = 0;
      next.dy = 0;
      behaviour = next;
      wake();
    }

    function finish(arrived) {
      if (behaviour.arrive && !behaviour.done) {
        behaviour.done = true;
        behaviour.arrive(arrived);
      }
    }

    function writeTransform(px, py, angle) {
      root.style.transform = 'translate3d(' + (px - size / 2).toFixed(1) + 'px,' +
        (py - size * VIEW_H / VIEW_W / 2).toFixed(1) + 'px,0) rotate(' + angle.toFixed(2) +
        'deg) scale(' + (scale * swell).toFixed(3) + ')';
    }

    function writeLook(lights) {
      var blue = Math.round(lights[0] * brightness * 50) / 50;
      var red = Math.round(lights[1] * brightness * 50) / 50;
      if (blue !== shown.blue) {
        shown.blue = blue;
        navPort.setAttribute('opacity', blue);
      }
      if (red !== shown.red) {
        shown.red = red;
        navStarboard.setAttribute('opacity', red);
      }
      var coneValue = Math.round(cone * 50) / 50;
      if (coneValue !== shown.cone) {
        shown.cone = coneValue;
        coneNode.setAttribute('opacity', coneValue);
      }
      var opacity = Math.round((0.45 + 0.55 * brightness) * 50) / 50;
      if (opacity !== shown.opacity) {
        shown.opacity = opacity;
        root.style.opacity = opacity;
      }
      var disc = Math.round(clamp(rotor * 1.15, 0, 1) * 25) / 25;
      if (disc !== shown.disc) {
        shown.disc = disc;
        var bladeOpacity = 1 - 0.72 * disc;
        for (var i = 0; i < discs.length; i++) {
          discs[i].setAttribute('opacity', disc);
          blades[i].setAttribute('opacity', bladeOpacity);
        }
      }
    }

    function writeRotors() {
      for (var i = 0; i < blades.length; i++) {
        blades[i].setAttribute('transform', 'rotate(' + rotorAngles[i].toFixed(1) + ')');
      }
    }

    function rotorTarget() {
      if (rotorOverride !== null) {
        return rotorOverride;
      }
      return behaviour && !behaviour.landed ? behaviour.rotor : 0;
    }

    function step(dt) {
      time += dt;
      swell = approach(swell, 1, 7, dt);
      var b = behaviour;
      var fromX = x;
      var fromY = y;
      var fromVx = vx;
      var fromVy = vy;
      if (b) {
        var spot = b.point(time - b.startedAt);
        var target = { x: spot.x + b.dx, y: spot.y + b.dy, z: spot.z, scale: spot.scale };
        var k = b.stiffness;
        var damping = 2 * Math.sqrt(k);
        vx += (k * (target.x - x) - damping * vx) * dt;
        vy += (k * (target.y - y) - damping * vy) * dt;
        var speed = Math.sqrt(vx * vx + vy * vy);
        if (speed > b.maxSpeed) {
          vx *= b.maxSpeed / speed;
          vy *= b.maxSpeed / speed;
          speed = b.maxSpeed;
        }
        x += vx * dt;
        y += vy * dt;
        // Depth follows with the same lag as the place, so size and layer fit it
        var deep = target.z !== undefined;
        vz += (k * ((target.z || 0) - z) - damping * vz) * dt;
        z += vz * dt;
        scale = deep ? (target.scale || 1) * (1 + DEPTH * z) : approach(scale, target.scale || 1, 3, dt);
        useLayer(options.behind && deep && z < 0 ? 1 : 0);

        if (b.duration) {
          // Timed manoeuvre (patrol): done when its time is up
          if (time - b.startedAt >= b.duration) {
            finish(true);
          }
        } else if (b.arrive && !b.done) {
          var dx = target.x - x;
          var dy = target.y - y;
          if (dx * dx + dy * dy < 9 && speed < 30) {
            if (b.lands) {
              b.landed = true;
            }
            finish(true);
          }
        }
      }

      var flying = b && b.flying && !b.landed;
      bobLevel = approach(bobLevel, flying ? 1 : 0, 2.5, dt);
      bank = approach(bank, clamp(vx * 0.045, -26, 26), 7, dt);
      rotor = approach(rotor, rotorTarget(), rotor < rotorTarget() ? 3.2 : 1.6, dt);
      cone = approach(cone, look.cone, 3, dt);
      brightness = approach(brightness, look.brightness, 3, dt);
      wobble = approach(wobble, look.wobble, 4, dt);
      ink = approach(ink, look.trail, look.trail > ink ? 12 : 5, dt);

      for (var i = 0; i < rotorAngles.length; i++) {
        rotorAngles[i] = (rotorAngles[i] + ROTORS[i].dir * rotor * 2100 * dt) % 360;
      }

      var bob = Math.sin(time * 2.3) * 2.6 * bobLevel * scale;
      var sway = Math.sin(time * 1.7) * 1.3 * bobLevel;
      var shake = wobble * Math.sin(time * 13);
      var turn = 0;
      if (rolling > 0) {
        rolling = Math.max(0, rolling - dt);
        var u = 1 - rolling / ROLL;
        turn = 360 * u * u * (3 - 2 * u);
      }
      var angle = bank + sway + shake * 8 + turn;
      writeTransform(x + wobble * Math.sin(time * 17.3) * 2.5, y + bob, angle);
      writeRotors();
      writeLook(LIGHT_PATTERNS[look.lights](time));
      if (trails.length) {
        drawTrails(dt, flying && ink > 0.02, fromX, fromY, fromVx, fromVy, bob, angle * Math.PI / 180);
      }

      // Parked, rotors stopped, nothing left to fade: stop consuming frames.
      if (b && b.landed && rotor < 0.01 && Math.abs(bank) < 0.05 && bobLevel < 0.01 &&
          Math.abs(cone - look.cone) < 0.01 && Math.abs(brightness - look.brightness) < 0.01 &&
          wobble < 0.01 && look.wobble === 0 && rolling === 0 && trails.every(function (trail) { return trail.isEmpty(); })) {
        rotor = 0;
        writeLook(LIGHT_STATIC[look.lights]);
        sleep();
      }
    }

    function useLayer(index) {
      if (index !== layer) {
        layer = index;
        layers[index].appendChild(root);
        penDown = false;          // the stroke goes on in the other canvas
      }
    }

    // On slow frames the craft covers a long arc at once: follow the flight
    // curve (cubic Hermite), or the ribbons show corners.
    function drawTrails(dt, writing, fromX, fromY, fromVx, fromVy, bob, angle) {
      if (writing) {
        var trail = trails[layer];
        var arm = size * scale * swell / VIEW_W;
        // The end of a roll is the same attitude as its start
        var turned = (angle - penAngle) % (Math.PI * 2);
        turned = turned > Math.PI ? turned - Math.PI * 2 : turned < -Math.PI ? turned + Math.PI * 2 : turned;
        var way = Math.sqrt((x - fromX) * (x - fromX) + (y - fromY) * (y - fromY)) + Math.abs(turned) * LAMP.x * arm;
        var pieces = Math.max(1, Math.min(12, Math.ceil(way / TRAIL_PIECE)));
        for (var n = 1; n <= pieces; n++) {
          var s = n / pieces;
          var end = s * s * (3 - 2 * s);
          var leave = s * (1 - s) * (1 - s) * dt;
          var enter = s * s * (s - 1) * dt;
          var px = fromX + (x - fromX) * end + fromVx * leave + vx * enter;
          var py = fromY + (y - fromY) * end + fromVy * leave + vy * enter + bob;
          var cos = Math.cos(angle - turned * (1 - s));
          var sin = Math.sin(angle - turned * (1 - s));
          for (var i = 0; i < 2; i++) {
            var side = i ? 1 : -1;
            var lx = px + (side * LAMP.x * cos - LAMP.y * sin) * arm;
            var ly = py + (side * LAMP.x * sin + LAMP.y * cos) * arm;
            if (!penDown) {
              var start = pen[i] || { x: lx, y: ly };
              trail.push(i, start.x, start.y, size * 0.05 * scale, 0);
            }
            trail.push(i, lx, ly, size * 0.05 * scale, ink);
            pen[i] = { x: lx, y: ly };
          }
          penDown = true;
        }
      } else {
        penDown = false;
        pen = [null, null];
      }
      penAngle = angle;
      trails.forEach(function (item) { item.step(dt); });
    }

    function renderStatic() {
      var b = behaviour;
      if (b) {
        var pose = b.rest;
        x = pose.x + b.dx;
        y = pose.y + b.dy;
        z = pose.z || 0;
        scale = (pose.scale || 1) * (1 + DEPTH * z);
        useLayer(options.behind && z < 0 ? 1 : 0);
        if (b.lands) {
          b.landed = true;
        }
        finish(true);
      }
      vx = 0;
      vy = 0;
      vz = 0;
      rolling = 0;
      bank = 0;
      bobLevel = 0;
      rotor = rotorTarget();
      cone = look.cone;
      brightness = look.brightness;
      wobble = 0;
      swell = 1;
      writeTransform(x, y, look.wobble > 0 ? -9 : 0);
      writeRotors();
      writeLook(LIGHT_STATIC[look.lights]);
      trails.forEach(function (trail) { trail.clear(); });
    }

    function wake() {
      if (destroyed) {
        return;
      }
      if (Strekoza.Motion.reduced) {
        sleep();
        renderStatic();
        return;
      }
      if (!stopTicker) {
        stopTicker = Strekoza.Ticker.add(step);
      }
    }

    function sleep() {
      if (stopTicker) {
        stopTicker();
        stopTicker = null;
      }
    }

    function onResize() {
      trails.forEach(function (trail) { trail.resize(); });
    }

    var stopMotionWatch = Strekoza.Motion.onChange(wake);
    global.addEventListener('resize', onResize);

    applySize();
    writeTransform(x, y, 0);
    writeRotors();
    writeLook(LIGHT_STATIC[look.lights]);

    function oneShot(make) {
      return new Promise(function (resolve) {
        setBehaviour(make(resolve));
      });
    }

    return {
      element: root,

      hover: function (at, opts) {
        var drift = !opts || opts.drift !== 'none';
        var radius = (opts && opts.radius) || 12;
        setBehaviour({
          point: function (t) {
            if (!drift) {
              return at;
            }
            // Slow figure-eight (lemniscate-like Lissajous curve)
            var a = t * 0.55;
            return { x: at.x + Math.sin(a) * radius * 1.8, y: at.y + Math.sin(a * 2) * radius * 0.6 };
          },
          rest: at,
          stiffness: 14,
          maxSpeed: 520,
          rotor: 0.78,
          flying: true
        });
      },

      flyTo: function (point, opts) {
        return oneShot(function (resolve) {
          return {
            point: function () { return point; },
            rest: point,
            stiffness: 9,
            maxSpeed: (opts && opts.speed) || 560,
            rotor: 1,
            flying: true,
            arrive: resolve
          };
        });
      },

      ring: function (center, opts) {
        var radius = opts.radius;
        var squash = opts.squash === undefined ? 0.36 : opts.squash;
        var omega = 2 * Math.PI / (opts.period || 2);
        var tilt = opts.tilt || 0;
        var turn = opts.turn || 0;
        var stiffness = 150;
        // The spring follower lags a circular target; widen the target ring
        // so the craft itself keeps the requested radius.
        var lead = 1 + omega * omega / stiffness;
        // Start on the side the craft comes from
        var first = x < center.x ? Math.PI * 0.9 : Math.PI * 0.1;

        function at(angle, plane, widen) {
          var lx = Math.cos(angle) * radius * widen;
          var ly = Math.sin(angle) * radius * squash * widen;
          return {
            x: center.x + lx * Math.cos(plane) - ly * Math.sin(plane),
            y: center.y + lx * Math.sin(plane) + ly * Math.cos(plane),
            z: Math.sin(angle) * (widen > 1 ? lead : 1)
          };
        }

        return oneShot(function (resolve) {
          return {
            point: function (t) { return at(first + omega * t, tilt + turn * t, lead); },
            rest: at(-Math.PI * 0.2, tilt, 1),
            stiffness: stiffness,
            maxSpeed: 1600,
            rotor: 1,
            flying: true,
            duration: opts.laps ? opts.laps * 2 * Math.PI / omega : Infinity,
            arrive: resolve
          };
        });
      },

      patrol: function (pathFn, opts) {
        return oneShot(function (resolve) {
          return {
            point: pathFn,
            rest: pathFn(0),
            stiffness: (opts && opts.stiffness) || 20,
            maxSpeed: (opts && opts.speed) || 900,
            rotor: 0.92,
            flying: true,
            duration: (opts && opts.duration) || Infinity,
            arrive: resolve
          };
        });
      },

      park: function (at) {
        return oneShot(function (resolve) {
          return {
            point: function () { return at; },
            rest: at,
            stiffness: 7,
            maxSpeed: 420,
            rotor: 0.6,
            flying: true,
            lands: true,
            arrive: resolve
          };
        });
      },

      roll: function () {
        if (stopTicker && !rolling) {
          rolling = ROLL;
        }
      },

      set: function (changes) {
        if (changes.lights !== undefined && LIGHT_PATTERNS[changes.lights]) {
          look.lights = changes.lights;
        }
        ['trail', 'cone', 'brightness', 'wobble'].forEach(function (key) {
          if (typeof changes[key] === 'number') {
            look[key] = clamp(changes[key], 0, 1);
          }
        });
        if (changes.rotor !== undefined) {
          rotorOverride = changes.rotor === null ? null : clamp(changes.rotor, 0, 1);
        }
        wake();
      },

      setSize: function (px) {
        if (px === size || !(px > 0)) {
          return;
        }
        swell = behaviour ? swell * size / px : 1;
        size = px;
        applySize();
        writeTransform(x, y, bank);
        wake();
      },

      /** The page moved under the craft: the whole flight moves with it. */
      shift: function (dx, dy) {
        x += dx;
        y += dy;
        trails.forEach(function (trail) { trail.shift(dx, dy); });
        pen.forEach(function (point) {
          if (point) {
            point.x += dx;
            point.y += dy;
          }
        });
        if (behaviour) {
          behaviour.dx += dx;
          behaviour.dy += dy;
        }
        writeTransform(x, y, bank);
      },

      position: function () {
        return { x: x, y: y };
      },

      /** Teleport without flying (e.g. after a layout change while parked). */
      jumpTo: function (point) {
        x = point.x;
        y = point.y;
        vx = 0;
        vy = 0;
        if (stopTicker) {
          return;
        }
        writeTransform(x, y, 0);
      },

      resize: onResize,

      destroy: function () {
        destroyed = true;
        sleep();
        stopMotionWatch();
        global.removeEventListener('resize', onResize);
        trails.forEach(function (trail) { trail.destroy(); });
        if (root.parentNode) {
          root.parentNode.removeChild(root);
        }
      }
    };
  }

  Strekoza.Drone = { create: createDrone };
})(window);
