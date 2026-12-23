# web/shared - Strekoza VPN design system

Plain CSS and plain scripts. No build step, no modules, no network requests,
works from `file://`, from the server and from Android assets. Everything a
page needs is linked by **relative** paths.

```html
<link rel="icon" href="../shared/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="../shared/fonts.css">
<link rel="stylesheet" href="../shared/tokens.css">
<link rel="stylesheet" href="../shared/base.css">
<link rel="stylesheet" href="../shared/components.css">
...
<script src="../shared/core.js"></script>     <!-- first: Ticker, Motion, toast, asset -->
<script src="../shared/icons.js"></script>    <!-- icon sprite -->
<script src="../shared/neon.js"></script>     <!-- app screen, landing -->
<script src="../shared/backdrop.js"></script> <!-- setup, admin; the app without WebGL -->
<script src="../shared/drone.js"></script>    <!-- app screen, landing, setup -->
<script src="../shared/geo.js"></script>      <!-- app screen -->
<script src="../shared/flags.js"></script>    <!-- app screen -->
```

Nothing here needs inline `<script>`, inline `style=""` or `data:` URLs, so a
page built only from these files runs under
`Content-Security-Policy: default-src 'self'` (the scripts set styles through
the CSSOM, which `style-src 'self'` allows). `web/app/` is verified that way.

Rules that apply to every page: single dark theme, pure black page, blue
`#29b6f6` and red `#ff3b4e` used together in motion, Tektur for headlines /
numerals / primary button labels, Golos Text for everything else, Russian UI
copy, no emoji, two short sentences as the headline voice ("Включил. Защищён.").

## Files

