/*
 * Strekoza VPN - words that come out of cipher and go back into it. Decoration only:
 * the words themselves are always in the page. Plain script, ES2017 max; load after
 * core.js and before app.js.
 *
 * window.Strekoza.Cipher = {
 *   decode(node, text, delay)   writes text into the node letter by letter: hex digits
 *                     run where a letter has not settled yet. The line keeps its width
 *                     from the first frame on. delay in seconds.
 *   createWire(node)  a line of LENGTH signs -> wire
 *     wire.show({ plain, share, busy })   the words; the part of them that is cipher,
 *                     0..1; how many digits change with every step, 0..1
 * }
 * Under prefers-reduced-motion both show the result at once.
 * In Node (unit tests) the file exports its pure parts.
 */
(function (global) {
  'use strict';

  var DIGITS = '0123456789ABCDEF';
  var LENGTH = 60;               // of a wire; what does not fit is cut off by app.css

  function randomDigit() {
    return DIGITS.charAt(Math.floor(Math.random() * 16));
  }

  /* ---- Letters that settle ----------------------------------------------------- */

  var STEP = 0.045;              // s between two digits in one place
  var FIRST = 0.06;              // s until the first letter settles
  var SPREAD = 0.26;             // s from the first letter to the last

  // When letter `index` of `count` settles
  function settleTime(index, count) {
    return FIRST + SPREAD * (count > 1 ? index / (count - 1) : 0);
  }

  /* ---- A line of text that turns into cipher -------------------------------------- */

  // The order in which the places turn: every one once, spread over the line
  function orderOf(count) {
    var order = [];
    var i;
    for (i = 0; i < count; i++) {
      order.push(i);
    }
    // The same mix every time, so that a line can be tested
    var seed = 7;
    for (i = count - 1; i > 0; i--) {
      seed = (seed * 16807) % 2147483647;
      var other = seed % (i + 1);
      var kept = order[i];
      order[i] = order[other];
      order[other] = kept;
    }
    return order;
  }

  // One picture of the line. turned: how many places are cipher; previous: the digits of
  // the last picture; busy: chance of a digit to change; pick() -> a digit
  function lineOf(plain, turned, order, previous, busy, chance, pick) {
    var line = '';
    for (var i = 0; i < order.length; i++) {
      if (order[i] >= turned) {
        line += plain.charAt(i) || ' ';
      } else if (i % 3 === 2) {
        line += ' ';             // pairs of digits
      } else {
        var last = previous.charAt(i);
        line += last && DIGITS.indexOf(last) !== -1 && chance() >= busy ? last : pick();
      }
    }
    return line;
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { DIGITS: DIGITS, settleTime: settleTime, orderOf: orderOf, lineOf: lineOf };
    return;
  }

  var Strekoza = global.Strekoza;
  var doc = global.document;

  function decode(node, text, delay) {
    if (node.strekozaDecode) {
      node.strekozaDecode();
    }
    if (Strekoza.Motion.reduced || !text) {
      node.textContent = text;
      return;
    }
    // The letters keep their places; a digit is drawn over each (.cx in app.css). Screen
    // readers get the whole words at once.
    var letters = [];
    var words = doc.createElement('i');
    words.className = 'sr-only';
    words.textContent = text;
    var picture = doc.createElement('i');
    picture.className = 'cx-words';
    picture.setAttribute('aria-hidden', 'true');
    node.textContent = '';
    node.appendChild(words);
    node.appendChild(picture);
    text.split('').forEach(function (letter) {
      if (!/[0-9A-Za-zА-яЁё]/.test(letter)) {
        picture.appendChild(doc.createTextNode(letter));
        return;
      }
      var place = doc.createElement('i');
      place.className = 'cx';
      place.textContent = letter;
      place.setAttribute('data-digit', randomDigit());
      picture.appendChild(place);
      letters.push(place);
    });
    var time = -(delay || 0);
    var owed = 0;
    var settled = 0;

    function end() {
      stop();
      node.strekozaDecode = null;
    }

    var stop = Strekoza.Ticker.add(function (dt) {
      time += dt;
      owed += dt;
      while (settled < letters.length && time >= settleTime(settled, letters.length)) {
        letters[settled].className = 'cx cx--ok';
        settled += 1;
      }
      if (settled === letters.length) {
        end();
        node.textContent = text;
        return;
      }
      if (owed >= STEP) {
        owed = 0;
        for (var i = settled; i < letters.length; i++) {
          letters[i].setAttribute('data-digit', randomDigit());
        }
      }
    });
    node.strekozaDecode = end;
  }

  function createWire(node) {
    var order = orderOf(LENGTH);
    var target = { plain: '', share: 0, busy: 0 };
    var turned = 0;
    var line = '';
    var owed = 0;
    var stop = null;
    var shown = false;

    function paint(chance) {
      line = lineOf(target.plain, Math.round(turned), order, line, chance, Math.random, randomDigit);
      node.textContent = line;
    }

    function refresh() {
      var goal = target.share * LENGTH;
      if (Strekoza.Motion.reduced || !shown) {
        turned = goal;
        paint(0);
        shown = true;
      }
      var moves = !Strekoza.Motion.reduced && (goal > 0 || turned > 0);
      if (moves && !stop) {
        stop = Strekoza.Ticker.add(tick);
      } else if (!moves && stop) {
        stop();
        stop = null;
      }
    }

    function tick(dt) {
      owed += dt;
      if (owed < 0.07) {
        return;
      }
      var goal = target.share * LENGTH;
      var way = LENGTH * owed / 0.7;
      owed = 0;
      turned = goal > turned ? Math.min(goal, turned + way) : Math.max(goal, turned - way);
      paint(target.busy);
      if (turned <= 0) {
        refresh();
      }
    }

    Strekoza.Motion.onChange(refresh);

    return {
      show: function (next) {
        var same = next.plain === target.plain;
        target = next;
        if (!same && !stop) {
          paint(0);
        }
        refresh();
      }
    };
  }

  Strekoza.Cipher = { decode: decode, createWire: createWire };
})(typeof window === 'undefined' ? this : window);
