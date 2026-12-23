/*
 * Strekoza VPN - the flag behind the headline: silk in the wind over the whole upper part
 * of the screen, like a film that never ends. How hard it blows and how bright it is follow
 * the state of the connection. WebGL on a canvas of its own. Plain script, ES2017 max.
 * Load after core.js and before scene.js. The picture comes from img/banner.js (see
 * .github/scripts/banner-picture.js); its field is black and goes on beyond its edges.
 * Without WebGL there is no flag.
 *
 * var banner = Strekoza.Banner.create(container)   -> null when it cannot be drawn
 * banner.place({ width, height, fade, side, x, y, size })   CSS px. width, height: the
 *                              cloth from the upper left corner of the container; fade,
 *                              side: how far from its lower and right edge it dissolves
 *                              (side 0: the cloth ends outside the screen); x, y: middle
 *                              of the picture; size: height of the picture, 0 hides all
 * banner.setMood(name)         'standby' | 'active' | 'calm' | 'alert'
 * banner.gust(power)           one blow of wind, 0..1
 * banner.spare(on)             a slow phone: fewer pixels, fewer pictures
 */
(function (global) {
  'use strict';

  // wind: how hard it blows; lit: brightness; blue, red: the light that falls on the cloth
  var MOODS = {
    standby: { wind: 0.8, lit: 0.95, blue: 0.8, red: 1 },
    active: { wind: 1.25, lit: 1.12, blue: 1.2, red: 1.2 },
    calm: { wind: 1, lit: 1.12, blue: 1.25, red: 0.8 },
    alert: { wind: 0.6, lit: 0.85, blue: 0.1, red: 1.35 }
  };
  var LEVELS = Object.keys(MOODS.standby);
  var OPEN = 0.9;                // s to appear
  var MAX_RATIO = 2;             // silk has no hard edges: more pixels cannot be seen

  var Strekoza = global.Strekoza;
  var doc = global.document;

  // Lengths are in heights of the picture, y down, z towards the eye. The waves and their
  // slope are found at the corners of the mesh: there are far fewer of them than pixels.
  var VERTEX = [
    'precision highp float;',
    'attribute vec2 at;',        // 0..1 over the cloth
    'uniform vec4 uBox;',        // size of the canvas; middle of the picture in it
    'uniform vec2 uWind;',       // strength, phase
    'varying vec2 vPicture;varying vec2 vAt;varying vec3 vFold;',
    'vec3 fold;',                // slope x, slope y, z
    'void wave(vec2 p,float h,vec2 k,float w,float o){',
    ' float a=dot(k,p)-w*uWind.y+o;h*=uWind.x;fold+=vec3(k*h*cos(a),h*sin(a));}',
    'void main(){',
    // Wider than the canvas, so that no wave uncovers its edge
    ' vec2 p=(at-.5)*(uBox.xy+.7)+uBox.xy*.5-uBox.zw;',
    ' fold=vec3(0.);',
    ' wave(p,.150,vec2(4.3,.9),1.,0.);',
    ' wave(p,.062,vec2(7.9,-1.5),1.42,1.);',
    ' wave(p,.040,vec2(2.1,4.2),.61,2.);',
    ' wave(p,.016,vec2(15.,2.6),2.1,0.);',
    // Seen a little from the side and from above, so that the picture sways with the folds
    ' vec2 q=(p+fold.z*vec2(.36,.24)+uBox.zw)/uBox.xy;',
    ' vPicture=p*vec2(.66667,1.)+.5;vAt=q;vFold=fold;',
    ' gl_Position=vec4(q.x*2.-1.,1.-q.y*2.,0.,1.);',
    '}'
  ].join('\n');

  var FRAGMENT = [
    'precision highp float;',
    'varying vec2 vPicture;varying vec2 vAt;varying vec3 vFold;',
    'uniform sampler2D uPicture;',
    'uniform vec4 uLight;',      // brightness, blue, red, how far it has appeared
    'uniform vec2 uFade;',       // parts of the height and the width in which it dissolves
    'const vec3 BLUE=vec3(.10,.55,1.);const vec3 RED=vec3(1.,.13,.2);',
    'void main(){',
    ' vec3 n=normalize(vec3(-vFold.xy,.62));',
    ' vec3 ink=texture2D(uPicture,vPicture).rgb;',
    ' float day=clamp(dot(n,vec3(-.446,-.546,.709)),0.,1.);',
    ' float deep=clamp(.74+vFold.z*2.1,.35,1.25);',
    // Satin: one broad sheen and one narrow light on the back of a fold
    ' float sheen=day*day;sheen*=sheen*day;',
    ' float glint=pow(clamp(dot(n,vec3(-.622,-.301,.723)),0.,1.),46.);',
    ' vec3 cloth=vec3(.052,.060,.082)*(.35+1.4*day*day)+vec3(.072,.088,.121)*sheen;',
    ' vec3 col=cloth*deep+ink*(.50+.95*day)*max(deep,.55);',
    ' col+=(vec3(.13,.155,.19)+ink*.7)*glint;',
    // The ring below is a lamp: blue from the left, red from the right
    ' float low=.30+.70*vAt.y;',
    ' col+=BLUE*uLight.y*pow(clamp(-n.x*.9+n.y*.35,0.,1.),1.6)*low*(.42+ink*.5);',
    ' col+=RED*uLight.z*pow(clamp(n.x*.9+n.y*.35,0.,1.),1.6)*low*(.38+ink*.5);',
    ' float a=smoothstep(0.,uFade.x,1.-vAt.y);',
    ' if(uFade.y>0.)a*=smoothstep(0.,uFade.y,1.-vAt.x);',
    ' a*=uLight.w;',
    ' gl_FragColor=vec4(min(col*uLight.x,1.)*a,a);',
    '}'
  ].join('\n');

  var COLUMNS = 72;
  var ROWS = 30;

  function mesh() {
    var points = [];
    for (var x = 0; x < COLUMNS; x++) {
      for (var y = 0; y < ROWS; y++) {
        var l = x / COLUMNS, r = (x + 1) / COLUMNS, t = y / ROWS, b = (y + 1) / ROWS;
        points.push(l, t, r, t, l, b, l, b, r, t, r, b);
      }
    }
    return new Float32Array(points);
  }

  function build(gl) {
    var program = gl.createProgram();
    [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]].forEach(function (part) {
      var shader = gl.createShader(part[0]);
      gl.shaderSource(shader, part[1]);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    });
    gl.bindAttribLocation(program, 0, 'at');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      return null;
    }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, mesh(), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    var spots = {};
    ['uBox', 'uWind', 'uLight', 'uFade'].forEach(function (name) {
      spots[name] = gl.getUniformLocation(program, name);
    });
    return spots;
  }

  // The picture on a sheet that is a power of two, so that it can be shown small; the
  // frame around it stays black: it is what the cloth repeats beyond the picture.
  function sheetOf(picture) {
    var sheet = doc.createElement('canvas');
    sheet.width = 1024;
    sheet.height = 1024;
    var pen = sheet.getContext('2d');
    pen.fillStyle = '#000';
    pen.fillRect(0, 0, 1024, 1024);
    pen.drawImage(picture, 16, 16, 992, 992);
    pen.lineWidth = 40;
    pen.strokeRect(0, 0, 1024, 1024);
    return sheet;
  }

  function load(gl, sheet) {
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, sheet);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    var sharp = gl.getExtension('EXT_texture_filter_anisotropic');
    if (sharp) {
      gl.texParameterf(gl.TEXTURE_2D, sharp.TEXTURE_MAX_ANISOTROPY_EXT, 4);
    }
  }

  function decodePicture() {
    var data = Strekoza.BannerPicture;
    if (!data || !global.createImageBitmap) {
      return Promise.reject(new Error('no picture'));
    }
    var text = global.atob(data.base64);
    var bytes = new Uint8Array(text.length);
    for (var i = 0; i < text.length; i++) {
      bytes[i] = text.charCodeAt(i);
    }
    return global.createImageBitmap(new Blob([bytes], { type: data.type }));
  }

  function create(container) {
    var canvas = doc.createElement('canvas');
    canvas.className = 'banner';
    canvas.setAttribute('aria-hidden', 'true');
    var gl = canvas.getContext('webgl', { alpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
    var spots = gl && build(gl);
    if (!spots) {
      return null;
    }
    canvas.hidden = true;
    container.appendChild(canvas);

    var sheet = null;
    var level = Object.assign({}, MOODS.standby);
    var mood = MOODS.standby;
    var box = null;              // what place() was told
    var ratio = 1;
    var phase = 1.9;
    var open = 0;
    var gust = 0;
    var swell = 0;               // the gust as the cloth feels it: it needs a moment
    var owed = 0;
    var sparing = false;
    var lost = false;
    var stop = null;

    function paint() {
      if (!sheet || !box || lost) {
        return;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform4f(spots.uBox, box.width / box.size, box.height / box.size, box.x / box.size, box.y / box.size);
      gl.uniform2f(spots.uWind, level.wind + swell * 0.25, phase);
      gl.uniform4f(spots.uLight, level.lit, level.blue, level.red, open * open * (3 - 2 * open));
      gl.uniform2f(spots.uFade, box.fade / box.height, box.side / box.width);
      gl.drawArrays(gl.TRIANGLES, 0, COLUMNS * ROWS * 6);
    }

    function tick(dt) {
      owed += dt;
      if (owed < (sparing ? 0.031 : 0.0145)) {   // 60 a second are enough on a screen of 144
        return;
      }
      var step = owed;
      owed = 0;
      LEVELS.forEach(function (key) {
        level[key] += (mood[key] - level[key]) * Math.min(1, step * 1.2);
      });
      gust *= Math.exp(-step * 0.9);
      phase += step * (0.32 + 0.36 * level.wind + 0.2 * swell);   // slow motion: a fold passes in nine seconds
      swell += (gust - swell) * Math.min(1, step * 2);
      open = Math.min(1, open + step / OPEN);
      paint();
    }

    function refresh() {
      canvas.hidden = !sheet || !box || lost;
      var moves = !canvas.hidden && !Strekoza.Motion.reduced;
      if (moves && !stop) {
        owed = 0;
        stop = Strekoza.Ticker.add(tick);
      } else if (!moves && stop) {
        stop();
        stop = null;
      }
      if (!moves) {
        Object.assign(level, mood);
        gust = 0;
        swell = 0;
        open = 1;
      }
      paint();
    }

    function measure() {
      ratio = Math.min(sparing ? 1 : MAX_RATIO, global.devicePixelRatio || 1);
      var width = Math.round(box.width * ratio);
      var height = Math.round(box.height * ratio);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        canvas.style.width = box.width + 'px';
        canvas.style.height = box.height + 'px';
      }
    }

    canvas.addEventListener('webglcontextlost', function (event) {
      event.preventDefault();
      lost = true;
      refresh();
    });
    canvas.addEventListener('webglcontextrestored', function () {
      spots = build(gl);
      lost = !spots;
      if (spots && sheet) {
        load(gl, sheet);
      }
      refresh();
    });
    Strekoza.Motion.onChange(refresh);

    decodePicture().then(function (picture) {
      sheet = sheetOf(picture);
      load(gl, sheet);
      refresh();
    }).catch(function () {
      if (canvas.parentNode) {
        canvas.parentNode.removeChild(canvas);
      }
    });

    return {
      place: function (next) {
        box = next.size > 0 ? next : null;
        if (box) {
          measure();
        }
        refresh();
      },
      setMood: function (name) {
        mood = MOODS[name] || MOODS.standby;
        if (!stop) {
          refresh();
        }
      },
      gust: function (power) {
        if (stop) {
          gust = Math.max(gust, power);
        }
      },
      spare: function (on) {
        sparing = on;
        if (box) {
          measure();
          paint();
        }
      }
    };
  }

  Strekoza.Banner = { create: create };
})(window);
