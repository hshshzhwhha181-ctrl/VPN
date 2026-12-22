/*
 * Strekoza VPN - compact QR Code encoder (ISO/IEC 18004 model 2) for the
 * manual setup page. Plain script, ES2017 max; loadable in Node for tests.
 *
 * Strekoza.QR.encode(data, { ecc: 'M' | 'L' }) -> {
 *   version,            1..40, the smallest that fits
 *   size,               modules per side (17 + 4 * version)
 *   ecc, mask,
 *   get(x, y) -> bool   true = dark module
 * }
 *   data: string (encoded as UTF-8) or Uint8Array. Byte mode only.
 *   Throws RangeError when the data does not fit into version 40.
 *
 * Strekoza.QR.toPath(qr, border) -> SVG path data for the dark modules in a
 *   (size + 2 * border) square grid, one unit per module (default border 4).
 */
(function (root) {
  'use strict';

  // Index = version - 1.
  var ECC_PER_BLOCK = {
    L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28,
      28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
      26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28]
  };
  var BLOCKS = {
    L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8,
      8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
      17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49]
  };
  var FORMAT_BITS = { L: 1, M: 0 };

  /* ---- Reed-Solomon over GF(2^8), polynomial 0x11D ----------------------- */

  var EXP = new Uint8Array(510);
  var LOG = new Uint8Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = EXP[i + 255] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) {
        x ^= 0x11d;
      }
    }
  })();

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  }

  // Coefficients of prod(x - a^i), i = 0..degree-1, highest power first, leading 1 dropped.
  function rsDivisor(degree) {
    var poly = new Uint8Array(degree);
    poly[degree - 1] = 1;
    var rootValue = 1;
    for (var i = 0; i < degree; i++) {
      for (var j = 0; j < degree; j++) {
        poly[j] = gfMul(poly[j], rootValue);
        if (j + 1 < degree) {
          poly[j] ^= poly[j + 1];
        }
      }
      rootValue = gfMul(rootValue, 2);
    }
    return poly;
  }

  function rsRemainder(data, divisor) {
    var result = new Uint8Array(divisor.length);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ result[0];
      result.copyWithin(0, 1);
      result[result.length - 1] = 0;
      for (var j = 0; j < divisor.length; j++) {
        result[j] ^= gfMul(divisor[j], factor);
      }
    }
    return result;
  }

  /* ---- Symbol geometry --------------------------------------------------- */

  function alignmentPositions(version) {
    if (version === 1) {
      return [];
    }
    var count = Math.floor(version / 7) + 2;
    var size = version * 4 + 17;
    var step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
    var result = [6];
    for (var pos = size - 7; result.length < count; pos -= step) {
      result.splice(1, 0, pos);
    }
    return result;
  }

  // Modules left for data + error correction after all function patterns.
  function rawDataModules(version) {
    var result = (16 * version + 128) * version + 64;
    if (version >= 2) {
      var count = Math.floor(version / 7) + 2;
      result -= (25 * count - 10) * count - 55;
      if (version >= 7) {
        result -= 36;
      }
    }
    return result;
  }

  function dataCodewords(version, ecc) {
    return Math.floor(rawDataModules(version) / 8) - ECC_PER_BLOCK[ecc][version - 1] * BLOCKS[ecc][version - 1];
  }

  function countBits(version) {
    return version < 10 ? 8 : 16;
  }

  /* ---- Data stream ------------------------------------------------------- */

  function buildCodewords(bytes, version, ecc) {
    var capacity = dataCodewords(version, ecc);
    var out = new Uint8Array(capacity);
    var bitLength = 0;

    function append(value, length) {
      for (var i = length - 1; i >= 0; i--) {
        if ((value >>> i) & 1) {
          out[bitLength >>> 3] |= 0x80 >>> (bitLength & 7);
        }
        bitLength++;
      }
    }

    append(4, 4); // byte mode
    append(bytes.length, countBits(version));
    for (var i = 0; i < bytes.length; i++) {
      append(bytes[i], 8);
    }
    // Terminator (up to four zero bits) and zero fill to a byte boundary are
    // already there because the buffer starts zeroed; then the pad bytes.
    bitLength = Math.min(capacity * 8, bitLength + 4);
    var used = Math.ceil(bitLength / 8);
    for (var pad = 0xec; used < capacity; used++, pad ^= 0xec ^ 0x11) {
      out[used] = pad;
    }
    return out;
  }

  // Splits data into blocks, appends RS codewords and interleaves everything.
  function addErrorCorrection(data, version, ecc) {
    var blockCount = BLOCKS[ecc][version - 1];
    var eccLength = ECC_PER_BLOCK[ecc][version - 1];
    var rawCodewords = Math.floor(rawDataModules(version) / 8);
    var shortBlocks = blockCount - rawCodewords % blockCount;
    var shortLength = Math.floor(rawCodewords / blockCount) - eccLength; // data bytes in a short block
    var divisor = rsDivisor(eccLength);
    var blocks = [];
    var offset = 0;
    for (var b = 0; b < blockCount; b++) {
      var length = shortLength + (b < shortBlocks ? 0 : 1);
      var chunk = data.subarray(offset, offset + length);
      offset += length;
      blocks.push({ data: chunk, ecc: rsRemainder(chunk, divisor) });
    }

    var result = new Uint8Array(rawCodewords);
    var index = 0;
    var i;
    for (i = 0; i <= shortLength; i++) {
      blocks.forEach(function (block) {
        if (i < block.data.length) {
          result[index++] = block.data[i];
        }
      });
    }
    for (i = 0; i < eccLength; i++) {
      blocks.forEach(function (block) {
        result[index++] = block.ecc[i];
      });
    }
    return result;
  }

  /* ---- Matrix ------------------------------------------------------------ */

  var MASKS = [
    function (x, y) { return (x + y) % 2 === 0; },
    function (x, y) { return y % 2 === 0; },
    function (x) { return x % 3 === 0; },
    function (x, y) { return (x + y) % 3 === 0; },
    function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; },
    function (x, y) { return x * y % 2 + x * y % 3 === 0; },
    function (x, y) { return (x * y % 2 + x * y % 3) % 2 === 0; },
    function (x, y) { return ((x + y) % 2 + x * y % 3) % 2 === 0; }
  ];

  function createMatrix(version) {
    var size = version * 4 + 17;
    var modules = new Uint8Array(size * size);
    var reserved = new Uint8Array(size * size);

    function setFunction(x, y, dark) {
      modules[y * size + x] = dark ? 1 : 0;
      reserved[y * size + x] = 1;
    }

    function finder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var x = cx + dx;
          var y = cy + dy;
          if (x >= 0 && x < size && y >= 0 && y < size) {
            var distance = Math.max(Math.abs(dx), Math.abs(dy));
            setFunction(x, y, distance !== 2 && distance !== 4);
          }
        }
      }
    }

    function alignment(cx, cy) {
      for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
          setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }

    var i;
    for (i = 0; i < size; i++) {
      setFunction(6, i, i % 2 === 0);
      setFunction(i, 6, i % 2 === 0);
    }
    finder(3, 3);
    finder(size - 4, 3);
    finder(3, size - 4);

    var positions = alignmentPositions(version);
    var last = positions.length - 1;
    positions.forEach(function (cy, row) {
      positions.forEach(function (cx, column) {
        var onFinder = (row === 0 && column === 0) || (row === 0 && column === last) || (row === last && column === 0);
        if (!onFinder) {
          alignment(cx, cy);
        }
      });
    });

    if (version >= 7) {
      var remainder = version;
      for (i = 0; i < 12; i++) {
        remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
      }
      var bits = (version << 12) | remainder;
      for (i = 0; i < 18; i++) {
        var dark = ((bits >>> i) & 1) === 1;
        var a = size - 11 + i % 3;
        var b = Math.floor(i / 3);
        setFunction(a, b, dark);
        setFunction(b, a, dark);
      }
    }

    return { size: size, modules: modules, reserved: reserved, setFunction: setFunction };
  }

  function drawFormat(matrix, ecc, mask) {
    var size = matrix.size;
    var data = (FORMAT_BITS[ecc] << 3) | mask;
    var remainder = data;
    var i;
    for (i = 0; i < 10; i++) {
      remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    }
    var bits = ((data << 10) | remainder) ^ 0x5412;

    function bit(index) {
      return ((bits >>> index) & 1) === 1;
    }

    for (i = 0; i <= 5; i++) {
      matrix.setFunction(8, i, bit(i));
    }
    matrix.setFunction(8, 7, bit(6));
    matrix.setFunction(8, 8, bit(7));
    matrix.setFunction(7, 8, bit(8));
    for (i = 9; i < 15; i++) {
      matrix.setFunction(14 - i, 8, bit(i));
    }
    for (i = 0; i < 8; i++) {
      matrix.setFunction(size - 1 - i, 8, bit(i));
    }
    for (i = 8; i < 15; i++) {
      matrix.setFunction(8, size - 15 + i, bit(i));
    }
    matrix.setFunction(8, size - 8, true);
  }

  // Zigzag placement of the interleaved codewords, two columns at a time from the right.
  function placeData(matrix, codewords) {
    var size = matrix.size;
    var index = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) {
        right = 5;
      }
      for (var vertical = 0; vertical < size; vertical++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j;
          var upward = ((right + 1) & 2) === 0;
          var y = upward ? size - 1 - vertical : vertical;
          var at = y * size + x;
          if (!matrix.reserved[at] && index < codewords.length * 8) {
            matrix.modules[at] = (codewords[index >>> 3] >>> (7 - (index & 7))) & 1;
            index++;
          }
        }
      }
    }
  }

  function applyMask(matrix, mask) {
    var size = matrix.size;
    var test = MASKS[mask];
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        var at = y * size + x;
        if (!matrix.reserved[at] && test(x, y)) {
          matrix.modules[at] ^= 1;
        }
      }
    }
  }

  // Penalty score of ISO/IEC 18004 section 7.8.3 (lower is better).
  function penalty(matrix) {
    var size = matrix.size;
    var modules = matrix.modules;
    var score = 0;
    var dark = 0;
    var x;
    var y;

    function lineScore(get) {
      var total = 0;
      var run = 1;
      var history = get(0);
      for (var i = 1; i < size; i++) {
        var value = get(i);
        if (value === get(i - 1)) {
          run++;
          if (run === 5) {
            total += 3;
          } else if (run > 5) {
            total++;
          }
        } else {
          run = 1;
        }
        // Finder-like pattern 1:1:3:1:1 with four light modules on one side
        history = ((history << 1) | value) & 0x7ff;
        if (i >= 10 && (history === 0x5d0 || history === 0x05d)) {
          total += 40;
        }
      }
      return total;
    }

    for (y = 0; y < size; y++) {
      score += lineScore(function (i) { return modules[y * size + i]; });
    }
    for (x = 0; x < size; x++) {
      score += lineScore(function (i) { return modules[i * size + x]; });
    }
    for (y = 0; y < size; y++) {
      for (x = 0; x < size; x++) {
        var value = modules[y * size + x];
        dark += value;
        if (x + 1 < size && y + 1 < size &&
            value === modules[y * size + x + 1] &&
            value === modules[(y + 1) * size + x] &&
            value === modules[(y + 1) * size + x + 1]) {
          score += 3;
        }
      }
    }
    var total = size * size;
    score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
    return score;
  }

  /* ---- Public API -------------------------------------------------------- */

  function encode(data, options) {
    var ecc = (options && options.ecc) || 'M';
    if (!FORMAT_BITS.hasOwnProperty(ecc)) {
      throw new RangeError('unsupported error correction level: ' + ecc);
    }
    var bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('data must be a string or a Uint8Array');
    }

    var version = 1;
    while (version <= 40 && 4 + countBits(version) + bytes.length * 8 > dataCodewords(version, ecc) * 8) {
      version++;
    }
    if (version > 40) {
      throw new RangeError('data too long for a QR code: ' + bytes.length + ' bytes');
    }

    var codewords = addErrorCorrection(buildCodewords(bytes, version, ecc), version, ecc);
    var matrix = createMatrix(version);
    drawFormat(matrix, ecc, 0); // reserves the format area before data placement
    placeData(matrix, codewords);

    var bestMask = 0;
    var bestScore = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      applyMask(matrix, mask);
      drawFormat(matrix, ecc, mask);
      var score = penalty(matrix);
      if (score < bestScore) {
        bestScore = score;
        bestMask = mask;
      }
      applyMask(matrix, mask); // XOR again to undo
    }
    applyMask(matrix, bestMask);
    drawFormat(matrix, ecc, bestMask);

    var size = matrix.size;
    var modules = matrix.modules;
    return {
      version: version,
      size: size,
      ecc: ecc,
      mask: bestMask,
      get: function (x, y) {
        return x >= 0 && x < size && y >= 0 && y < size && modules[y * size + x] === 1;
      }
    };
  }

  function toPath(qr, border) {
    var quiet = typeof border === 'number' ? border : 4;
    var parts = [];
    for (var y = 0; y < qr.size; y++) {
      for (var x = 0; x < qr.size; x++) {
        if (!qr.get(x, y)) {
          continue;
        }
        // Merge horizontal runs into one rectangle
        var start = x;
        while (x + 1 < qr.size && qr.get(x + 1, y)) {
          x++;
        }
        parts.push('M' + (start + quiet) + ' ' + (y + quiet) + 'h' + (x - start + 1) + 'v1h-' + (x - start + 1) + 'z');
      }
    }
    return parts.join('');
  }

  var api = { encode: encode, toPath: toPath };

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.Strekoza = root.Strekoza || {};
    root.Strekoza.QR = api;
  }
})(typeof self !== 'undefined' ? self : globalThis);
