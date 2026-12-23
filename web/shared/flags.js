/*
 * Strekoza VPN - round country flags. Plain script (no modules), ES2017 max.
 * Load after core.js (uses Strekoza.asset).
 *
 * Strekoza.Flags.url(cc) -> URL of a round SVG, relative to the page | null
 *     cc is a two-letter country code in any case; null: there is no such flag.
 *     The picture is transparent outside its circle. Use it as <img alt="">
 *     next to the country's name.
 * Strekoza.Flags.codes   the codes that have a flag: every country Geo knows.
 *
 * Pictures: circle-flags 2.8.3 by HatScripts, MIT (flags/LICENSE.txt).
 */
(function (global) {
  'use strict';

  var CODES = ('AE AM AT AU AZ BE BG BR BY CA CH CY CZ DE DK EE ES FI FR GB GE GR HK HU IE IL IN IS IT JP ' +
    'KR KZ LT LU LV MD NL NO PL PT RO RS RU SE SG SK TR UA US UZ ZA').split(' ');

  var Strekoza = global.Strekoza = global.Strekoza || {};

  Strekoza.Flags = {
    codes: CODES,
    url: function (cc) {
      var code = String(cc || '').toUpperCase();
      return CODES.indexOf(code) === -1 ? null : Strekoza.asset('flags/' + code.toLowerCase() + '.svg');
    }
  };
})(window);
