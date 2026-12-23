/*
 * Strekoza VPN - the round route instrument of the main screen: a compass bezel,
 * a dotted land map, the great-circle route and the drone that flies it.
 * Plain script (no modules), ES2017 max. Load after core.js and landmap.js.
 *
 * var dial = Strekoza.Instrument.create(node, { button: element })
 *   node            element that the instrument fills with one canvas; the dial is
 *                   the largest circle that fits, in the middle
 *   options.button  round control in the centre; route and map stay clear of it.
 *                   It may live inside node or lie over it.
 *
 * dial.setRoute({ from, to })   places { lat, lon } | null, as Strekoza.Geo gives
 *                               them. Cheap to repeat with the same places.
 * dial.setStatus(status)        the State status of web/app ('connected' ...);
 *                               setup and permission look like disconnected
 * dial.pulse()                  one ping was measured: one pulse to the server and
 *                               back. Ignored unless connected.
 * dial.resize()                 re-measure (also runs by itself when the size of
 *                               node or button changes)
 * dial.destroy()
 *
 * What it shows is true: north is up at the start point, the notch on the bezel is
 * the initial great-circle bearing from start to server (no start, no notch), the
 * map is an azimuthal equidistant projection of real land. Its centre is moved off
 * the route until both ends and the way between them lie around the button; away
 * from the centre north is no longer up by itself, so the map is turned until it is
 * up where the bearing is taken: line, nose of the drone and notch agree.
 *
 * Cost: bezel and map are cached layers, the map is redrawn only while the route
 * changes. A steady picture runs at 30 frames a second, 20 with the drone at rest,
 * none on a hidden page. Under prefers-reduced-motion every state is one still.
 *
 * In Node (unit tests) the file exports its pure geometry.
 */