| File | What it is |
| --- | --- |
| `fonts.css`, `fonts/` | Self-hosted woff2: Tektur and Golos Text (variable, weights 400-900, Latin + Cyrillic), Martian Mono for cipher (`--font-cipher`, one weight, ASCII + Russian). OFL texts in `fonts/OFL-*.txt`. |
| `tokens.css` | `:root` custom properties. |
| `base.css` | Reset, body defaults, type helpers, focus ring, reduced motion. |
| `components.css` | Buttons, chips, panels, key/value rows, readouts, form field, switch, toast, sheet. |
| `core.js` | `Strekoza.Ticker`, `Strekoza.Motion`, `Strekoza.toast()`, `Strekoza.asset()`. |
| `icons.js` | `Strekoza.Icons` and the `#sz-*` SVG symbols. |
| `neon.js` | `Strekoza.Neon`: the ring of light, the grid and the shock waves (WebGL). |
| `drone.js` | `Strekoza.Drone`: the flying drone with its two ribbons of light. |
| `backdrop.js` | `Strekoza.Backdrop`: the quiet radar on a 2D canvas. |
| `geo.js` | `Strekoza.Geo`: Russian country and city of a server. |
| `flags.js`, `flags/` | `Strekoza.Flags`: 51 round SVG flags from [circle-flags](https://github.com/HatScripts/circle-flags) 2.8.3, MIT (`flags/LICENSE.txt`). |
| `art/` | Pictures of the project: `drone-neon.webp` (`drone.js`), `drone-top.webp` (the route on the landing page). |
| `favicon.svg` | Brand mark. |

## Tokens (`tokens.css`)

- Surfaces: `--c-bg` #000, `--c-surface-1` #0a0c10, `--c-surface-2` #10141b, `--c-surface-3`; borders `--c-line` (15% white), `--c-line-soft`, `--c-line-strong`.
- Text: `--c-text`, `--c-muted` (body-safe), `--c-dim` (placeholders, idle readouts), `--c-on-accent` (black on blue).
- Accent pair: `--c-blue`, `--c-blue-deep`, `--c-blue-soft`, `--c-red`, `--c-red-soft`, `--c-white-hot`; triplets for `rgba()`: `--rgb-blue`, `--rgb-blue-deep`, `--rgb-red`, `--rgb-white`, e.g. `rgba(var(--rgb-blue), .14)`.
- State colours: `--c-state-connected`, `--c-state-connecting`, `--c-state-disconnected`, `--c-state-error`.
- Type: `--font-display`, `--font-body`, `--font-mono`; sizes `--fs-hero`, `--fs-h1`, `--fs-h2`, `--fs-h3`, `--fs-lead`, `--fs-body`, `--fs-small`, `--fs-micro` (hero and h1-h3 grow at 720px); `--ls-display` (-.025em), `--ls-button`, `--ls-caps`; `--lh-tight`, `--lh-snug`, `--lh-body`.
- Spacing: `--sp-1` (4px) ... `--sp-24` (96px); `--gutter` (16px, 32px from 720px); `--page-max` (1160px).
- Radii: `--r-xs`, `--r-btn` (10px), `--r-panel`, `--r-sheet`, `--r-pill`.
- Shadows / glow: `--shadow-1`, `--shadow-2`, `--glow-blue`, `--glow-red`, `--hilite-top`.
- Motion: `--t-press`, `--t-fast`, `--t-base`, `--t-slow`; `--ease-out`, `--ease-in-out`, `--ease-spring`.
- Focus: `--focus-ring`, `--focus-offset`. Layers: `--z-backdrop`, `--z-content`, `--z-flight`, `--z-sheet`, `--z-toast`.

## Base helpers (`base.css`)

`.display` `.h1` `.h2` `.h3` (Tektur), `.lead`, `.eyebrow` (small caps label),
`.muted`, `.accent-blue`, `.accent-red`, `.num` (tabular numerals), `.mono`,
`.sr-only`, `.container` (centred, max width, gutters), `.rule` (hairline),
`.icon` / `.icon--sm` / `.icon--lg`.

Every focusable element gets a visible ring; `prefers-reduced-motion` collapses
all CSS animations and transitions.

## Components (`components.css`)

### Buttons

```html
<button class="btn btn--primary btn--lg btn--sweep">
  <svg class="icon" aria-hidden="true"><use href="#sz-download"></use></svg>
  Скачать для Android
</button>
<a class="btn btn--tint-blue" href="setup/">Настроить вручную</a>
```

- Variant: `.btn--primary` (solid blue, black Tektur label), `.btn--tint-blue`, `.btn--tint-red` (translucent tinted), `.btn--ghost` (dark, hairline border; also the bare `.btn` look).
- Size: default 48px, `.btn--lg` 56px, `.btn--sm` 40px (dense tables only). Layout: `.btn--block` (full width, label may wrap), `.btn--icon` (square, give it an `aria-label`).
- `.btn--sweep`: blue and red lights run around the border. Use it for the one main call to action on a screen. Needs ~5px of free space around the button (do not put it flush against an `overflow: hidden` edge).
- States are built in: hover lift + glow, pressed sink, focus ring, `:disabled` / `aria-disabled="true"`, loading via `.is-loading` or `aria-busy="true"` (label keeps its width, a spinner replaces it).
- Works on `<button>` and `<a>`.

### Chips

```html
<span class="chip chip--blue chip--live"><span class="chip__dot"></span>Защищено</span>
```

`.chip` (neutral), `.chip--blue`, `.chip--red`, `.chip--duo` (dot alternates
blue/red), `.chip--live` (adds a ping around the dot).

### Panels, rows, readouts

```html
<div class="panel panel--edge">
  <dl class="kv">
    <div class="kv__row"><dt class="kv__key">Устройство</dt><dd class="kv__value">Pixel 8</dd></div>
  </dl>
</div>
<div class="readout"><span class="readout__value">00:27:14</span><span class="readout__label">Сессия</span></div>
```

`.panel` (surface-1, hairline), `.panel--raised` (surface-2 + shadow),
`.panel--edge` (blue-to-red hairline along the top). Prefer hairline-divided
`.kv` rows and `.readout` blocks over grids of identical cards.

### Form field

```html
<div class="field" id="name-field">            <!-- add .is-invalid to show the error -->
  <label class="field__label" for="name">Имя устройства</label>
  <input class="input" id="name" type="text">
  <p class="field__hint">До 64 символов.</p>
  <p class="field__error" role="alert"></p>
</div>
```

### Switch

```html
<label class="switch">
  <input type="checkbox" role="switch" checked>
  <span class="switch__track"></span>
  <span class="switch__text">Подключаться автоматически</span>
</label>
```

The order input, track, text matters (the track is moved to the right by CSS).

### Sheet / dialog

`.scrim` + `.sheet` are a bottom sheet under 600px and a centred dialog above.
Toggle `.is-open` on both; closed sheets are `visibility: hidden`, so their
controls are out of the tab order. Parts: `.sheet__handle`, `.sheet__head`
(title row with a 44px close button on the right), `.sheet__title`. A page may
have several sheets over one scrim, one open at a time. Focus handling is up
to the page (see `web/app/js/app.js`, `setSheet`).

```html
<div class="scrim" id="scrim"></div>
<section class="sheet" role="dialog" aria-modal="true" aria-labelledby="t" tabindex="-1">
  <div class="sheet__handle"></div>
  <header class="sheet__head">
    <h2 class="sheet__title" id="t">Серверы</h2>
    <button class="btn btn--ghost btn--icon" type="button" aria-label="Закрыть">
      <svg class="icon" aria-hidden="true" focusable="false"><use href="#sz-close"></use></svg>
    </button>
  </header>
  ...
</section>
```

### Toast

`Strekoza.toast('Ключ скопирован.')` or
`Strekoza.toast('Не удалось.', { tone: 'error', duration: 5000 })`.

## Icons (`icons.js`)

```html
<svg class="icon" aria-hidden="true" focusable="false"><use href="#sz-shield-check"></use></svg>
```

Names: `power home gear close check arrow-down arrow-up arrow-right chevron-right
external download shield shield-check lock key server globe bank bag chat pause
clock bolt alert info refresh copy trash link qr phone monitor terminal drone brand`.
`brand` is the two-colour mark (fixed colours); all others follow `currentColor`.
From script: `Strekoza.Icons.create('copy', 'icon icon--sm')`, `Strekoza.Icons.names`.

## Runtime (`core.js`)

```js
var stop = Strekoza.Ticker.add(function (dt, now) { /* dt in seconds */ });
stop();
Strekoza.Motion.reduced;                       // live boolean
Strekoza.Motion.onChange(function (reduced) {});
```

`Strekoza.asset('art/drone-neon.webp')` gives the URL of a file of this directory
relative to the page, taken from the `src` that linked `core.js`.

One `requestAnimationFrame` loop is shared by everything; it runs only while
it has subscribers and the page is visible. Put your own animation on it
instead of starting another loop.

## Neon (`neon.js`)

```js
var neon = Strekoza.Neon.create(document.getElementById('backdrop'), { mood: 'standby' });
if (neon) {                       // null: no WebGL, use Strekoza.Backdrop and CSS rings
  neon.setRing(xPx, yPx, radiusPx);
  neon.setMood('active');         // 'standby' | 'active' | 'calm' | 'alert'
  neon.wave(0, 1);                // a shock wave: hue 0 blue .. 1 red, power 0..1
}
```

One canvas, one fragment shader. The header of the file lists every call. What the
light says is true: `setFlow(down, up)` takes the measured bytes per second (blue
streaks fall into the ring, red ones leave it), `ping()` is one measured ping.
`rest(true)` stops it for a picture that is scrolled away. With `cipher: true` hex
digits stand around the ring and light up behind the grid where a shock wave passes;
`setKey(share)` lets them settle with the real steps of a connection. They are a
drawing, never the user's data.

The canvas starts with up to 1.5 pixels per CSS pixel on phones and lowers that by
itself when frames come late; on phones the slow moods run at 30 frames a second. A
hidden page costs nothing. Under reduced motion one still is drawn per change.

## Drone (`drone.js`)

```js
var layer = document.getElementById('near');          // position: relative|absolute|fixed, has a size
var drone = Strekoza.Drone.create(layer, { size: 160, behind: document.getElementById('far') });
drone.set({ lights: 'blink', cone: 0.8 });
drone.ring({ x: 300, y: 140 }, { radius: 180, squash: 0.4, tilt: -0.2, period: 3 });
```

| Call | Effect |
| --- | --- |
| `Drone.create(container, { size, at, trail, behind })` | Adds the SVG craft and the canvas of its ribbons to `container`. `size` is the width in px (height is 60%). `trail: false` skips the canvas. `behind` is an element with the same origin on a lower z-layer: the craft moves there on the far half of a ring. |
| `hover(at, { drift: 'eight' or 'none', radius })` | Holds a point with a slow figure-eight drift. |
| `flyTo(point, { speed })` | Flies there; `Promise<boolean>` (true = arrived, false = superseded). |
| `ring(center, { radius, squash, tilt, turn, period, laps })` | A circle seen at an angle, behind `center` on the far half. `turn` (rad/s) rotates the whole ring like a gyroscope. The promise resolves after `laps`. |
| `patrol(fn(t), { duration, stiffness, speed })` | Follows `fn(t) -> {x, y, z, scale}` (t in seconds, z -1 far .. 1 near); the promise resolves when `duration` has passed. |
| `roll()` | One full roll on top of any behaviour. |
| `park(at)` | Lands, rotors spin down, then the craft stops using frames entirely. |
| `set({ lights, trail, cone, brightness, wobble, rotor })` | `lights`: `off`, `standby`, `steady`, `blink`, `alternate`, `alarm`; the rest are 0..1 (`rotor: null` hands rotor speed back to the behaviour). |
| `setSize(px)`, `position()`, `jumpTo(point)`, `resize()`, `destroy()`, `element` | Utilities. Call nothing on window resize except your own re-targeting: the canvas resizes itself. |

Coordinates are CSS px relative to the container, so compute them from
`getBoundingClientRect()` of whatever the drone should relate to and re-issue
the behaviour after layout changes. Under reduced motion every behaviour snaps
to a static pose (`hover`/`flyTo`/`park`: the point; `ring`: its upper right;
`patrol`: `fn(0)`) and lights stop blinking.

## Backdrop (`backdrop.js`)

```js
var backdrop = Strekoza.Backdrop.create(document.getElementById('backdrop'), {
  mood: 'calm',                 // 'standby' | 'active' | 'calm' | 'alert'
  focus: { x: 0.7, y: 0.4 }     // radar centre as fractions of the container
});
backdrop.setMood('active');
backdrop.setFocus(xPx, yPx);    // or follow an element in px
```

The container needs a size and is usually `position: fixed; top/right/bottom/left: 0;
pointer-events: none; z-index: var(--z-backdrop)` with the page content above
it (`position: relative; z-index: var(--z-content)`). Options `fps` and
`density` exist but the defaults (30 fps and density 1 on phones, 60 fps and
up to 2x elsewhere) are the tested ones. For a tall scrolling page keep the
backdrop `fixed` to the viewport rather than as tall as the document.

## Places and flags (`geo.js`, `flags.js`)

```js
var place = Strekoza.Geo.locate(server.location, server.name);
// { cc: 'SE', country: 'Швеция', city: 'Стокгольм', lat: 59.33, lon: 18.07 } or null
image.src = Strekoza.Flags.url(place.cc);             // null when there is no flag
```

- `locate` reads English and Russian names in any order ("Stockholm, Sweden",
  "Франкфурт-на-Майне"), country codes ("SE"), data centre codes ("fra1",
  "de-fra-1") and flag emoji. The name counts only where the location is silent,
  and never against it. Nothing recognised: null, show the label as it is.
- `city` is null when only the country is known; `lat`, `lon` then point at the
  city where that country usually hosts servers.
- City states have the same word twice (`country` and `city` "Сингапур").
- New city or country: one line in `geo.js`; a new country also needs a flag in
  `flags/` and its code in `flags.js` (a test compares the three).

## Checked in this directory

Verified with headless Chromium through `web/app/`: fonts load and render
Cyrillic from both `http://` and `file://`, zero console errors under a strict
CSP, no requests leave the origin, reduced motion leaves no running animation.
The app screen was looked at from 320x568 to 1280x800 in every state, with and
without WebGL and under reduced motion.
