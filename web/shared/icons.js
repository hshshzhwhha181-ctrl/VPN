/*
 * Strekoza VPN - inline SVG icon sprite (no icon font, no network, works from
 * file://). Plain script; load after core.js. The sprite is injected into
 * <body> automatically, after which markup can reference symbols:
 *
 *     <svg class="icon" aria-hidden="true"><use href="#sz-power"></use></svg>
 *
 * From script:  Strekoza.Icons.create('gear', 'icon icon--sm')  -> SVGElement
 *               Strekoza.Icons.names                             -> string[]
 *
 * All glyphs are drawn on a 24x24 grid as strokes; colour follows currentColor
 * through the .icon class in base.css.
 */
(function (global) {
  'use strict';

  var Strekoza = global.Strekoza = global.Strekoza || {};
  var doc = global.document;
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var GLYPHS = {
    'power': '<path d="M12 3v9"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/>',
    'home': '<path d="M4 11l8-7 8 7"/><path d="M6 9.5V20h12V9.5"/><path d="M10 20v-5.5h4V20"/>',
    'gear': '<path d="M10.22 4.82L10.65 2.5h2.7l.43 2.32 2.04.84 1.94-1.34 1.92 1.92-1.34 1.94.84 2.04 2.32.43v2.7l-2.32.43-.84 2.04 1.34 1.94-1.92 1.92-1.94-1.34-2.04.84-.43 2.32h-2.7l-.43-2.32-2.04-.84-1.94 1.34-1.92-1.92 1.34-1.94-.84-2.04-2.32-.43v-2.7l2.32-.43.84-2.04-1.34-1.94 1.92-1.92 1.94 1.34z"/><circle cx="12" cy="12" r="3.2"/>',
    'close': '<path d="M6 6l12 12M18 6L6 18"/>',
    'check': '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    'arrow-down': '<path d="M12 4v15M6 13l6 6 6-6"/>',
    'arrow-up': '<path d="M12 20V5M6 11l6-6 6 6"/>',
    'arrow-right': '<path d="M4 12h15M13 6l6 6-6 6"/>',
    'chevron-right': '<path d="M9 5l7 7-7 7"/>',
    'external': '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    'download': '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
    'shield': '<path d="M12 3l7 3v5.5c0 4.4-2.9 8.2-7 9.5-4.1-1.3-7-5.1-7-9.5V6z"/>',
    'shield-check': '<path d="M12 3l7 3v5.5c0 4.4-2.9 8.2-7 9.5-4.1-1.3-7-5.1-7-9.5V6z"/><path d="M8.8 12l2.3 2.3 4.1-4.3"/>',
    'lock': '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    'key': '<circle cx="8" cy="15.5" r="4"/><path d="M11 12.5L20 3.5M16.5 7l2.5 2.5M14 9.5l2 2"/>',
    'server': '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"/>',
    'globe': '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.9 3.2 2.9 14.8 0 18M12 3c-2.9 3.2-2.9 14.8 0 18"/>',
    'bank': '<path d="M12 4l8.5 5.5h-17z"/><path d="M6 13v3.5M10 13v3.5M14 13v3.5M18 13v3.5M4 20h16"/>',
    'bag': '<path d="M5.7 8.5h12.6l1.2 11.5h-15z"/><path d="M9 11.5V7.2a3 3 0 0 1 6 0v4.3"/>',
    'chat': '<path d="M20 11.6a7.6 7.6 0 0 1-11.2 6.7L4 20l1.6-4.6A7.6 7.6 0 1 1 20 11.6z"/><path d="M9 11.6h.01M12.4 11.6h.01M15.8 11.6h.01"/>',
    'pause': '<path d="M9 6v12M15 6v12"/>',
    'clock': '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
    'bolt': '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
    'alert': '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
    'info': '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>',
    'refresh': '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>',
    'copy': '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/>',
    'trash': '<path d="M4 7h16M9 7V4h6v3M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M10 11v6M14 11v6"/>',
    'link': '<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    'qr': '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM18 14h2M14 18v2"/>',
    'phone': '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    'monitor': '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    'terminal': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>',
    // Two-colour brand mark (top-down quadcopter); colours are fixed on purpose
    'brand': '<path d="M8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6" stroke="#f4f6fa"/><circle cx="6" cy="6" r="3.2" stroke="#29b6f6"/><circle cx="6" cy="18" r="3.2" stroke="#29b6f6"/><circle cx="18" cy="6" r="3.2" stroke="#ff3b4e"/><circle cx="18" cy="18" r="3.2" stroke="#ff3b4e"/><rect x="9.4" y="9.4" width="5.2" height="5.2" rx="1.6" fill="#f4f6fa" stroke="none"/>',
    'drone': '<circle cx="5.5" cy="6" r="3"/><circle cx="18.5" cy="6" r="3"/><circle cx="5.5" cy="18" r="3"/><circle cx="18.5" cy="18" r="3"/><path d="M7.6 8.1l2.4 2M16.4 8.1l-2.4 2M7.6 15.9l2.4-2M16.4 15.9l-2.4-2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1.5"/>'
  };

  function buildSprite() {
    var markup = '';
    Object.keys(GLYPHS).forEach(function (name) {
      markup += '<symbol id="sz-' + name + '" viewBox="0 0 24 24">' + GLYPHS[name] + '</symbol>';
    });
    var holder = doc.createElement('div');
    holder.innerHTML = '<svg xmlns="' + SVG_NS + '" width="0" height="0" aria-hidden="true" focusable="false">' + markup + '</svg>';
    var sprite = holder.firstChild;
    sprite.setAttribute('class', 'sz-sprite');
    sprite.style.position = 'absolute';
    sprite.style.width = '0';
    sprite.style.height = '0';
    sprite.style.overflow = 'hidden';
    return sprite;
  }

  var mounted = false;

  function mount() {
    if (mounted || !doc.body) {
      return;
    }
    mounted = true;
    doc.body.insertBefore(buildSprite(), doc.body.firstChild);
  }

  Strekoza.Icons = {
    names: Object.keys(GLYPHS),
    mount: mount,
    create: function (name, className) {
      var svg = doc.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', className || 'icon');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      var use = doc.createElementNS(SVG_NS, 'use');
      use.setAttribute('href', '#sz-' + name);
      svg.appendChild(use);
      return svg;
    }
  };

  if (doc.body) {
    mount();
  } else {
    doc.addEventListener('DOMContentLoaded', mount);
  }
})(window);
