/*
 * Strekoza VPN - AmneziaWG config text for the manual setup page. Plain
 * script, ES2017 max; loadable in Node for tests.
 *
 * Strekoza.WgConf.validateEnrollment(response) -> normalised enrollment
 *     Checks the shape of a POST /api/v1/enroll answer before anything from it
 *     is written into a config. Throws an Error whose message is a code:
 *       'invalid_response'  malformed answer
 *       'awg_missing'       no "awg" object: the server sent no obfuscation
 *                           parameters, and a config without them must not exist
 *       'update_required'   "awg.v" names a parameter generation this page
 *                           does not know
 * Strekoza.WgConf.validateAwg(awg, mtu) -> normalised obfuscation profile
 *     The "awg" object alone, same errors. Generation 1 = the AmneziaWG 2.0
 *     subset: jc, jmin, jmax, s1..s4, h1..h4 and optional i1..i5. The patterns
 *     admit no CR, LF, '#', '=' or non-ASCII, so no value can add a line.
 * Strekoza.WgConf.build(privateKeyBase64, enrollment) -> config text
 *     [Interface] PrivateKey, Address, DNS, MTU, Jc, Jmin, Jmax, S1..S4,
 *     H1..H4, I1..I5 (when set); [Peer] PublicKey, PresharedKey (when present),
 *     Endpoint, AllowedIPs, PersistentKeepalive. LF line endings, each key once,
 *     no line for a number that is 0. This text is also the QR payload.
 */
