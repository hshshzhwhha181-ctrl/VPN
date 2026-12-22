/*
 * Strekoza VPN - X25519 (RFC 7748) for the manual setup page. Plain script,
 * ES2017 max; also loadable in Node for tests (module.exports).
 *
 * Strekoza.X25519 = {
 *   generateKeyPair() -> Promise<{ privateKey: Uint8Array(32), publicKey: Uint8Array(32),
 *                                  source: 'webcrypto' | 'js' }>
 *       WebCrypto X25519 when the browser has it (secure contexts only),
 *       otherwise crypto.getRandomValues + the pure-JS ladder below.
 *       The private key is returned clamped, exactly like `wg genkey`.
 *   scalarMult(scalar32, u32) -> Uint8Array(32)     RFC 7748 X25519(k, u)
 *   publicKey(private32)     -> Uint8Array(32)     X25519(k, 9)
 *   clamp(bytes32)           -> Uint8Array(32)     clamped copy
 *   toBase64(bytes) / fromBase64(text)
 * }
 *
 * The field arithmetic is the TweetNaCl construction: elements of GF(2^255-19)
 * as 16 limbs of 16 bits held in doubles, Montgomery ladder with constant-time
 * conditional swaps.
 */
(function (root) {
  'use strict';

  /* ---- Field arithmetic in GF(2^255 - 19) -------------------------------- */

  function gf(init) {
    var r = new Float64Array(16);
    if (init) {
      for (var i = 0; i < init.length; i++) {
        r[i] = init[i];
      }
    }
    return r;
  }

  var A24 = gf([0xdb41, 1]); // 121665

  function carry(o) {
    var c = 1;
    for (var i = 0; i < 16; i++) {
      var v = o[i] + c + 65535;
      c = Math.floor(v / 65536);
      o[i] = v - c * 65536;
    }
    o[0] += c - 1 + 37 * (c - 1);
  }

  // Swaps p and q when bit is 1, without branching on the bit.
  function cswap(p, q, bit) {
    var mask = ~(bit - 1);
    for (var i = 0; i < 16; i++) {
      var t = mask & (p[i] ^ q[i]);
      p[i] ^= t;
      q[i] ^= t;
    }
  }

  function add(o, a, b) {
    for (var i = 0; i < 16; i++) {
      o[i] = a[i] + b[i];
    }
  }

  function sub(o, a, b) {
    for (var i = 0; i < 16; i++) {
      o[i] = a[i] - b[i];
    }
  }

  function mul(o, a, b) {
    var t = new Float64Array(31);
    var i;
    var j;
    for (i = 0; i < 16; i++) {
      for (j = 0; j < 16; j++) {
        t[i + j] += a[i] * b[j];
      }
    }
    for (i = 0; i < 15; i++) {
      t[i] += 38 * t[i + 16];
    }
    for (i = 0; i < 16; i++) {
      o[i] = t[i];
    }
    carry(o);
    carry(o);
  }

  function square(o, a) {
    mul(o, a, a);
  }

  // o = a^(p-2) = 1/a
  function invert(o, a) {
    var c = gf(a);
    for (var bit = 253; bit >= 0; bit--) {
      square(c, c);
      if (bit !== 2 && bit !== 4) {
        mul(c, c, a);
      }
    }
    for (var i = 0; i < 16; i++) {
      o[i] = c[i];
    }
  }

  function unpack(bytes) {
    var o = gf();
    for (var i = 0; i < 16; i++) {
      o[i] = bytes[2 * i] + (bytes[2 * i + 1] << 8);
    }
    o[15] &= 0x7fff; // RFC 7748: the top bit of u is ignored
    return o;
  }

  // Fully reduces n modulo p and serialises it little-endian.
  function pack(n) {
    var out = new Uint8Array(32);
    var m = gf();
    var t = gf(n);
    var i;
    carry(t);
    carry(t);
    carry(t);
    for (var round = 0; round < 2; round++) {
      m[0] = t[0] - 0xffed;
      for (i = 1; i < 15; i++) {
        m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
        m[i - 1] &= 0xffff;
      }
      m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
      var borrow = (m[15] >> 16) & 1;
      m[14] &= 0xffff;
      cswap(t, m, 1 - borrow);
    }
    for (i = 0; i < 16; i++) {
      out[2 * i] = t[i] & 0xff;
      out[2 * i + 1] = t[i] >> 8;
    }
    return out;
  }

  /* ---- X25519 ------------------------------------------------------------ */

  function requireBytes(value, name) {
    if (!(value instanceof Uint8Array) || value.length !== 32) {
      throw new TypeError(name + ' must be a Uint8Array of 32 bytes');
    }
  }

  function clamp(bytes) {
    requireBytes(bytes, 'key');
    var k = new Uint8Array(bytes);
    k[0] &= 248;
    k[31] = (k[31] & 127) | 64;
    return k;
  }

  function scalarMult(scalar, u) {
    requireBytes(scalar, 'scalar');
    requireBytes(u, 'u');
    var k = clamp(scalar);
    var x1 = unpack(u);
    var a = gf([1]);
    var b = gf(x1);
    var c = gf();
    var d = gf([1]);
    var e = gf();
    var f = gf();
    for (var i = 254; i >= 0; i--) {
      var bit = (k[i >>> 3] >>> (i & 7)) & 1;
      cswap(a, b, bit);
      cswap(c, d, bit);
      add(e, a, c);
      sub(a, a, c);
      add(c, b, d);
      sub(b, b, d);
      square(d, e);
      square(f, a);
      mul(a, c, a);
      mul(c, b, e);
      add(e, a, c);
      sub(a, a, c);
      square(b, a);
      sub(c, d, f);
      mul(a, c, A24);
      add(a, a, d);
      mul(c, c, a);
      mul(a, d, f);
      mul(d, b, x1);
      square(b, e);
      cswap(a, b, bit);
      cswap(c, d, bit);
    }
    invert(c, c);
    mul(a, a, c);
    return pack(a);
  }

  var BASE_POINT = new Uint8Array(32);
  BASE_POINT[0] = 9;

  function publicKey(privateKey) {
    return scalarMult(privateKey, BASE_POINT);
  }

  /* ---- Base64 ------------------------------------------------------------ */

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function toBase64(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var b0 = bytes[i];
      var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
      var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += B64[b0 >> 2] + B64[((b0 & 3) << 4) | (b1 >> 4)];
      out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      out += i + 2 < bytes.length ? B64[b2 & 63] : '=';
    }
    return out;
  }

  function fromBase64(text) {
    if (typeof text !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
      throw new TypeError('invalid base64');
    }
    var clean = text.replace(/=+$/, '');
    var out = new Uint8Array(Math.floor(clean.length * 3 / 4));
    var buffer = 0;
    var bits = 0;
    var index = 0;
    for (var i = 0; i < clean.length; i++) {
      buffer = (buffer << 6) | B64.indexOf(clean[i]);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[index++] = (buffer >> bits) & 0xff;
      }
    }
    return out;
  }

  /* ---- Key generation ---------------------------------------------------- */

  // PKCS#8 wrapper of an X25519 private key: this 16-byte header + 32 key bytes.
  var PKCS8_PREFIX = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20];

  function generateWithWebCrypto(subtle) {
    return subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']).then(function (pair) {
      return Promise.all([subtle.exportKey('pkcs8', pair.privateKey), subtle.exportKey('raw', pair.publicKey)]);
    }).then(function (exported) {
      var pkcs8 = new Uint8Array(exported[0]);
      var raw = new Uint8Array(exported[1]);
      var prefixOk = pkcs8.length === 48 && PKCS8_PREFIX.every(function (byte, i) { return pkcs8[i] === byte; });
      if (!prefixOk || raw.length !== 32) {
        throw new Error('unexpected X25519 key encoding');
      }
      return { privateKey: clamp(pkcs8.subarray(16)), publicKey: raw, source: 'webcrypto' };
    });
  }

  function generateWithJs(cryptoObject) {
    var privateKey = clamp(cryptoObject.getRandomValues(new Uint8Array(32)));
    return { privateKey: privateKey, publicKey: publicKey(privateKey), source: 'js' };
  }

  function generateKeyPair(cryptoObject) {
    var c = cryptoObject || root.crypto;
    if (!c || typeof c.getRandomValues !== 'function') {
      return Promise.reject(new Error('no secure random source'));
    }
    if (!c.subtle || typeof c.subtle.generateKey !== 'function') {
      return Promise.resolve().then(function () { return generateWithJs(c); });
    }
    // Browsers without X25519 in WebCrypto reject with NotSupportedError.
    return generateWithWebCrypto(c.subtle).catch(function () { return generateWithJs(c); });
  }

  var api = {
    generateKeyPair: generateKeyPair,
    scalarMult: scalarMult,
    publicKey: publicKey,
    clamp: clamp,
    toBase64: toBase64,
    fromBase64: fromBase64
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.Strekoza = root.Strekoza || {};
    root.Strekoza.X25519 = api;
  }
})(typeof self !== 'undefined' ? self : globalThis);
