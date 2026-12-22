/*
 * Strekoza VPN - the flying quadcopter. Plain script (no modules), ES2017 max.
 * Load after core.js (uses Strekoza.Ticker and Strekoza.Motion).
 *
 * var drone = Strekoza.Drone.create(container, options)
 *   container        positioned element; all coordinates are CSS px relative to it
 *   options.size     craft width in px (default 96; height is 60% of it)
 *   options.at       {x, y} start point (default: container centre)
 *   options.trail    false to disable the trail canvas (default: enabled)
 *   options.trailContainer  element for the trail canvas (default: container);
 *                    must share the container's origin, lets the ribbon sit on
 *                    a lower z-layer than the craft
 *
 * Flight behaviours (each replaces the previous one):
 *   drone.hover(at, { drift: 'eight' | 'none', radius: px })
 *   drone.flyTo(point, { speed: px/s })   -> Promise<boolean>  true on arrival,
 *                                            false if another behaviour took over
 *   drone.orbit(center, radius, { period: s, clockwise: bool })
 *   drone.patrol(function (t) { return { x, y, scale }; }, { duration: s, stiffness, speed })
 *                                         t = seconds since start; -> Promise<boolean>
 *                                         true once `duration` has passed (never without it)
 *   drone.park(at)                        -> Promise<boolean>  lands, rotors spin down
 *
 * Appearance (any subset): drone.set({
 *   lights: 'off' | 'standby' | 'steady' | 'blink' | 'alternate' | 'alarm',
 *   trail: 0..1, cone: 0..1, brightness: 0..1, wobble: 0..1, rotor: 0..1 | null
 * })                                      rotor: null returns control to the behaviour
 * drone.setSize(px), drone.position() -> {x, y}, drone.jumpTo(point), drone.resize(),
 * drone.destroy(), drone.element (the root node)
 *
 * The craft sleeps (no frame work at all) once parked with rotors stopped.
 * Under prefers-reduced-motion it renders static poses and never animates
 * (hover / flyTo / park: the point itself; orbit: upper right of the circle;
 * patrol: pathFn(0)); promises resolve at once.
 *
 * Strekoza.Trail.create(container, { life: s }) is the fading blue-to-red ribbon
 * renderer the drone uses; it can be driven on its own:
 *   trail.push(x, y, width, level), trail.step(dt), trail.isEmpty(), trail.clear(),
 *   trail.resize(), trail.destroy()
 */
