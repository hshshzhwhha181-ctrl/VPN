/*
 * Strekoza VPN - the light behind the app: a plasma ring around the power button,
 * a grid that shock waves run through and streaks of real traffic, all drawn by one
 * WebGL shader. Plain script (no modules), ES2017 max. Load after core.js.
 *
 * var neon = Strekoza.Neon.create(container, options)   null without WebGL: the
 *                 page then shows its CSS rings over Strekoza.Backdrop
 *   container     positioned element the canvas fills
 *   options.mood  initial mood, see setMood (default 'standby')
 *   options.density  most canvas pixels per CSS pixel (default: 1.5 on phones, 2
 *                 elsewhere); fewer while frames come late
 *   options.marks  false: a ring without the marks of the bezel around it
 *   options.cipher  true: a ring of hex digits around the marks, and a field of them
 *                 behind the grid that shows where a shock wave passes. All digits are 0
 *                 without a key ('standby', 'alert')
 *   options.onLight(on)  false: the context was lost for now, or the device is too slow
 *                 for the light; true: it is back. The canvas hides meanwhile, so the
 *                 page can show its CSS rings
 *
 * neon.setMood('standby' | 'active' | 'calm' | 'alert')
 *     standby  two slow comets, breathing red      (disconnected)
 *     active   blue and red plasma at full speed   (connecting)
 *     calm     a steady blue ring, one red comet   (connected)
 *     alert    a torn red ring                     (error)
 * neon.setRing(x, y, radius)  centre and radius of the ring in container px;
 *                             radius 0 leaves only the light and the grid
 * Strekoza.Neon.level(bytesPerSecond)   0..1, how lively that traffic looks
 * neon.setTilt(x, y)          -1..1, moves the grid against the ring (parallax)
 * neon.setFlow(down, up)      bytes per second: blue streaks fall into the ring,
 *                             red ones leave it; shown in 'calm' only
 * neon.setKey(share)          0..1: the part of the ring of digits that has settled while
 *                             the mood is 'active'; the rest keeps changing
 * neon.wave(hue, power)       a shock wave: hue 0 blue .. 1 red, power 0..1
 * neon.flash()                the ring lights up white for a moment
 * neon.glitch()               the picture tears for half a second
 * neon.ping()                 a spark runs once around the ring
 * neon.rest(on)               true: nothing moves until rest(false), for a picture
 *                             that is scrolled away
 * neon.resize()               re-measure (also runs on window resize)
 * neon.destroy()
 *
 * Cost control: every frame up to 90 a second, every second one on faster screens, 30
 * a second on phones while nothing but the slow moods is on screen, none on a hidden
 * page. Under prefers-reduced-motion one still
 * is drawn per change.
 *
 * In Node (unit tests) the file exports its pure parts.
 */