(function (root) {
  'use strict';

  var KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;      // 32 bytes in base64
  var CIDR = /^[0-9a-fA-F:.]{2,45}\/\d{1,3}$/;
  var IP = /^[0-9a-fA-F:.]{2,45}$/;
  var ENDPOINT = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?):\d{1,5}$/;

  // "awg" object, generation 1
  var AWG_VERSION = 1;
  var AWG_KEYS = ['v', 'jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4', 'h1', 'h2', 'h3', 'h4', 'i1', 'i2', 'i3', 'i4', 'i5'];
  var HEADER_KEYS = ['h1', 'h2', 'h3', 'h4'];
  var PACKET_KEYS = ['i1', 'i2', 'i3', 'i4', 'i5'];
  var HEADER = /^(0|[1-9][0-9]{0,9})(?:-(0|[1-9][0-9]{0,9}))?$/;
  var PACKET = /^(?:<b 0x(?:[0-9a-f]{2}){1,256}>|<t>|<r [1-9][0-9]{0,2}>|<rc [1-9][0-9]{0,2}>|<rd [1-9][0-9]{0,2}>)+$/;
  var PACKET_TAG = /<b 0x([0-9a-f]+)>|<t>|<(?:r|rc|rd) ([0-9]+)>/g;
  var MAX_HEADER = 4294967295;
  var MAX_PACKET_TEXT = 600;
  var MAX_PACKET_BYTES = 1200;
  var MAX_OUTER_MTU = 1420;       // peer.mtu + s4 must not exceed it

  function fail(code) {
    throw new Error(code || 'invalid_response');
  }

  function label(value) {
    // Shown as text only; strip control characters and keep it short.
    return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : '';
  }

  function list(value, pattern, allowEmpty) {
    if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > 16) {
      fail();
    }
    value.forEach(function (item) {
      if (typeof item !== 'string' || !pattern.test(item)) {
        fail();
      }
    });
    return value.slice();
  }

  // A JSON number that is a safe integer: no strings, floats or exponent overflow
  function integer(value, min, max) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      fail();
    }
    return value;
  }

  // "lo-hi" or a single value, each a u32. Returns [lo, hi].
  function headerRange(value) {
    var match = typeof value === 'string' ? HEADER.exec(value) : null;
    if (!match) {
      fail();
    }
    var low = Number(match[1]);
    var high = match[2] === undefined ? low : Number(match[2]);
    if (low > MAX_HEADER || high > MAX_HEADER || low > high) {
      fail();
    }
    return [low, high];
  }

  // Size of the datagram an I-packet description produces
  function packetBytes(value) {
    var total = 0;
    var match;
    PACKET_TAG.lastIndex = 0;
    while ((match = PACKET_TAG.exec(value)) !== null) {
      total += match[1] ? match[1].length / 2 : match[2] ? Number(match[2]) : 4;
    }
    return total;
  }

  function validateAwg(awg, mtu) {
    if (awg === null || awg === undefined) {
      fail('awg_missing');
    }
    if (typeof awg !== 'object' || Array.isArray(awg)) {
      fail();
    }
    // The generation decides which rules apply, so it is looked at first
    if (typeof awg.v !== 'number' || !Number.isSafeInteger(awg.v)) {
      fail();
    }
    if (awg.v !== AWG_VERSION) {
      fail('update_required');
    }
    Object.keys(awg).forEach(function (key) {
      if (AWG_KEYS.indexOf(key) === -1) {
        fail();
      }
    });

    var out = {
      v: AWG_VERSION,
      jc: integer(awg.jc, 1, 16),
      jmin: integer(awg.jmin, 1, 1280),
      jmax: integer(awg.jmax, 1, 1280),
      s1: integer(awg.s1, 0, 150),
      s2: integer(awg.s2, 0, 150),
      s3: integer(awg.s3, 0, 64),
      s4: integer(awg.s4, 0, 32)
    };
    if (out.jmin >= out.jmax) {
      fail();
    }

    var ranges = HEADER_KEYS.map(function (key) {
      var range = headerRange(awg[key]);
      out[key] = awg[key];
      return range;
    });
    ranges.forEach(function (a, i) {
      ranges.forEach(function (b, j) {
        if (i < j && a[0] <= b[1] && b[0] <= a[1]) {
          fail();           // message types must be told apart
        }
      });
    });

    PACKET_KEYS.forEach(function (key) {
      var value = awg[key];
      if (value === undefined) {
        return;
      }
      if (typeof value !== 'string' || value.length > MAX_PACKET_TEXT || !PACKET.test(value) || packetBytes(value) > MAX_PACKET_BYTES) {
        fail();
      }
      out[key] = value;
    });

    // Handshake messages are recognised by length: the three must differ
    var sizes = [148 + out.s1, 92 + out.s2, 64 + out.s3];
    if (sizes[0] === sizes[1] || sizes[0] === sizes[2] || sizes[1] === sizes[2]) {
      fail();
    }
    if (typeof mtu !== 'number' || mtu + out.s4 > MAX_OUTER_MTU) {
      fail();
    }
    return out;
  }

  function validateEnrollment(response) {
    var peer = response && response.peer;
    var server = response && response.server;
    if (!peer || typeof peer !== 'object' || !server || typeof server !== 'object') {
      fail();
    }
    if (typeof peer.address !== 'string' || !CIDR.test(peer.address)) {
      fail();
    }
    var address6 = peer.address6 === null || peer.address6 === undefined ? null : peer.address6;
    if (address6 !== null && (typeof address6 !== 'string' || !CIDR.test(address6))) {
      fail();
    }
    if (typeof server.publicKey !== 'string' || !KEY.test(server.publicKey)) {
      fail();
    }
    if (typeof server.endpoint !== 'string' || !ENDPOINT.test(server.endpoint)) {
      fail();
    }
    var presharedKey = response.presharedKey === null || response.presharedKey === undefined ? null : response.presharedKey;
    if (presharedKey !== null && (typeof presharedKey !== 'string' || !KEY.test(presharedKey))) {
      fail();
    }
    var mtu = integer(peer.mtu, 576, 9000);
    return {
      address: peer.address,
      address6: address6,
      dns: list(peer.dns, IP, true),
      mtu: mtu,
      awg: validateAwg(response.awg, mtu),
      serverPublicKey: server.publicKey,
      endpoint: server.endpoint,
      allowedIPs: list(server.allowedIPs, CIDR, false),
      persistentKeepalive: integer(server.persistentKeepalive, 0, 65535),
      presharedKey: presharedKey,
      serverName: label(server.name),
      serverLocation: label(server.location)
    };
  }

  function build(privateKey, enrollment) {
    if (typeof privateKey !== 'string' || !KEY.test(privateKey)) {
      throw new TypeError('private key must be 32 bytes in base64');
    }
    var lines = [
      '[Interface]',
      'PrivateKey = ' + privateKey,
      'Address = ' + [enrollment.address, enrollment.address6].filter(Boolean).join(', ')
    ];
    if (enrollment.dns.length) {
      lines.push('DNS = ' + enrollment.dns.join(', '));
    }
    lines.push('MTU = ' + enrollment.mtu);

    // Obfuscation block: numbers through String(), validated strings unchanged
    var awg = enrollment.awg;
    if (!awg || awg.v !== AWG_VERSION) {
      throw new TypeError('enrollment has no validated awg profile');
    }
    [['Jc', awg.jc], ['Jmin', awg.jmin], ['Jmax', awg.jmax], ['S1', awg.s1], ['S2', awg.s2], ['S3', awg.s3], ['S4', awg.s4]].forEach(function (pair) {
      if (pair[1] !== 0) {
        lines.push(pair[0] + ' = ' + String(pair[1]));
      }
    });
    HEADER_KEYS.concat(PACKET_KEYS).forEach(function (key) {
      if (awg[key] !== undefined) {
        lines.push(key.toUpperCase() + ' = ' + awg[key]);
      }
    });

    lines.push('', '[Peer]', 'PublicKey = ' + enrollment.serverPublicKey);
    if (enrollment.presharedKey) {
      lines.push('PresharedKey = ' + enrollment.presharedKey);
    }
    lines.push('Endpoint = ' + enrollment.endpoint, 'AllowedIPs = ' + enrollment.allowedIPs.join(', '));
    if (enrollment.persistentKeepalive > 0) {
      lines.push('PersistentKeepalive = ' + enrollment.persistentKeepalive);
    }
    return lines.join('\n') + '\n';
  }

  var api = { validateEnrollment: validateEnrollment, validateAwg: validateAwg, build: build };

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.Strekoza = root.Strekoza || {};
    root.Strekoza.WgConf = api;
  }
})(typeof self !== 'undefined' ? self : globalThis);