(function (global) {
  'use strict';

  var RAD = Math.PI / 180;
  var TAU = Math.PI * 2;

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function smooth(t) {
    return t * t * (3 - 2 * t);
  }

  // Shortest signed difference between two angles
  function turnTo(angle, target) {
    var d = (target - angle) % TAU;
    return d > Math.PI ? d - TAU : d < -Math.PI ? d + TAU : d;
  }

  /* ---- Sphere ------------------------------------------------------------------ */

  function vector(place) {
    var lat = place.lat * RAD;
    var lon = place.lon * RAD;
    return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  }

  function placeOf(v) {
    return { lat: Math.atan2(v[2], Math.sqrt(v[0] * v[0] + v[1] * v[1])) / RAD, lon: Math.atan2(v[1], v[0]) / RAD };
  }

  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }

  function mix(a, ka, b, kb) {
    return [a[0] * ka + b[0] * kb, a[1] * ka + b[1] * kb, a[2] * ka + b[2] * kb];
  }

  function norm(v) {
    return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  }

  function unit(v) {
    return mix(v, 1 / norm(v), v, 0);
  }

  // Angle between two unit vectors, exact for small ones too
  function angleBetween(a, b) {
    return Math.atan2(norm(cross(a, b)), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
  }

  // Point at the fraction t of the great circle from a to b
  function along(a, b, t) {
    var angle = angleBetween(a, b);
    if (angle < 1e-9) {
      return a;
    }
    return mix(a, Math.sin((1 - t) * angle) / Math.sin(angle), b, Math.sin(t * angle) / Math.sin(angle));
  }

  // Initial great-circle bearing in radians, clockwise from north
  function bearing(from, to) {
    var a = from.lat * RAD;
    var b = to.lat * RAD;
    var d = (to.lon - from.lon) * RAD;
    var angle = Math.atan2(Math.sin(d) * Math.cos(b), Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(d));
    return (angle + TAU) % TAU;
  }

  /* ---- Azimuthal equidistant projection --------------------------------------------
     A view is { lat, lon, scale, turn }: the centre in degrees, px per radian and the
     turn of the whole map, radians clockwise (0 when missing: north is up at the
     centre). Screen coordinates are px from the centre, y down.                        */

  function project(view, place) {
    var lat0 = view.lat * RAD;
    var lat = place.lat * RAD;
    var d = (place.lon - view.lon) * RAD;
    var east = Math.cos(lat) * Math.sin(d);
    var north = Math.cos(lat0) * Math.sin(lat) - Math.sin(lat0) * Math.cos(lat) * Math.cos(d);
    var side = Math.sqrt(east * east + north * north);
    var angle = Math.atan2(side, Math.sin(lat0) * Math.sin(lat) + Math.cos(lat0) * Math.cos(lat) * Math.cos(d));
    var k = side < 1e-12 ? view.scale : view.scale * angle / side;
    var sin = Math.sin(view.turn || 0);
    var cos = Math.cos(view.turn || 0);
    return { x: (east * cos + north * sin) * k, y: (east * sin - north * cos) * k };
  }

  /* ---- Placing the route around the button -------------------------------------------- */

  // The map never shows less than this many radians around its centre: on the usual
  // dial one dot is then one cell of the land grid, 0.25 degrees
  var CLOSEST = 0.155;
  var LONELY = 0.42;        // ... and this many when only one end is known
  var SAME_PLACE = 0.004;   // 25 km: start and server are the same city

  function bisect(low, high, tooLow) {
    for (var i = 0; i < 48; i++) {
      var middle = (low + high) / 2;
      if (tooLow(middle)) {
        low = middle;
      } else {
        high = middle;
      }
    }
    return (low + high) / 2;
  }

  // ring: { inner, outer, edge } in px. The middle of the route is put on the
  // inner radius and its ends on the outer one: the great circle bends around the
  // projection centre, so everything between lies inside the ring. A short route
  // is not magnified past CLOSEST and floats in the middle of the ring.
  function planView(from, to, ring) {
    var only = from && to ? (angleBetween(vector(from), vector(to)) < SAME_PLACE ? to : null) : from || to;
    var middle = (ring.inner + ring.outer) / 2;
    if (!from && !to) {
      return { lat: 48, lon: 38, scale: ring.edge / 0.7, turn: 0 };
    }
    if (only) {
      var closeUp = ring.edge / LONELY;
      return { lat: only.lat - middle / closeUp / RAD, lon: only.lon, scale: closeUp, turn: 0 };
    }

    var a = vector(from);
    var b = vector(to);
    var half = angleBetween(a, b) / 2;
    var center = unit(mix(a, 1, b, 1));
    var pole = unit(cross(a, b));
    if (pole[2] > 0) {
      pole = mix(pole, -1, pole, 0);   // the centre goes to the south of the route
    }
    function reach(offset) {
      return Math.acos(Math.cos(offset) * Math.cos(half));
    }

    var offset = bisect(1e-6, Math.PI / 2, function (d) {
      return reach(d) / d > ring.outer / ring.inner;
    });
    var scale = ring.inner / offset;
    if (scale > ring.edge / CLOSEST) {
      scale = ring.edge / CLOSEST;
      offset = bisect(1e-6, Math.PI / 2, function (d) {
        return scale * (d + reach(d)) < ring.inner + ring.outer;
      });
    }
    var view = placeOf(mix(center, Math.cos(offset), pole, Math.sin(offset)));
    view.scale = scale;
    view.turn = 0;
    var start = project(view, from);
    var north = project(view, { lat: from.lat + 0.5, lon: from.lon });
    view.turn = -Math.atan2(north.x - start.x, start.y - north.y);
    return view;
  }

  // The route on the screen: { x, y, s } with s = px from the start
  function tracePath(view, from, to, steps) {
    var a = vector(from);
    var b = vector(to);
    var points = [];
    var length = 0;
    for (var i = 0; i <= steps; i++) {
      var p = project(view, placeOf(along(a, b, i / steps)));
      if (i) {
        length += Math.sqrt(Math.pow(p.x - points[i - 1].x, 2) + Math.pow(p.y - points[i - 1].y, 2));
      }
      points.push({ x: p.x, y: p.y, s: length });
    }
    return points;
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { bearing: bearing, project: project, planView: planView, tracePath: tracePath };
  }
  if (!global) {
    return;
  }

  /* ---- Look ------------------------------------------------------------------------------ */

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;

  var WHITE = '244,246,250';
  var BLUE = '41,182,246';
  var BLUE_SOFT = '178,229,255';
  var RED = '255,59,78';
  var MAX_DPR = 4;
  var ROUTE_STEPS = 72;
  var FACE = 'rgba(0,0,0,.5)';
  var NOTCH_GAP = 4.2;    // degrees to each side of the notch without ticks
  var LETTER = 1.9;       // degrees from the middle of a bezel letter to its edge

  // drone-top.webp, nose up; motor centres as fractions of its width and height
  var CRAFT = {
    src: 'art/drone-top.webp',
    ratio: 339 / 420,
    rotor: 0.225,           // propeller radius as a fraction of the width
    motors: [[0.106, 0.1175, 1], [0.8944, 0.1175, -1], [0.106, 0.8836, -1], [0.8944, 0.8836, 1]],
    lamps: [[0.057, 0.092, '41,182,246'], [0.94, 0.09, '41,182,246'], [0.062, 0.916, '255,59,78'], [0.935, 0.916, '255,59,78']]
  };

  // What each state wants. pace: routes per second; patrol: there and back without end;
  // the rest are levels the picture eases to: line drawn, blue and red, lights, rotors.
  var REST = { patrol: false, pace: 0.85, line: 0, ring: 0, blue: 0, red: 0, lamps: 0, rotor: 0 };
  var MODES = {
    disconnected: REST,
    connecting: { patrol: true, pace: 0.42, line: null, ring: 0, blue: 1, red: 0, lamps: 1, rotor: 1 },
    connected: { patrol: true, pace: 0.025, line: 1, ring: 1, blue: 1, red: 0, lamps: 1, rotor: 1 },
    disconnecting: { patrol: false, pace: 0.85, line: 0, ring: 0, blue: 0, red: 0, lamps: 0.6, rotor: 1 },
    error: { patrol: false, pace: 0.85, line: 0, ring: 0, blue: 0, red: 1, lamps: 0.6, rotor: 0 }
  };
  var LEVELS = ['ring', 'blue', 'red', 'lamps', 'rotor'];
  var LEVEL_TIME = { ring: 0.9, blue: 0.35, red: 0.35, lamps: 0.6, rotor: 1.1 };   // seconds from 0 to 1

  var TURN_TIME = 1;        // seconds the map takes to a new route
  var PULSE_TIME = 1.5;     // seconds of one pulse, there and back
  var LINE_TIME = 0.7;      // seconds the line takes to appear or go in full

  // Where the gap beside a notch ends, in degrees. side: 1 clockwise, -1 the other
  // way. A letter or a tick goes as a whole or stays as a whole.
  function gapEnd(notch, side) {
    var past = (notch % 90 + 90) % 90;
    var toLetter = side > 0 ? 90 - past : past;
    var end = notch + side * (toLetter < NOTCH_GAP ?
      Math.max(NOTCH_GAP, toLetter + LETTER) : Math.min(NOTCH_GAP, toLetter - LETTER));
    var tick = Math.round(end / 2) * 2;
    return Math.abs(end - tick) < 0.5 && Math.abs(tick - Math.round(tick / 90) * 90) >= 4 ? tick + side * 0.7 : end;
  }

  function layer(width, height) {
    var canvas = doc.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    return canvas;
  }

  /* ---- Instrument --------------------------------------------------------------------------- */

  function create(node, options) {
    var button = options && options.button;
    var canvas = doc.createElement('canvas');
    canvas.className = 'sz-instrument';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'absolute';
    canvas.style.left = '0';
    canvas.style.top = '0';
    canvas.style.pointerEvents = 'none';
    if (global.getComputedStyle(node).position === 'static') {
      node.style.position = 'relative';
    }
    node.insertBefore(canvas, node.firstChild);
    var ctx = canvas.getContext('2d');

    var dpr = 1;
    var size = null;         // { width, height, button } last measured, null while there is no room
    var u = 1;               // px of the drawing for one px of a 340 px dial
    var radius = 0;          // of the dial
    var hole = 0;            // of the button with its margin
    var ring = null;         // where the route may run, see planView
    var bezelLayer = null;
    var landLayer = null;
    var craft = null;        // sprites { lit, dim, blur, blades }, null until the picture is there

    var picture = new global.Image();
    var route = { from: null, to: null };
    var shown = null;        // what the map shows now: { view, from, to, bearing }
    var flight = null;       // the map on its way to a new route: { before, after, t }
    var path = null;         // see tracePath, null without two different ends

    var status = null;
    var mode = REST;
    var level = { ring: 0, blue: 0, red: 0, lamps: 0, rotor: 0 };
    var line = 0;            // share of the route drawn solid
    var drone = { at: 0, speed: 0, way: 1, yaw: 0, spin: 0, backing: false };
    var pulses = [];         // ages in seconds
    var stopTicker = null;
    var wait = 0;            // seconds since the last painted frame

    /* ---- Cached layers -------------------------------------------------------------- */

    function drawBezel() {
      bezelLayer = layer(size.width * dpr, size.height * dpr);
      var c = bezelLayer.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, size.width / 2 * dpr, size.height / 2 * dpr);

      // The face: takes the backdrop down so that dots and hairlines stay crisp
      c.fillStyle = FACE;
      c.beginPath();
      c.arc(0, 0, radius, 0, TAU);
      c.fill();

      c.lineWidth = 1 * u;
      c.strokeStyle = 'rgba(' + WHITE + ',.26)';
      c.beginPath();
      c.arc(0, 0, radius - u, 0, TAU);
      c.stroke();
      c.strokeStyle = 'rgba(' + WHITE + ',.13)';
      c.beginPath();
      c.arc(0, 0, radius - 21 * u, 0, TAU);
      c.stroke();
      c.beginPath();
      c.arc(0, 0, hole, 0, TAU);
      c.stroke();

      // One tick every 2 degrees, longer at 10, longest at 30; the four letters
      // take the place of their ticks
      [[2, 4, 0.24, 0.8], [10, 7, 0.42, 0.9], [30, 10, 0.7, 1.1]].forEach(function (kind, index, kinds) {
        c.strokeStyle = 'rgba(' + WHITE + ',' + kind[2] + ')';
        c.lineWidth = kind[3] * u;
        c.beginPath();
        for (var angle = 0; angle < 360; angle += kind[0]) {
          var longer = kinds[index + 1];
          var toLetter = Math.min(angle % 90, 90 - angle % 90);
          if ((longer && angle % longer[0] === 0) || toLetter < 4) {
            continue;
          }
          var x = Math.sin(angle * RAD);
          var y = -Math.cos(angle * RAD);
          c.moveTo(x * (radius - 5 * u), y * (radius - 5 * u));
          c.lineTo(x * (radius - (5 + kind[1]) * u), y * (radius - (5 + kind[1]) * u));
        }
        c.stroke();
      });

      c.fillStyle = 'rgba(' + WHITE + ',.62)';
      c.font = '600 ' + 10 * u + 'px Tektur, sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'alphabetic';
      ['С', 'В', 'Ю', 'З'].forEach(function (letter, index) {
        var angle = index * 90 * RAD;
        c.fillText(letter, Math.sin(angle) * (radius - 11 * u), -Math.cos(angle) * (radius - 11 * u) + 3.5 * u);
      });
    }

    // Land as round dots on a square grid fixed to the screen. A row of dots is one
    // rectangle filled with a one-dot pattern, which keeps a whole map near 200 fills.
    var grid = null;         // { step, half, cells: 3 numbers a cell (distance, right, up), ink }

    function prepareLand() {
      var step = Math.max(3, Math.round(4 * u * dpr));      // device px, whole
      var tile = layer(step, step);
      var c = tile.getContext('2d');
      c.fillStyle = 'rgb(' + WHITE + ')';
      c.beginPath();
      c.arc(step / 2, step / 2, step * 0.2, 0, TAU);
      c.fill();
      landLayer = layer(size.width * dpr, size.height * dpr);
      var edge = ring.edge * dpr;
      var clear = (hole + 3 * u) * dpr;
      var half = Math.ceil(edge / step);
      var cells = new Float32Array(4 * half * half * 3);
      for (var row = 0; row < 2 * half; row++) {
        for (var column = 0; column < 2 * half; column++) {
          var x = (column - half + 0.5) * step;
          var y = (row - half + 0.5) * step;
          var r = Math.sqrt(x * x + y * y);
          var i = (row * 2 * half + column) * 3;
          cells[i] = r <= edge && r >= clear ? r / dpr : -1;
          cells[i + 1] = x / r;
          cells[i + 2] = -y / r;
        }
      }
      grid = { step: step, half: half, cells: cells, ink: ctx.createPattern(tile, 'repeat') };
    }

    // Fills the land of the view shown now on any canvas of the instrument's size
    function fillLand(c) {
      var step = grid.step;
      var side = 2 * grid.half;
      var cells = grid.cells;
      var isLand = Strekoza.LandMap.isLand;
      var view = shown.view;
      var sin0 = Math.sin(view.lat * RAD);
      var cos0 = Math.cos(view.lat * RAD);
      var turnSin = Math.sin(view.turn);
      var turnCos = Math.cos(view.turn);

      c.setTransform(1, 0, 0, 1, Math.round(canvas.width / 2) - grid.half * step, Math.round(canvas.height / 2) - grid.half * step);
      c.fillStyle = grid.ink;
      for (var row = 0; row < side; row++) {
        var start = -1;
        for (var column = 0; column <= side; column++) {
          var i = (row * side + column) * 3;
          var land = false;
          if (column < side && cells[i] >= 0) {
            var angle = cells[i] / view.scale;
            if (angle < Math.PI) {
              var sin = Math.sin(angle);
              var cos = Math.cos(angle);
              var east = cells[i + 1] * turnCos - cells[i + 2] * turnSin;
              var north = cells[i + 1] * turnSin + cells[i + 2] * turnCos;
              land = isLand(
                Math.asin(clamp(cos * sin0 + north * sin * cos0, -1, 1)) / RAD,
                view.lon + Math.atan2(east * sin, cos0 * cos - sin0 * sin * north) / RAD
              );
            }
          }
          if (land && start < 0) {
            start = column;
          } else if (!land && start >= 0) {
            c.fillRect(start * step, row * step, (column - start) * step, step);
            start = -1;
          }
        }
      }
      c.setTransform(1, 0, 0, 1, 0, 0);
    }

    // The craft is painted once at twice its size on the screen: turning it then
    // costs one draw and stays sharp
    function prepareCraft() {
      if (!picture.naturalWidth || !size) {
        return;
      }
      var width = Math.round(craftWidth() * dpr * 2);
      var height = Math.round(width * CRAFT.ratio);
      function sprite(shade) {
        var out = layer(width, height);
        var c = out.getContext('2d');
        c.imageSmoothingQuality = 'high';
        c.drawImage(picture, 0, 0, width, height);
        if (shade) {
          c.globalCompositeOperation = 'source-atop';
          c.fillStyle = 'rgba(0,0,0,' + shade + ')';
          c.fillRect(0, 0, width, height);
        }
        return out;
      }
      craft = { lit: sprite(0), dim: sprite(0.42), blur: rotorSprite(true), blades: rotorSprite(false) };
    }

    // Two blades seen from above, either smeared by speed or standing still
    function rotorSprite(fast) {
      var r = CRAFT.rotor * craftWidth() * dpr * 2;
      var out = layer(r * 2, r * 2);
      var c = out.getContext('2d');
      c.translate(r, r);
      var ink = c.createRadialGradient(0, 0, 0, 0, 0, r);
      ink.addColorStop(0, 'rgba(214,226,240,.25)');
      ink.addColorStop(0.35, 'rgba(214,226,240,.4)');
      ink.addColorStop(1, 'rgba(226,236,247,1)');
      c.fillStyle = ink;
      for (var half = 0; half < 2; half++) {
        c.rotate(Math.PI);
        if (!fast) {
          c.globalAlpha = 0.8;
          c.beginPath();
          c.moveTo(0, -r * 0.03);
          c.quadraticCurveTo(r * 0.35, -r * 0.2, r * 0.97, -r * 0.06);
          c.quadraticCurveTo(r * 0.6, r * 0.09, 0, r * 0.05);
          c.fill();
          continue;
        }
        // The smear is soft at its edges: wedges of 3 degrees under a bell curve
        for (var angle = -42; angle < 42; angle += 3) {
          c.globalAlpha = 0.17 * (1 + Math.cos(angle / 42 * Math.PI));
          c.beginPath();
          c.moveTo(0, 0);
          c.arc(0, 0, r, angle * RAD, (angle + 3) * RAD);
          c.fill();
        }
      }
      c.globalAlpha = 1;
      c.fillStyle = 'rgba(214,226,240,' + (fast ? 0.07 : 0.03) + ')';
      c.beginPath();
      c.arc(0, 0, r, 0, TAU);
      c.fill();
      c.lineWidth = 0.6 * u * dpr * 2;
      c.strokeStyle = 'rgba(214,226,240,' + (fast ? 0.2 : 0.1) + ')';
      c.beginPath();
      c.arc(0, 0, r - c.lineWidth / 2, 0, TAU);
      c.stroke();
      return out;
    }

    // The body; with the propellers the craft is 42 u from tip to tip
    function craftWidth() {
      return 34 * u;
    }

    /* ---- Measuring and routing ---------------------------------------------------------- */

    function measure() {
      var width = node.clientWidth;
      var height = node.clientHeight;
      if (!width || !height) {
        size = null;
        return;
      }
      dpr = Math.min(global.devicePixelRatio || 1, MAX_DPR);
      size = { width: width, height: height, button: button ? Math.max(button.offsetWidth, button.offsetHeight) : 0 };
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      // Exactly the drawn pixels: a stretched canvas would blur every hairline
      canvas.style.width = canvas.width / dpr + 'px';
      canvas.style.height = canvas.height / dpr + 'px';

      radius = Math.min(width, height) / 2;
      u = clamp(radius / 170, 0.7, 1.7);
      hole = size.button / 2 + 7 * u;
      var edge = radius - 25 * u;
      var outer = edge - 23 * u;
      ring = { inner: Math.min(hole + 24 * u, outer * 0.86), outer: outer, edge: edge };
      drawBezel();
      prepareLand();
      prepareCraft();
    }

    function apart(from, to) {
      return !!from && !!to && angleBetween(vector(from), vector(to)) >= SAME_PLACE;
    }

    function plan() {
      return {
        view: planView(route.from, route.to, ring),
        from: route.from,
        to: route.to,
        bearing: apart(route.from, route.to) ? bearing(route.from, route.to) : null
      };
    }

    // Between two routes: the centre and the server move along great circles, the
    // scale by its logarithm, the map and the notch by the shorter way round
    function between(before, after, t) {
      var center = placeOf(along(vector(before.view), vector(after.view), t));
      return {
        view: {
          lat: center.lat,
          lon: center.lon,
          scale: before.view.scale * Math.pow(after.view.scale / before.view.scale, t),
          turn: before.view.turn + turnTo(before.view.turn, after.view.turn) * t
        },
        from: before.from && after.from ? placeOf(along(vector(before.from), vector(after.from), t)) : after.from,
        to: before.to && after.to ? placeOf(along(vector(before.to), vector(after.to), t)) : after.to,
        bearing: before.bearing !== null && after.bearing !== null ? before.bearing + turnTo(before.bearing, after.bearing) * t : after.bearing
      };
    }

    function show(next) {
      shown = next;
      path = apart(next.from, next.to) ? tracePath(next.view, next.from, next.to, ROUTE_STEPS) : null;
      if (!flight) {
        // On its way the map is drawn straight to the screen, see paint()
        var c = landLayer.getContext('2d');
        c.clearRect(0, 0, landLayer.width, landLayer.height);
        fillLand(c);
      }
    }

    /* ---- Along the route ------------------------------------------------------------------ */

    function routeLength() {
      return path[path.length - 1].s;
    }

    function pointAt(share) {
      var s = clamp(share, 0, 1) * routeLength();
      var i = clamp(Math.floor(share * ROUTE_STEPS), 0, ROUTE_STEPS - 1);
      while (i > 0 && path[i].s > s) { i--; }
      while (i < ROUTE_STEPS - 1 && path[i + 1].s < s) { i++; }
      var a = path[i];
      var b = path[i + 1];
      var t = (s - a.s) / ((b.s - a.s) || 1);
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, angle: Math.atan2(b.x - a.x, a.y - b.y) };
    }

    function strokeRoute(from, to) {
      var steps = Math.max(1, Math.ceil((to - from) * ROUTE_STEPS));
      ctx.beginPath();
      for (var i = 0; i <= steps; i++) {
        var p = pointAt(from + (to - from) * i / steps);
        if (i) {
          ctx.lineTo(p.x, p.y);
        } else {
          ctx.moveTo(p.x, p.y);
        }
      }
      ctx.stroke();
    }

    /* ---- Painting ---------------------------------------------------------------------------- */

    function dot(p, r, fill, stroke, width) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, TAU);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = width;
        ctx.stroke();
      }
    }

    // White at rest, blue and red laid over it as their levels rise
    function inks(white, draw) {
      if (level.blue < 1 && level.red < 1) {
        draw('rgba(' + WHITE + ',' + white * (1 - Math.max(level.blue, level.red)) + ')');
      }
      if (level.blue > 0) {
        draw('rgba(' + BLUE + ',' + level.blue * (1 - level.red) + ')');
      }
      if (level.red > 0) {
        draw('rgba(' + RED + ',' + level.red + ')');
      }
    }

    function paintBezelMarks() {
      var up = -Math.PI / 2;
      var from = shown.bearing === null ? 0 : shown.bearing;
      if (level.ring > 0) {
        // Closes from the notch both ways round
        var reach = Math.PI * smooth(level.ring);
        ctx.strokeStyle = 'rgb(' + BLUE + ')';
        ctx.lineWidth = 1.25 * u;
        ctx.beginPath();
        ctx.arc(0, 0, radius - u, up + from - reach, up + from + reach);
        ctx.stroke();
      }
      if (level.red > 0) {
        ctx.strokeStyle = 'rgba(' + RED + ',' + level.red + ')';
        ctx.lineWidth = 1.25 * u;
        ctx.beginPath();
        ctx.arc(0, 0, radius - u, 0, TAU);
        ctx.stroke();
      }
      if (shown.bearing === null) {
        return;
      }
      var x = Math.sin(from);
      var y = -Math.cos(from);
      ctx.lineCap = 'butt';
      // The notch stands alone in a gap of the scale: the face without its marks
      ctx.lineWidth = 16 * u;
      ctx.strokeStyle = '#000';
      ctx.beginPath();
      ctx.arc(0, 0, radius - 11 * u, up + gapEnd(from / RAD, -1) * RAD, up + gapEnd(from / RAD, 1) * RAD);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.stroke();
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = FACE;
      ctx.stroke();
      ctx.lineWidth = 3 * u;
      inks(0.95, function (color) {
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.moveTo(x * (radius - u), y * (radius - u));
        ctx.lineTo(x * (radius - 17 * u), y * (radius - 17 * u));
        ctx.stroke();
      });
    }

    function paintRoute() {
      if (path) {
        ctx.lineCap = 'butt';
        ctx.lineWidth = 1.25 * u;
        ctx.setLineDash([2.5 * u, 4 * u]);
        ctx.lineDashOffset = line * routeLength();   // the dashes stand still while the line grows
        ctx.strokeStyle = 'rgba(' + WHITE + ',' + 0.5 * (1 - level.red) + ')';
        strokeRoute(line, 1);
        if (level.red > 0) {
          ctx.strokeStyle = 'rgba(' + RED + ',' + level.red + ')';
          strokeRoute(line, 1);
        }
        ctx.setLineDash([]);
        if (line > 0.002) {
          ctx.lineCap = 'round';
          ctx.lineWidth = 1.75 * u;
          ctx.strokeStyle = 'rgba(' + BLUE + ',' + (1 - level.red) + ')';
          strokeRoute(0, line);
          if (level.red > 0) {
            ctx.strokeStyle = 'rgba(' + RED + ',' + level.red + ')';
            strokeRoute(0, line);
          }
        }
      }
    }

    function paintEnds() {
      if (shown.from) {
        dot(project(shown.view, shown.from), 3.25 * u, '#000', 'rgba(' + WHITE + ',.9)', 1.5 * u);
      }
      if (shown.to) {
        var server = project(shown.view, shown.to);
        dot(server, 7 * u, '#000');
        inks(0.9, function (color) {
          dot(server, 6.5 * u, null, color, 1 * u);
          dot(server, 3 * u, color);
        });
      }
    }

    function paintPulses() {
      if (!path) {
        // No way to run along: the ring around the server alone
        pulses.forEach(function (age) {
          var t = age / PULSE_TIME;
          if (shown.to) {
            dot(project(shown.view, shown.to), (27 + 13 * t) * u, null, 'rgba(' + BLUE + ',' + (1 - t) * 0.8 + ')', 1.25 * u);
          }
        });
        return;
      }
      var tail = Math.min(0.3, 30 * u / routeLength());
      pulses.forEach(function (age) {
        var t = age / PULSE_TIME * 2;                     // 0..1 there, 1..2 back
        var out = t < 1;
        var head = smooth(out ? t : 2 - t);
        var fade = Math.min(1, t * 6, (2 - t) * 6);
        ctx.lineCap = 'round';
        for (var i = 0; i < 6; i++) {
          var near = head + (out ? -1 : 1) * tail * i / 6;
          var far = head + (out ? -1 : 1) * tail * (i + 1) / 6;
          ctx.lineWidth = (3 - i * 0.32) * u;
          ctx.strokeStyle = 'rgba(' + BLUE_SOFT + ',' + fade * Math.pow(1 - i / 6, 1.6) + ')';
          strokeRoute(clamp(Math.min(near, far), 0, 1), clamp(Math.max(near, far), 0, 1));
        }
        // Each end answers with one ring when the pulse reaches it
        var hit = out ? 0 : clamp((t - 1) / 0.6, 0, 1);
        if (hit > 0 && hit < 1) {
          dot(pointAt(1), (6.5 + 9 * hit) * u, null, 'rgba(' + BLUE + ',' + (1 - hit) * 0.8 + ')', 1.25 * u);
        }
      });
    }

    function paintRotor(x, y, r, angle) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.globalAlpha = level.rotor;
      ctx.drawImage(craft.blur, -r, -r, r * 2, r * 2);
      ctx.globalAlpha = 1 - level.rotor;
      ctx.drawImage(craft.blades, -r, -r, r * 2, r * 2);
      ctx.restore();
    }

    // Where the craft is, null when there is nothing to draw
    function craftPoint() {
      if (!craft) {
        return null;
      }
      if (path) {
        return pointAt(drone.at);
      }
      // Without a start it is seen only where it is known to be: at the server
      var place = shown.from || (level.ring > 0 ? shown.to : null);
      return place ? project(shown.view, place) : null;
    }

    // A soft dark patch parts the craft from the line and the dots under it
    function paintShade(p) {
      var width = craftWidth();
      var shade = ctx.createRadialGradient(p.x, p.y, width * 0.32, p.x, p.y, width * 0.78);
      shade.addColorStop(0, 'rgba(0,0,0,.85)');
      shade.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = shade;
      ctx.fillRect(p.x - width, p.y - width, width * 2, width * 2);
    }

    function paintDrone(p) {
      var width = craftWidth();
      var height = width * CRAFT.ratio;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(drone.yaw);
      ctx.drawImage(craft.dim, -width / 2, -height / 2, width, height);
      if (level.lamps > 0) {
        ctx.globalAlpha = level.lamps;
        ctx.drawImage(craft.lit, -width / 2, -height / 2, width, height);
        ctx.globalAlpha = 1;
        // The painted lights are a pixel wide at this size and need help
        CRAFT.lamps.forEach(function (lamp) {
          var x = (lamp[0] - 0.5) * width;
          var y = (lamp[1] - 0.5) * height;
          var glow = ctx.createRadialGradient(x, y, 0, x, y, 5 * u);
          glow.addColorStop(0, 'rgba(' + lamp[2] + ',' + level.lamps + ')');
          glow.addColorStop(0.22, 'rgba(' + lamp[2] + ',' + 0.75 * level.lamps + ')');
          glow.addColorStop(0.4, 'rgba(' + lamp[2] + ',' + 0.2 * level.lamps + ')');
          glow.addColorStop(1, 'rgba(' + lamp[2] + ',0)');
          ctx.fillStyle = glow;
          ctx.fillRect(x - 5 * u, y - 5 * u, 10 * u, 10 * u);
        });
      }
      CRAFT.motors.forEach(function (motor, index) {
        paintRotor((motor[0] - 0.5) * width, (motor[1] - 0.5) * height, CRAFT.rotor * width, motor[2] * drone.spin + index * 0.9);
      });
      ctx.restore();
    }

    function paint() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bezelLayer, 0, 0);
      ctx.globalAlpha = 0.25;
      if (flight) {
        fillLand(ctx);
      } else {
        ctx.drawImage(landLayer, 0, 0);
      }
      ctx.globalAlpha = 1;
      ctx.setTransform(dpr, 0, 0, dpr, size.width / 2 * dpr, size.height / 2 * dpr);
      paintBezelMarks();
      paintRoute();
      paintPulses();
      var p = craftPoint();
      if (p) {
        paintShade(p);
      }
      paintEnds();
      if (p) {
        paintDrone(p);
      }
    }

    /* ---- Motion ----------------------------------------------------------------------------------- */

    function heading() {
      if (!path) {
        return 0;
      }
      return pointAt(drone.at).angle + (drone.way < 0 && !drone.backing ? Math.PI : 0);
    }

    function goal() {
      return drone.way > 0 && mode.patrol ? 1 : 0;
    }

    // Moves the craft; true while it has somewhere to go
    function fly(dt) {
      if (!path) {
        drone.at = 0;
        drone.yaw += turnTo(drone.yaw, 0) * Math.min(1, dt * 4);
        return mode.patrol;
      }
      if (!mode.patrol) {
        drone.way = drone.at > 0 ? -1 : 1;
      }
      var left = Math.abs(goal() - drone.at);
      var off = turnTo(drone.yaw, heading());
      drone.yaw += off * Math.min(1, dt * 4.5);
      // It turns before it flies and brakes before it arrives
      var wanted = left < 0.002 ? 0 : mode.pace * clamp(1 - Math.abs(off) / 0.7, 0, 1) * Math.min(1, 0.08 + left / 0.16);
      drone.speed += (wanted - drone.speed) * Math.min(1, dt * 5);
      drone.at = clamp(drone.at + drone.way * drone.speed * dt, 0, 1);
      if (Math.abs(goal() - drone.at) < 0.002) {
        drone.at = goal();
        drone.speed = 0;
        drone.way = drone.at > 0 ? -1 : 1;
      }
      return mode.patrol || drone.at > 0 || Math.abs(off) > 0.01;
    }

    // One step of everything that moves; true while the picture is on its way
    // to another one (as opposed to a steady cruise)
    function advance(dt) {
      var busy = false;
      if (flight) {
        var way = flight;
        way.t = Math.min(1, way.t + dt / TURN_TIME);
        flight = way.t < 1 ? way : null;
        show(flight ? between(way.before, way.after, smooth(way.t)) : way.after);
        busy = true;
      }
      LEVELS.forEach(function (key) {
        var step = dt / LEVEL_TIME[key];
        var rest = mode[key] - level[key];
        level[key] = Math.abs(rest) <= step ? mode[key] : level[key] + (rest > 0 ? step : -step);
        busy = busy || rest !== 0;
      });
      var flying = fly(dt);
      busy = busy || (flying && mode !== MODES.connected);

      // While connecting the line ends at the craft; else it runs to its goal
      var end = mode.line === null ? drone.at : mode.line;
      var reach = dt / LINE_TIME;
      busy = busy || line !== end;
      line = Math.abs(end - line) <= reach ? end : line + (end > line ? reach : -reach);

      pulses = pulses.map(function (age) { return age + dt; }).filter(function (age) { return age < PULSE_TIME; });
      drone.spin = (drone.spin + dt * TAU * (0.22 + 1.9 * level.rotor)) % TAU;
      return busy || pulses.length > 0;
    }

    var busy = true;

    function tick(dt) {
      wait += dt;
      var pause = busy ? 0 : mode.patrol ? 1 / 30 : 1 / 20;
      if (wait < pause - 0.004) {
        return;
      }
      busy = advance(Math.min(wait, 0.06));
      wait = 0;
      paint();
    }

    // Jumps to the end of every movement: first picture, resize, reduced motion
    function settle() {
      flight = null;
      show(plan());
      LEVELS.forEach(function (key) {
        level[key] = mode[key];
      });
      if (Strekoza.Motion.reduced || !mode.patrol) {
        drone.at = mode.patrol && path ? 0.5 : 0;
        drone.way = 1;
        drone.speed = 0;
      }
      drone.yaw = heading();
      line = mode.line === null ? drone.at : mode.line;
      pulses = [];
    }

    // Starts or stops the frames, whichever the situation asks for
    function wake() {
      var moving = size && !Strekoza.Motion.reduced;
      busy = true;
      if (moving && !stopTicker) {
        stopTicker = Strekoza.Ticker.add(tick);
      } else if (!moving && stopTicker) {
        stopTicker();
        stopTicker = null;
      }
    }

    function refresh(jump) {
      if (size && (jump || Strekoza.Motion.reduced)) {
        settle();
        paint();
      }
      wake();
    }

    /* ---- Outside events --------------------------------------------------------------------------- */

    function resize() {
      var width = node.clientWidth;
      var height = node.clientHeight;
      if (size && size.width === width && size.height === height && dpr === Math.min(global.devicePixelRatio || 1, MAX_DPR) &&
          (!button || size.button === Math.max(button.offsetWidth, button.offsetHeight))) {
        return;
      }
      measure();
      refresh(true);
    }

    var watcher = null;
    if (global.ResizeObserver) {
      watcher = new global.ResizeObserver(resize);
      watcher.observe(node);
      if (button) {
        watcher.observe(button);
      }
    }
    global.addEventListener('resize', resize);

    var offMotion = Strekoza.Motion.onChange(function () {
      refresh(true);
    });

    picture.onload = function () {
      prepareCraft();
      if (size) {
        paint();
      }
    };
    picture.src = Strekoza.asset(CRAFT.src);

    // The letters of the bezel wait for their font
    if (doc.fonts && doc.fonts.load) {
      doc.fonts.load('600 10px Tektur', 'СВЮЗ').then(function () {
        if (size) {
          drawBezel();
          paint();
        }
      }, function () { /* the system font stays */ });
    }

    resize();

    function samePlace(a, b) {
      return a === b || (!!a && !!b && a.lat === b.lat && a.lon === b.lon);
    }

    return {
      element: canvas,
      setRoute: function (next) {
        var from = (next && next.from) || null;
        var to = (next && next.to) || null;
        if (samePlace(from, route.from) && samePlace(to, route.to)) {
          return;
        }
        var first = !route.from && !route.to;
        route = { from: from, to: to };
        if (!size) {
          return;
        }
        if (first) {
          refresh(true);
          return;
        }
        flight = { before: shown, after: plan(), t: 0 };
        refresh(false);
      },
      setStatus: function (next) {
        if (next === status) {
          return;
        }
        var first = status === null;
        status = next;
        mode = MODES[next] || REST;
        if (mode !== MODES.connected) {
          pulses = [];
        }
        // Barely off the start it backs up instead of turning round for the way home
        drone.backing = !mode.patrol && drone.at < 0.15;
        refresh(first);
      },
      pulse: function () {
        if (mode === MODES.connected && !Strekoza.Motion.reduced && size && !doc.hidden && pulses.length < 2) {
          pulses.push(0);
          busy = true;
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

  Strekoza.Instrument = { create: create };
})(typeof window === 'undefined' ? null : window);