(function (global) {
  'use strict';

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;
  var VIEW_W = 200;
  var VIEW_H = 120;
  var MAX_DPR = 2;
  var instanceCount = 0;

  // Rotor discs in viewBox units. Rear rotors are smaller (further away).
  var ROTORS = [
    { x: 58, y: 36, rx: 27, ry: 6.5, dir: 1 },
    { x: 142, y: 36, rx: 27, ry: 6.5, dir: -1 },
    { x: 30, y: 54, rx: 34, ry: 8.5, dir: -1 },
    { x: 170, y: 54, rx: 34, ry: 8.5, dir: 1 }
  ];

  var BLUE = [41, 182, 246];
  var RED = [255, 59, 78];

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function approach(current, target, rate, dt) {
    return current + (target - current) * Math.min(1, rate * dt);
  }

  /* ---- Trail: fading blue-to-red ribbon on a canvas ---------------------- */

  var TRAIL_STEPS = 16;
  var TRAIL_PIECE = 12;   // px of flight per ribbon segment, whatever the frame rate
  var TRAIL_COLORS = [];
  (function () {
    for (var i = 0; i < TRAIL_STEPS; i++) {
      var k = i / (TRAIL_STEPS - 1);
      TRAIL_COLORS.push('rgb(' +
        Math.round(BLUE[0] + (RED[0] - BLUE[0]) * k) + ',' +
        Math.round(BLUE[1] + (RED[1] - BLUE[1]) * k) + ',' +
        Math.round(BLUE[2] + (RED[2] - BLUE[2]) * k) + ')');
    }
  })();

  function createTrail(container, options) {
    var life = (options && options.life) || 0.8;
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
    var points = [];
    var clock = 0;
    var dirty = null;
    var width = 0;
    var height = 0;

    function resize() {
      var dpr = Math.min(global.devicePixelRatio || 1, MAX_DPR);
      width = container.clientWidth;
      height = container.clientHeight;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      dirty = null;
    }

    // The ribbon is a strip of quads between consecutive points. Each point
    // gets a normal from its neighbours and a half-width that tapers with age;
    // neighbouring quads share an edge, so additive blending leaves no seams.
    function ribbonPass(widthFactor, alphaFactor) {
      var count = points.length;
      var prevLx = 0;
      var prevLy = 0;
      var prevRx = 0;
      var prevRy = 0;
      for (var i = 0; i < count; i++) {
        var before = points[i > 0 ? i - 1 : 0];
        var after = points[i < count - 1 ? i + 1 : i];
        var p = points[i];
        var dx = after.x - before.x;
        var dy = after.y - before.y;
        var length = Math.sqrt(dx * dx + dy * dy) || 1;
        var age = clamp((clock - p.t) / life, 0, 1);
        var half = Math.max(0.3, p.w * (1 - age * 0.82) * widthFactor / 2);
        var nx = -dy / length * half;
        var ny = dx / length * half;
        if (i > 0) {
          ctx.globalAlpha = p.level * (1 - age) * alphaFactor;
          // Reach full red at 60% of the lifetime, while the tail is still visible
          ctx.fillStyle = TRAIL_COLORS[Math.min(TRAIL_STEPS - 1, Math.floor(age * 1.65 * TRAIL_STEPS))];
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
      while (points.length && clock - points[0].t > life) {
        points.shift();
      }
      if (dirty) {
        ctx.clearRect(dirty.x, dirty.y, dirty.w, dirty.h);
        dirty = null;
      }
      if (points.length < 2) {
        return;
      }
      var minX = Infinity;
      var minY = Infinity;
      var maxX = -Infinity;
      var maxY = -Infinity;
      var maxW = 0;
      for (var i = 0; i < points.length; i++) {
        var p = points[i];
        if (p.x < minX) { minX = p.x; }
        if (p.x > maxX) { maxX = p.x; }
        if (p.y < minY) { minY = p.y; }
        if (p.y > maxY) { maxY = p.y; }
        if (p.w > maxW) { maxW = p.w; }
      }
      ctx.globalCompositeOperation = 'lighter';
      ribbonPass(4.2, 0.07);  // outer glow
      ribbonPass(2.3, 0.16);  // inner glow
      ribbonPass(1, 0.95);    // bright core
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      var pad = maxW * 2.2 + 4;
      dirty = { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
    }

    resize();

    return {
      element: canvas,
      push: function (x, y, lineWidth, level) {
        var last = points[points.length - 1];
        if (last) {
          var dx = x - last.x;
          var dy = y - last.y;
          if (dx * dx + dy * dy < 4) {
            return;
          }
        }
        points.push({ x: x, y: y, t: clock, w: lineWidth, level: level });
      },
      step: step,
      isEmpty: function () {
        return points.length < 2 && !dirty;
      },
      clear: function () {
        points.length = 0;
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
    var rotors = '';
    ROTORS.forEach(function (r, index) {
      var rear = index < 2;
      rotors +=
        '<g transform="translate(' + r.x + ' ' + r.y + ')">' +
          '<ellipse class="sz-drone__disc" rx="' + r.rx + '" ry="' + r.ry + '" fill="url(#' + id + '-disc)" stroke="rgba(214,236,255,.5)" stroke-width=".8" opacity="0"/>' +
          '<g transform="scale(1 ' + (r.ry / r.rx).toFixed(3) + ')">' +
            '<rect class="sz-drone__blade" x="' + (-r.rx) + '" y="-3.2" width="' + (r.rx * 2) + '" height="6.4" rx="3.2" fill="' + (rear ? '#7f8b9d' : '#aab6c8') + '"/>' +
          '</g>' +
          '<circle r="2.4" fill="' + (rear ? '#56606f' : '#6e7a8c') + '"/>' +
        '</g>';
    });

    return '' +
      '<svg viewBox="0 0 ' + VIEW_W + ' ' + VIEW_H + '" width="100%" height="100%" focusable="false">' +
        '<defs>' +
          '<linearGradient id="' + id + '-shell" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0" stop-color="#465164"/><stop offset=".55" stop-color="#252c38"/><stop offset="1" stop-color="#12161d"/>' +
          '</linearGradient>' +
          '<radialGradient id="' + id + '-disc">' +
            '<stop offset="0" stop-color="#cfe9ff" stop-opacity=".05"/><stop offset=".7" stop-color="#cfe9ff" stop-opacity=".16"/><stop offset="1" stop-color="#eaf6ff" stop-opacity=".34"/>' +
          '</radialGradient>' +
          '<radialGradient id="' + id + '-blue">' +
            '<stop offset="0" stop-color="#29b6f6" stop-opacity=".95"/><stop offset=".35" stop-color="#29b6f6" stop-opacity=".35"/><stop offset="1" stop-color="#1e6bff" stop-opacity="0"/>' +
          '</radialGradient>' +
          '<radialGradient id="' + id + '-red">' +
            '<stop offset="0" stop-color="#ff3b4e" stop-opacity=".95"/><stop offset=".35" stop-color="#ff3b4e" stop-opacity=".35"/><stop offset="1" stop-color="#ff3b4e" stop-opacity="0"/>' +
          '</radialGradient>' +
          '<linearGradient id="' + id + '-cone" gradientUnits="userSpaceOnUse" x1="0" y1="84" x2="0" y2="300">' +
            '<stop offset="0" stop-color="#8fd8ff" stop-opacity=".42"/><stop offset=".5" stop-color="#29b6f6" stop-opacity=".12"/><stop offset="1" stop-color="#1e6bff" stop-opacity="0"/>' +
          '</linearGradient>' +
        '</defs>' +
        // Light cone under the camera (two layers fake a soft edge without filters)
        '<g class="sz-drone__cone" opacity="0">' +
          '<path d="M100 84L18 300h164z" fill="url(#' + id + '-cone)" opacity=".55"/>' +
          '<path d="M100 84L58 300h84z" fill="url(#' + id + '-cone)"/>' +
        '</g>' +
        // Rear arms and motors
        '<path d="M90 52L58 44M110 52L142 44" stroke="#2b3340" stroke-width="5" stroke-linecap="round" fill="none"/>' +
        '<rect x="54" y="36" width="8" height="10" rx="2" fill="#1e242e"/><rect x="138" y="36" width="8" height="10" rx="2" fill="#1e242e"/>' +
        // Landing gear
        '<path d="M86 68L79 88M114 68L121 88M72 88h14M114 88h14" stroke="#4a5567" stroke-width="2.6" stroke-linecap="round" fill="none"/>' +
        // Front arms
        '<path d="M82 63L30 68M118 63L170 68" stroke="#3c4657" stroke-width="6.5" stroke-linecap="round" fill="none"/>' +
        '<path d="M80 61.5L32 66M120 61.5L168 66" stroke="rgba(255,255,255,.22)" stroke-width="1" stroke-linecap="round" fill="none"/>' +
        // Camera gimbal
        '<rect x="94" y="70" width="12" height="7" rx="2" fill="#1a2029"/>' +
        '<circle cx="100" cy="80" r="5.6" fill="#0c0f14" stroke="rgba(255,255,255,.3)" stroke-width="1"/>' +
        '<circle cx="100" cy="80" r="2.3" fill="#1e6bff"/><circle cx="99" cy="79" r=".9" fill="#eaf6ff"/>' +
        // Body shell with visor
        '<path d="M74 52Q100 41 126 52L130 65Q100 77 70 65Z" fill="url(#' + id + '-shell)" stroke="rgba(255,255,255,.38)" stroke-width="1" stroke-linejoin="round"/>' +
        '<path d="M85 54.5Q100 49 115 54.5L113.5 60Q100 55.5 86.5 60Z" fill="#07090c" stroke="rgba(143,216,255,.45)" stroke-width=".8" stroke-linejoin="round"/>' +
        '<circle class="sz-drone__status" cx="100" cy="66.5" r="1.7" fill="#eaf6ff"/>' +
        // Front motors
        '<rect x="24.5" y="56" width="11" height="15" rx="2.5" fill="#2a323f" stroke="rgba(255,255,255,.25)" stroke-width=".8"/>' +
        '<rect x="164.5" y="56" width="11" height="15" rx="2.5" fill="#2a323f" stroke="rgba(255,255,255,.25)" stroke-width=".8"/>' +
        // Navigation lights: blue to port (left), red to starboard (right)
        '<g class="sz-drone__nav sz-drone__nav--port">' +
          '<circle cx="30" cy="75" r="19" fill="url(#' + id + '-blue)"/><circle cx="30" cy="75" r="3.4" fill="#bfe8ff"/>' +
        '</g>' +
        '<g class="sz-drone__nav sz-drone__nav--starboard">' +
          '<circle cx="170" cy="75" r="19" fill="url(#' + id + '-red)"/><circle cx="170" cy="75" r="3.4" fill="#ffd0d5"/>' +
        '</g>' +
        rotors +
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

    var trail = options.trail === false ? null : createTrail(options.trailContainer || container);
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
    var time = 0;
    var bobLevel = 0;
    var rotor = 0;
    var rotorOverride = null;
    var rotorAngles = [0, 90, 45, 135];
    var look = { lights: 'off', trail: 0, cone: 0, brightness: 1, wobble: 0 };
    var cone = 0;
    var brightness = 1;
    var wobble = 0;
    var shown = { blue: -1, red: -1, cone: -1, disc: -1, opacity: -1 };
    var behaviour = null;
    var stopTicker = null;
    var destroyed = false;

    function applySize() {
      root.style.width = size + 'px';
      root.style.height = (size * VIEW_H / VIEW_W) + 'px';
    }

    /* Behaviours are plain objects:
       point(t) -> target {x, y, scale?};  rest -> pose under reduced motion;
       stiffness, maxSpeed, rotor (target speed), flying (bob on/off),
       arrive (callback(boolean)) for one-shot manoeuvres. */
    function setBehaviour(next) {
      if (behaviour && behaviour.arrive && !behaviour.done) {
        behaviour.done = true;
        behaviour.arrive(false);
      }
      next.startedAt = time;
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
        'deg) scale(' + scale.toFixed(3) + ')';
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
      var b = behaviour;
      var fromX = x;
      var fromY = y;
      var fromVx = vx;
      var fromVy = vy;
      if (b) {
        var target = b.point(time - b.startedAt);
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
        scale = approach(scale, target.scale || 1, 3, dt);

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

      for (var i = 0; i < rotorAngles.length; i++) {
        rotorAngles[i] = (rotorAngles[i] + ROTORS[i].dir * rotor * 2100 * dt) % 360;
      }

      var bob = Math.sin(time * 2.3) * 2.6 * bobLevel * scale;
      var sway = Math.sin(time * 1.7) * 1.3 * bobLevel;
      var shake = wobble * Math.sin(time * 13);
      writeTransform(x + wobble * Math.sin(time * 17.3) * 2.5, y + bob, bank + sway + shake * 8);
      writeRotors();
      writeLook(LIGHT_PATTERNS[look.lights](time));

      if (trail) {
        if (look.trail > 0.01 && flying) {
          // On slow frames the craft covers a long arc at once: follow the
          // flight curve (cubic Hermite), or the ribbon shows corners.
          var pieces = Math.min(8, Math.ceil(Math.sqrt((x - fromX) * (x - fromX) + (y - fromY) * (y - fromY)) / TRAIL_PIECE));
          for (var n = 1; n <= pieces; n++) {
            var s = n / pieces;
            var end = s * s * (3 - 2 * s);
            var leave = s * (1 - s) * (1 - s) * dt;
            var enter = s * s * (s - 1) * dt;
            trail.push(fromX + (x - fromX) * end + fromVx * leave + vx * enter,
              fromY + (y - fromY) * end + fromVy * leave + vy * enter + bob, size * 0.085 * scale, look.trail);
          }
        }
        trail.step(dt);
      }

      // Parked, rotors stopped, nothing left to fade: stop consuming frames.
      if (b && b.landed && rotor < 0.01 && Math.abs(bank) < 0.05 && bobLevel < 0.01 &&
          Math.abs(cone - look.cone) < 0.01 && Math.abs(brightness - look.brightness) < 0.01 &&
          wobble < 0.01 && look.wobble === 0 && (!trail || trail.isEmpty())) {
        rotor = 0;
        writeLook(LIGHT_STATIC[look.lights]);
        sleep();
      }
    }

    function renderStatic() {
      var b = behaviour;
      if (b) {
        var pose = b.rest;
        x = pose.x;
        y = pose.y;
        scale = pose.scale || 1;
        if (b.lands) {
          b.landed = true;
        }
        finish(true);
      }
      vx = 0;
      vy = 0;
      bank = 0;
      bobLevel = 0;
      rotor = rotorTarget();
      cone = look.cone;
      brightness = look.brightness;
      wobble = 0;
      writeTransform(x, y, look.wobble > 0 ? -9 : 0);
      writeRotors();
      writeLook(LIGHT_STATIC[look.lights]);
      if (trail) {
        trail.clear();
      }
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
      if (trail) {
        trail.resize();
      }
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

      orbit: function (center, radius, opts) {
        var period = (opts && opts.period) || 1.7;
        var direction = opts && opts.clockwise === false ? -1 : 1;
        var omega = 2 * Math.PI / period;
        var stiffness = 150;
        // The spring follower lags a circular target; widen the target circle
        // so the craft itself keeps the requested radius.
        var lead = radius * (1 + omega * omega / stiffness);
        setBehaviour({
          point: function (t) {
            // Start from the point nearest to the bottom-left for a natural take-off arc
            var angle = direction * omega * t + Math.PI * 0.75;
            return { x: center.x + Math.cos(angle) * lead, y: center.y + Math.sin(angle) * lead };
          },
          // Static pose: upper right of the circle
          rest: { x: center.x + radius * 0.707, y: center.y - radius * 0.707 },
          stiffness: stiffness,
          maxSpeed: 1400,
          rotor: 1,
          flying: true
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
        if (px === size) {
          return;
        }
        size = px;
        applySize();
        wake();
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
        if (trail) {
          trail.destroy();
        }
        if (root.parentNode) {
          root.parentNode.removeChild(root);
        }
      }
    };
  }

  Strekoza.Trail = { create: createTrail };
  Strekoza.Drone = { create: createDrone };
})(window);