(function (global) {
  'use strict';

  var TAU = Math.PI * 2;

  // Levels the picture eases to. blue, red: light; heat: how far the strands leave
  // the ring; solid: the part of the ring that is always lit; grid; spin of the two
  // comets in rad/s; rush: streaks of light, 0..1; pace of those streaks. keyed: the part
  // of the hex digits that are not 0; second: a second ring of them; codeSpin in rad/s.
  var MOODS = {
    standby: { blue: 0.42, red: 0.82, heat: 0.12, solid: 0.1, grid: 0.55, spinBlue: 0.55, spinRed: 0.8, rush: 0, pace: 0.2, breath: 1, keyed: 0, second: 0, codeSpin: 0.015 },
    active: { blue: 1, red: 1, heat: 1, solid: 0.3, grid: 1, spinBlue: 6.4, spinRed: 5.1, rush: 1, pace: 1.5, breath: 0, keyed: 1, second: 1, codeSpin: 0.42 },
    calm: { blue: 1, red: 0.5, heat: 0.34, solid: 0.55, grid: 0.8, spinBlue: 1.15, spinRed: 0.75, rush: 0.12, pace: 0.42, breath: 0.35, keyed: 1, second: 0, codeSpin: 0.03 },
    alert: { blue: 0, red: 1, heat: 0.55, solid: 0.5, grid: 0.6, spinBlue: 0.4, spinRed: 0.9, rush: 0, pace: 0.2, breath: 0.8, keyed: 0, second: 0, codeSpin: 0.015 }
  };
  var LEVELS = Object.keys(MOODS.standby);
  var WAVES = 4;
  var WAVE_LIFE = 1.9;        // s

  // 0 for silence, about .5 at 100 KB/s, 1 from 10 MB/s on
  function flowLevel(bytesPerSecond) {
    if (!(bytesPerSecond > 200)) {
      return 0;
    }
    return Math.min(1, Math.log(bytesPerSecond / 200) / Math.LN10 / 4.7);
  }

  // Radius (in ring radii) and strength of a shock wave of the given age
  function waveAt(age) {
    if (!(age >= 0) || age >= WAVE_LIFE) {
      return { radius: 0, strength: 0 };
    }
    var t = age / WAVE_LIFE;
    return { radius: 0.8 + 5.2 * (1 - (1 - t) * (1 - t)), strength: (1 - t) * (1 - t) };
  }

  // How many pixels the device can afford. add() takes the seconds since the last
  // picture, the time from which that is late, and whether there are fewer pixels to go
  // down to; it returns true when `quality` (1 .. less) has changed. Late for a while:
  // down. In time for a while: up again, after a pause that doubles with every step
  // down. All the way down and no faster: the pace is set elsewhere (a screen or a
  // browser that gives 30 frames a second), so back to all pixels.
  // Below 10 pictures a second with the fewest pixels: `hopeless`, the light is not for
  // this device.
  function createPace() {
    var pace = { quality: 1, hopeless: false, add: add };
    var gaps = 0;      // pauses of a second and more in a row
    var frames = 0;
    var spent = 0;
    var late = 0;
    var inTime = 0;
    var patience = 15;
    var slow = 0;      // seconds per picture before the first step down
    var futile = 0;    // ... at which fewer pixels did not help

    function judge(mean, canFall) {
      if (late > frames * 0.45) {
        inTime = 0;
        if (canFall && !(futile && mean < futile * 1.25)) {
          slow = slow || mean;
          patience = Math.min(3600, patience * 2);
          pace.quality *= 0.72;
          return true;
        }
        if (mean > 0.1) {
          pace.hopeless = true;
          return true;
        }
        if (slow && mean > slow * 0.9) {
          futile = mean;
          slow = 0;
          pace.quality = 1;
          return true;
        }
        return false;
      }
      if (late > frames * 0.1) {
        inTime = 0;
        return false;
      }
      slow = 0;
      futile = 0;
      if (pace.quality < 1 && inTime > patience) {
        inTime = 0;
        pace.quality = Math.min(1, pace.quality / 0.72);
        return true;
      }
      return false;
    }

    function add(seconds, limit, canFall) {
      if (!(seconds < 1)) {
        // Once: the page was away. Again and again: a second for each picture.
        gaps += 1;
        pace.hopeless = pace.hopeless || gaps >= 6;
        return gaps === 6;
      }
      gaps = 0;
      frames += 1;
      spent += seconds;
      inTime += seconds;
      late += seconds > limit ? 1 : 0;
      if (frames < 40 && (frames < 8 || spent < 4)) {
        return false;
      }
      var changed = judge(spent / frames, canFall);
      frames = 0;
      spent = 0;
      late = 0;
      return changed;
    }

    return pace;
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { MOODS: MOODS, flowLevel: flowLevel, waveAt: waveAt, WAVE_LIFE: WAVE_LIFE, createPace: createPace };
    return;
  }

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;

  var VERTEX = 'attribute vec2 at;void main(){gl_Position=vec4(at,0.,1.);}';

  // All lengths are CSS px with y down; r is measured in ring radii.
  var FRAGMENT = [
    'precision highp float;',
    '#define TAU 6.2831853',
    'uniform vec3 uView;',     // canvas height in px, px per CSS px, distance to the farthest corner
    'uniform vec4 uRing;',     // centre, radius, 0 or 1: is there a ring
    'uniform vec4 uLight;',    // blue, red, heat, solid
    'uniform vec4 uTurn;',     // heads of the comets, angle of the two halves, time
    'uniform vec4 uRush;',     // streaks in and out: strength, strength, phase, phase
    'uniform vec4 uFx;',       // flash, glitch, ping 0..1 (-1: none), share of the ring drawn
    'uniform vec4 uGrid;',     // level, offset x, offset y, 0 or 1: marks of the bezel
    'uniform vec4 uWave[' + WAVES + '];', // radius, strength, hue, thickness
    'uniform vec4 uCode;',     // turn of the ring of digits, settled part, keyed part, second ring
    'uniform vec2 uDigits;',   // 0..1: how much the digits show; 0 or 1: do they change
    'uniform sampler2D uGlyph;', // the 16 digits in a row
    'const vec3 BLUE=vec3(.10,.60,1.);',
    'const vec3 DEEP=vec3(.05,.24,1.);',
    'const vec3 RED=vec3(1.,.09,.15);',
    'const vec3 HOT=vec3(.86,.95,1.);',

    'float hash(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}',
    'float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);',
    ' return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);}',
    'float cloud(vec2 p){return noise(p)*.56+noise(p*2.07+3.1)*.29+noise(p*4.3+9.7)*.15;}',

    // Behind the head of a comet: 1 at the head, fading along the ring
    'float tail(float x,float k){return pow(1.-x,k);}',

    // Light of thin dashes that run along the radii
    'float dashes(float a,float r,float cells,float seed,float shift,float amount){',
    ' float c=a/TAU*cells;float id=mod(floor(c),cells);float h=hash(vec2(id,seed));',
    ' if(hash(vec2(id,seed+5.))>amount)return 0.;',
    ' float off=(fract(c)-.5-(h-.5)*.6)/cells*TAU*r*uRing.z;',
    ' float f=fract(shift*(.6+.8*h)+h*7.);',
    ' return exp(-off*off*.55)*exp(-f*4.2)*smoothstep(0.,.02,f)*(.35+.65*h);}',

    // A hex digit of its own for every id. at: the place in its cell; fresh: 1 when it
    // has just changed, then falling
    'float digit(vec2 id,vec2 at,float pace,float keyed,out float fresh){',
    ' float h=hash(id+3.);float s=uTurn.w*pace*(.6+.8*h)*uDigits.y+h*17.;',
    ' float d=floor(hash(id+floor(s)*vec2(.73,1.37))*16.)*step(hash(id+11.),keyed*1.01-.005);',
    ' fresh=exp(-fract(s)*8.)*uDigits.y;',
    ' return texture2D(uGlyph,vec2((d+clamp(at.x,.02,.98))/16.,at.y)).r;}',

    'void main(){',
    ' float t=uTurn.w;',
    ' vec2 at=vec2(gl_FragCoord.x,uView.x-gl_FragCoord.y)/uView.y;',
    ' if(uFx.y>0.){',
    '  float slice=floor(at.y/9.);float beat=floor(t*22.);',
    '  at.x+=(hash(vec2(slice,beat))-.5)*70.*uFx.y*step(.8,hash(vec2(slice,beat+31.)));',
    ' }',
    ' vec2 q=at-uRing.xy;',
    ' vec2 p=q/uRing.z;',
    ' float r=length(p)+1e-4;',
    ' vec2 dir=p/r;',
    ' float a=atan(p.y,p.x);',

    // Shock waves: light, and a push that bends the grid
    ' vec2 bend=vec2(0.);vec3 col=vec3(0.);float stir=0.;float front=0.;',
    ' for(int i=0;i<' + WAVES + ';i++){',
    '  vec4 w=uWave[i];',
    '  if(w.y>0.){',
    '   float d=(r-w.x)/w.w;float b=exp(-d*d);',
    '   vec3 tint=mix(BLUE,RED,w.z);',
    '   bend+=dir*b*w.y;stir+=b*w.y;front+=w.y*smoothstep(-.35,.35,d)*exp(-max(d,0.)*.75);',
    '   col+=tint*b*w.y*.30;',
    '   col+=mix(tint,HOT,.35-.28*w.z)*w.y*.55*exp(-abs(r-w.x)*46.);',
    '   col+=mix(RED,BLUE,w.z)*w.y*.28*exp(-abs(r-w.x+.13)*34.);',
    '  }',
    ' }',

    // The two halves of the light: blue on one side, red on the other
    ' float half1=smoothstep(.12,.88,.5+.5*dot(dir,vec2(cos(uTurn.z),sin(uTurn.z)))+(noise(p*1.4+t*.05)-.5)*.35);',
    ' half1=mix(half1,step(uLight.y,uLight.x),1.-smoothstep(0.,.28,min(uLight.x,uLight.y)));',
    ' float n=cloud(p*1.15+vec2(t*.06,-t*.045));',
    ' float n2=cloud(p*1.8-vec2(t*.08,t*.05)+n*1.7);',
    ' float reach=exp(-max(r-1.,0.)*1.75)*smoothstep(.1,.9,r);',
    ' float far=exp(-r*.42);',
    ' float mist=.22+1.15*n2*n2*1.6;',
    ' col+=mix(DEEP,BLUE,n)*uLight.x*(reach*mist*.95*(.12+.88*half1)+far*.10*half1);',
    ' col+=RED*uLight.y*(reach*mist*.95*(1.-half1*.94)+far*.10*(1.-half1));',

    // Grid, lit by the ring and by the waves
    ' vec2 g=(q-bend*30.+uGrid.yz)/44.;',
    ' vec2 e=abs(fract(g)-.5)*44.;',
    ' float thin=max(smoothstep(20.9,22.,e.x),smoothstep(20.9,22.,e.y));',
    ' float knot=smoothstep(19.,22.,e.x)*smoothstep(19.,22.,e.y);',
    ' vec3 ink=BLUE*(.25+uLight.x)*(.3+half1)+RED*(.1+uLight.y)*(1.2-half1);',
    ' col+=ink*uGrid.x*(thin*(.055+.24*exp(-r*.62)+stir*.75)+knot*(.10+.5*exp(-r*.6)+stir));',

    // Cipher behind the grid, four by three digits in a cell: where a wave passes
    ' if(uDigits.x>0.){',
    '  vec2 c=(q-bend*11.+uGrid.yz)/vec2(11.,14.6667);vec2 id=floor(c);',
    '  float on=front*(.35+.65*hash(id+5.))+step(.93,hash(id+7.))*.16*uLight.z*exp(-r*.3);',
    // The ring of digits and the marks stay readable
    '  on*=uDigits.x*mix(1.,smoothstep(1.5,1.95,r),uRing.w);',
    '  if(on>.012){float fresh;float ink2=digit(id,fract(c),1.5,1.,fresh);',
    '   col+=(ink*.8+mix(BLUE,RED,1.-half1)*.35)*ink2*on*(1.+fresh);}',
    ' }',

    // Streaks: blue falls in, red leaves
    ' if(uRush.x+uRush.y>.004&&r>1.02){',
    '  float fade=smoothstep(1.04,1.4,r)*exp(-(r-1.)*.5);',
    '  float k=r*.30;',
    '  col+=mix(BLUE,HOT,.3)*fade*1.5*uRush.x*(dashes(a,r,64.,1.,k+uRush.z,.25+.55*uRush.x)+dashes(a+.03,r,38.,2.,k*.8+uRush.z*1.4,.2+.5*uRush.x));',
    '  col+=mix(RED,HOT,.14)*fade*1.5*uRush.y*dashes(a+.05,r,52.,3.,uRush.w-k,.25+.5*uRush.y);',
    ' }',

    // The ring: strands of plasma around a true circle
    ' if(uRing.w>0.&&r>.62&&r<1.9){',
    '  float px=1./uRing.z;',
    '  float headB=fract((uTurn.x-a)/TAU);',
    '  float headR=fract((a-uTurn.y)/TAU);',
    '  float lap=fract(a/TAU+.25);',
    '  float drawn=smoothstep(0.,.02,uFx.w*1.03-lap)*mix(smoothstep(0.,.03,lap),1.,smoothstep(.85,1.,uFx.w));',
    // A strand may end sharply at the head, its glow must not
    '  vec2 edgeB=vec2(smoothstep(0.,.006,headB),smoothstep(0.,.07,headB));',
    '  vec2 edgeR=vec2(smoothstep(0.,.006,headR),smoothstep(0.,.07,headR));',
    '  float hb=length(p-vec2(cos(uTurn.x),sin(uTurn.x)));',
    '  float hr=length(p-.955*vec2(cos(uTurn.y),sin(uTurn.y)));',
    '  float blue=0.;float red=0.;',
    '  for(int i=0;i<3;i++){',
    '   float f=float(i);',
    '   vec2 s=dir*(1.7+f*1.3);',
    '   float wob=(noise(s+vec2(t*(.55+.3*f),f*7.3))-.5)*2.;',
    '   float wob2=(noise(s*1.25+vec2(f*3.1+20.,-t*(.65+.25*f)))-.5)*2.;',
    '   float d1=abs(r-1.-wob*uLight.z*(.05+.055*f));',
    '   float d2=abs(r-.955-wob2*uLight.z*(.05+.055*f));',
    '   float w=px*(1.5-.35*f);',
    '   float c1=tail(headB,1.9);float c2=tail(headR,2.4);float k1=uLight.w*(.75-.2*f);float k2=uLight.w*.35;',
    '   float g1=w/(d1+w);float g2=w/(d2+w);',
    '   float dim=1.-.27*f;',
    '   blue+=dim*(max(c1*edgeB.x,k1)*g1*g1*1.25+max(c1*edgeB.y,k1)*.30*exp(-d1*17.));',
    '   red+=dim*(max(c2*edgeR.x,k2)*g2*g2*1.15+max(c2*edgeR.y,k2)*.27*exp(-d2*17.));',
    '  }',
    '  float d=abs(r-1.);',
    '  float dr=abs(r-.955);',
    '  col+=(mix(DEEP,BLUE,.7)*blue+HOT*(exp(-headB*26.)*edgeB.x*exp(-d*52.)+exp(-hb*26.)*.9+.16*exp(-hb*7.)))*uLight.x*drawn*1.25;',
    '  col+=(RED*red+vec3(1.,.66,.68)*exp(-headR*30.)*edgeR.x*exp(-dr*60.)+vec3(1.,.5,.52)*exp(-hr*28.)*.8+RED*.2*exp(-hr*7.))*uLight.y*drawn*1.2;',
    // Marks of the bezel, lit by whatever passes them
    '  float mark=a/TAU*72.;',
    '  float major=step(mod(floor(mark+.5),6.),.5);',
    '  float side=abs(fract(mark+.5)-.5)/72.*TAU*r*uRing.z;',
    '  float along=smoothstep(1.185,1.195,r)*(1.-smoothstep(1.225+.025*major,1.235+.025*major,r));',
    '  float lit=along*(1.-smoothstep(.45,1.25,side))*drawn*uGrid.w;',
    '  float cb=tail(headB,3.2)*uLight.x;float cr=tail(headR,3.6)*uLight.y;',
    '  col+=lit*(vec3(.20,.23,.29)*(.55+.6*major)+mix(BLUE,HOT,.25)*(cb*1.3+uLight.w*uLight.x*.35)+RED*(cr*1.5+uLight.w*uLight.y*.25)+HOT*(uFx.x+stir));',
    // The ring of digits: pairs with a gap, read clockwise
    '  if(uDigits.x>0.&&r>1.27){',
    '   float tall=clamp(uRing.z*.125,10.5,17.);',
    '   float y=(r-1.29)*uRing.z/tall;float row=floor(y/1.4);y-=row*1.4;',
    '   float show=uDigits.x*(row<.5?1.:row<1.5?uCode.w:0.);',
    '   if(show>.01&&y>0.&&y<1.){',
    '    float mid=1.29+(row*1.4+.5)*tall/uRing.z;',
    '    float n=3.*floor(TAU*mid*uRing.z/(tall*2.16)+.5);',
    '    float u=fract((a-uCode.x*(1.-2.6*row))/TAU)*n;float cell=floor(u);',
    '    if(mod(cell,3.)<1.5){',
    '     float held=step(floor(cell/3.)*3./n,uCode.y*1.001-.001)*(1.-row);float fresh;',
    '     float seen=digit(vec2(cell,row*7.+40.),vec2(u-cell,1.-y),mix(11.,.16,held),uCode.z,fresh);',
    '     float power=.13+uLight.z*(.3+.5*held)+held*fresh*.75*uCode.z;',
    '     vec3 tone=mix(vec3(.5,.56,.66),mix(RED,mix(BLUE,HOT,.3),half1),.35+.65*uCode.z);',
    '     col+=seen*show*drawn*(tone*power+mix(BLUE,HOT,.35)*cb*.9+RED*cr*1.1+HOT*(uFx.x*.8+stir*.5));',
    '    }',
    '   }',
    '  }',

    // One ping: a spark from the top once around
    '  if(uFx.z>=0.){',
    '   float turn=uFx.z*TAU-1.5708;',
    '   float s=fract((turn-a)/TAU);',
    '   float gone=1.-uFx.z*uFx.z;',
    '   float ph=length(p-vec2(cos(turn),sin(turn)));',
    '   col+=HOT*gone*(exp(-s*20.)*smoothstep(0.,.006,s)*(exp(-d*40.)+lit*1.6)+exp(-ph*24.)*1.1+.22*exp(-ph*6.5));',
    '  }',
    ' }',
    // The flash reaches farther than the ring's own light
    ' if(uFx.x>0.&&uRing.w>0.)col+=HOT*uFx.x*(exp(-abs(r-1.)*7.)*1.1+exp(-abs(r-1.)*2.4)*.35);',

    // Down to black at the corners, and grain against bands in the dark
    ' float edge=length(q)/uView.z;',
    ' col*=1.-smoothstep(.22,1.,edge)*.92;',
    // Bright light keeps its colour: red must not turn pink
    ' float peak=max(col.r,max(col.g,col.b))+1e-4;',
    ' col*=(1.-exp(-peak*1.45))/peak;',
    ' col+=(hash(gl_FragCoord.xy+fract(t)*61.)-.5)/160.;',
    ' gl_FragColor=vec4(col,1.);',
    '}'
  ].join('\n');

  function isHandheld() {
    var coarse = global.matchMedia && global.matchMedia('(pointer: coarse)').matches;
    return coarse || Math.min(global.screen.width, global.screen.height) < 600;
  }

  function build(gl) {
    function shader(type, source) {
      var item = gl.createShader(type);
      gl.shaderSource(item, source);
      gl.compileShader(item);
      return item;
    }
    var program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      return null;
    }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var at = gl.getAttribLocation(program, 'at');
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    var spots = {};
    ['uView', 'uRing', 'uLight', 'uTurn', 'uRush', 'uFx', 'uGrid', 'uWave', 'uCode', 'uDigits', 'uGlyph'].forEach(function (name) {
      spots[name] = gl.getUniformLocation(program, name);
    });
    return spots;
  }

  // The 16 digits side by side, white on black, about as large as they are shown. The
  // font may arrive later: then the picture is made again.
  var DIGIT_W = 24;
  var DIGIT_H = 32;
  var DIGIT_FONT = '500 28px "Martian Mono"';

  function loadDigits(gl) {
    var sheet = doc.createElement('canvas');
    sheet.width = DIGIT_W * 16;
    sheet.height = DIGIT_H;
    var pen = sheet.getContext('2d');
    pen.fillStyle = '#000';
    pen.fillRect(0, 0, sheet.width, sheet.height);
    pen.fillStyle = '#fff';
    pen.font = DIGIT_FONT + ', monospace';
    pen.textAlign = 'center';
    pen.textBaseline = 'alphabetic';
    for (var i = 0; i < 16; i++) {
      pen.fillText(i.toString(16).toUpperCase(), (i + 0.5) * DIGIT_W, 27, DIGIT_W - 3);
    }
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, gl.LUMINANCE, gl.UNSIGNED_BYTE, sheet);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  function create(container, options) {
    options = options || {};
    var canvas = doc.createElement('canvas');
    canvas.className = 'sz-neon';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'absolute';
    canvas.style.left = '0';
    canvas.style.top = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';

    var gl = canvas.getContext('webgl', {
      alpha: false, antialias: false, depth: false, stencil: false,
      powerPreference: 'low-power', failIfMajorPerformanceCaveat: false
    });
    // With 16-bit numbers the picture falls apart: such a GPU gets the CSS rings
    var precise = gl && gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
    var spots = precise && precise.precision ? build(gl) : null;
    if (!spots) {
      return null;
    }
    container.appendChild(canvas);
    if (options.cipher) {
      loadDigits(gl);
    }

    var handheld = isHandheld();
    var most = options.density || (handheld ? 1.5 : 2);
    var ratio = 1;              // devicePixelRatio of the last measure()
    var density = 1;
    var pace = createPace();
    var width = 0;
    var height = 0;
    var ring = { x: 0, y: 0, radius: 0, set: false };
    var mood = MOODS[options.mood] || MOODS.standby;
    var level = {};
    LEVELS.forEach(function (key) {
      level[key] = MOODS.standby[key];
    });
    var clock = 0;
    var headBlue = -1.2;
    var headRed = 2.4;
    var sides = 3.5;            // the angle the blue half looks to
    var phaseIn = 0;
    var phaseOut = 0;
    var flow = { down: 0, up: 0, wantDown: 0, wantUp: 0 };
    var drift = { x: 0, y: 0 };
    var tilt = { x: 0, y: 0 };
    var waves = [];
    var waveData = new Float32Array(WAVES * 4);
    var flash = 0;
    var tear = 0;
    var pingAt = -1;
    var codeTurn = -TAU / 4;    // the ring of digits begins at the top
    var settled = 1;            // the part of it that has stopped changing
    var key = 0;                // ... that may stop while the mood is 'active'
    var digits = 1;             // they fade away while there are too few pixels to read them
    var drawn = 0;              // the ring draws itself once
    var stopTicker = null;
    var lost = false;
    var resting = false;
    var owed = 0;
    var painted = 0;            // when, ms

    function measure() {
      ratio = global.devicePixelRatio || 1;
      density = Math.max(0.6, Math.min(ratio, most) * pace.quality);
      width = container.clientWidth;
      height = container.clientHeight;
      canvas.width = Math.max(1, Math.round(width * density));
      canvas.height = Math.max(1, Math.round(height * density));
      if (!ring.set) {
        ring.x = width / 2;
        ring.y = height * 0.45;
      }
    }

    function paint() {
      if (lost || !width) {
        return;
      }
      var radius = ring.radius || Math.min(width, height) * 0.27;
      var dx = Math.max(ring.x, width - ring.x);
      var dy = Math.max(ring.y, height - ring.y);
      var still = Strekoza.Motion.reduced;
      // Heart beat: a strong and a weak stroke, then a rest
      var beat = clock % 2.6;
      var pulse = Math.min(1, beat * 8) * 1.3 * Math.exp(-beat * 3) + 0.55 * Math.exp(-Math.abs(beat - 0.42) * 5);
      var swell = still ? 1 : 1 - level.breath * 0.42 + level.breath * 0.62 * pulse;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform3f(spots.uView, canvas.height, canvas.height / height, Math.sqrt(dx * dx + dy * dy));
      gl.uniform4f(spots.uRing, ring.x, ring.y, radius, ring.radius ? 1 : 0);
      gl.uniform4f(spots.uLight, level.blue * (0.7 + 0.3 * swell), level.red * swell, level.heat, level.solid);
      gl.uniform4f(spots.uTurn, headBlue, headRed, sides, clock);
      gl.uniform4f(spots.uRush, Math.max(level.rush, flow.down), Math.max(level.rush * 0.8, flow.up), phaseIn, phaseOut);
      gl.uniform4f(spots.uFx, flash, tear, pingAt, still ? 1 : drawn);
      gl.uniform4f(spots.uGrid, level.grid, drift.x + tilt.x * 14, drift.y + tilt.y * 14, options.marks === false ? 0 : 1);
      gl.uniform4f(spots.uCode, codeTurn, still ? 1 : settled, level.keyed, level.second);
      gl.uniform2f(spots.uDigits, !options.cipher ? 0 : still ? 1 : digits, still ? 0 : 1);
      for (var i = 0; i < WAVES; i++) {
        var wave = waves[i];
        var state = wave ? waveAt(clock - wave.born) : null;
        waveData[i * 4] = state ? state.radius : 0;
        waveData[i * 4 + 1] = state ? state.strength * wave.power : 0;
        waveData[i * 4 + 2] = wave ? wave.hue : 0;
        waveData[i * 4 + 3] = 0.22 + (state ? state.radius * 0.05 : 0);
      }
      gl.uniform4fv(spots.uWave, waveData);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function tick(dt, now) {
      owed += dt;
      var busy = !handheld || mood === MOODS.active || waves.length || flash > 0.02 || tear > 0 || drawn < 1;
      if (owed < (busy ? 0.0105 : 0.031)) {
        return;
      }
      var step = owed;
      owed = 0;
      clock += step;
      // By the clock: the steps of the Ticker end at 50 ms
      var changed = pace.add((now - painted) / 1000, busy ? 0.03 : 0.045, density > 0.6);
      painted = now;
      if (pace.hopeless) {
        giveUp();
        return;
      }
      if (changed || (global.devicePixelRatio || 1) !== ratio) {
        measure();
      }
      LEVELS.forEach(function (key) {
        level[key] += (mood[key] - level[key]) * Math.min(1, step * (key === 'spinBlue' || key === 'spinRed' ? 2 : 3.6));
      });
      headBlue = (headBlue + level.spinBlue * step) % TAU;
      headRed = (headRed - level.spinRed * step) % TAU;
      sides = (sides + (0.12 + level.pace * 0.35) * step) % TAU;
      phaseIn = (phaseIn + (level.pace + flow.down * 0.5) * step) % 1000;
      phaseOut = (phaseOut + (level.pace + flow.up * 0.5) * step) % 1000;
      flow.down += (flow.wantDown - flow.down) * Math.min(1, step * 2);
      flow.up += (flow.wantUp - flow.up) * Math.min(1, step * 2);
      codeTurn = (codeTurn + level.codeSpin * step) % (TAU * 5);
      settled = Math.min(mood === MOODS.active ? key : 1, settled + step / 0.8);
      digits = Math.max(0, Math.min(1, digits + (density >= 0.75 ? step : -step) / 0.6));
      // 44 px are a cell of the grid; the digits in it repeat much later
      drift.x = (drift.x + step * (3 + level.pace * 9)) % 5632;
      drift.y = (drift.y + step * (2 + level.pace * 5)) % 5632;
      flash = flash > 0.01 ? flash * Math.exp(-step * 4.2) : 0;
      tear = Math.max(0, tear - step * 1.9);
      drawn = Math.min(1, drawn + step / 0.9);
      if (pingAt >= 0) {
        pingAt += step / 1.05;
        if (pingAt >= 1) {
          pingAt = -1;
        }
      }
      while (waves.length && clock - waves[0].born >= WAVE_LIFE) {
        waves.shift();
      }
      paint();
    }

    // Moving pictures run on the shared clock; without motion each change is one still
    function refresh() {
      if (Strekoza.Motion.reduced || lost || resting) {
        if (stopTicker) {
          stopTicker();
          stopTicker = null;
        }
        if (resting) {
          return;
        }
        LEVELS.forEach(function (key) {
          level[key] = mood[key];
        });
        waves.length = 0;
        flow.down = 0;
        flow.up = 0;
        flash = 0;
        tear = 0;
        pingAt = -1;
        paint();
      } else if (!stopTicker) {
        stopTicker = Strekoza.Ticker.add(tick);
      }
    }

    function resize() {
      measure();
      paint();
    }

    // A lost canvas would be painted white by the browser
    function relight(on) {
      lost = !on;
      canvas.style.visibility = on ? '' : 'hidden';
      refresh();
      if (options.onLight) {
        options.onLight(on);
      }
    }

    // Too slow even with the fewest pixels: the CSS rings take over for good
    function giveUp() {
      var end = gl.getExtension('WEBGL_lose_context');
      relight(false);
      if (end) {
        end.loseContext();
      }
    }

    function onLost(event) {
      event.preventDefault();
      if (!lost) {
        relight(false);
      }
    }

    function onRestored() {
      if (pace.hopeless) {
        return;
      }
      spots = build(gl);
      if (spots && options.cipher) {
        loadDigits(gl);
      }
      relight(!!spots);
    }

    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    global.addEventListener('resize', resize);
    var offMotion = Strekoza.Motion.onChange(refresh);
    measure();
    paint();
    refresh();
    if (options.cipher && doc.fonts && doc.fonts.load) {
      doc.fonts.load(DIGIT_FONT, '0').then(function () {
        if (!lost) {
          loadDigits(gl);
          paint();
        }
      }, function () {});
    }

    return {
      element: canvas,
      setMood: function (name) {
        mood = MOODS[name] || MOODS.standby;
        if (mood === MOODS.active) {
          settled = 0;
        }
        refresh();
      },
      setRing: function (x, y, radius) {
        if (ring.set && ring.x === x && ring.y === y && ring.radius === radius) {
          return;
        }
        ring = { x: x, y: y, radius: radius, set: true };
        if (!stopTicker) {
          paint();
        }
      },
      setTilt: function (x, y) {
        tilt.x = x;
        tilt.y = y;
      },
      setFlow: function (down, up) {
        flow.wantDown = flowLevel(down);
        flow.wantUp = flowLevel(up);
      },
      setKey: function (share) {
        key = share;
      },
      wave: function (hue, power) {
        if (stopTicker) {
          waves.push({ born: clock, hue: hue, power: power === undefined ? 1 : power });
          if (waves.length > WAVES) {
            waves.shift();
          }
        }
      },
      flash: function () {
        if (stopTicker) {
          flash = 1;
        }
      },
      glitch: function () {
        if (stopTicker) {
          tear = 1;
        }
      },
      ping: function () {
        if (stopTicker) {
          pingAt = 0;
        }
      },
      rest: function (on) {
        resting = !!on;
        refresh();
      },
      resize: resize,
      destroy: function () {
        if (stopTicker) {
          stopTicker();
          stopTicker = null;
        }
        global.removeEventListener('resize', resize);
        canvas.removeEventListener('webglcontextlost', onLost);
        canvas.removeEventListener('webglcontextrestored', onRestored);
        offMotion();
        lost = true;
        var release = gl.getExtension('WEBGL_lose_context');
        if (release) {
          release.loseContext();
        }
        if (canvas.parentNode) {
          canvas.parentNode.removeChild(canvas);
        }
      }
    };
  }

  Strekoza.Neon = { create: create, level: flowLevel };
})(typeof window === 'undefined' ? this : window);
