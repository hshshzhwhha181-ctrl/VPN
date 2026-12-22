/*
 * Strekoza VPN - WireGuard config text for the manual setup page. Plain
 * script, ES2017 max; loadable in Node for tests.
 *
 * Strekoza.WgConf.validateEnrollment(response) -> normalised enrollment
 *     Checks the shape of a POST /api/v1/enroll answer before anything from it
 *     is written into a config. Throws Error('invalid_response') otherwise.
 * Strekoza.WgConf.build(privateKeyBase64, enrollment) -> config text
 *     [Interface] PrivateKey, Address, DNS, MTU; [Peer] PublicKey,
 *     PresharedKey (when present), AllowedIPs, Endpoint, PersistentKeepalive.
 */
(function (root) {
  'use strict';

  var KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;      // 32 bytes in base64
  var CIDR = /^[0-9a-fA-F:.]{2,45}\/\d{1,3}$/;
  var IP = /^[0-9a-fA-F:.]{2,45}$/;
  var ENDPOINT = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?):\d{1,5}$/;

  function fail() {
    throw new Error('invalid_response');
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

  function integer(value, min, max) {
    if (typeof value !== 'number' || Math.floor(value) !== value || value < min || value > max) {
      fail();
    }
    return value;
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
    return {
      address: peer.address,
      address6: address6,
      dns: list(peer.dns, IP, true),
      mtu: integer(peer.mtu, 576, 9000),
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
    lines.push('MTU = ' + enrollment.mtu, '', '[Peer]', 'PublicKey = ' + enrollment.serverPublicKey);
    if (enrollment.presharedKey) {
      lines.push('PresharedKey = ' + enrollment.presharedKey);
    }
    lines.push('AllowedIPs = ' + enrollment.allowedIPs.join(', '), 'Endpoint = ' + enrollment.endpoint);
    if (enrollment.persistentKeepalive > 0) {
      lines.push('PersistentKeepalive = ' + enrollment.persistentKeepalive);
    }
    return lines.join('\n') + '\n';
  }

  var api = { validateEnrollment: validateEnrollment, build: build };

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.Strekoza = root.Strekoza || {};
    root.Strekoza.WgConf = api;
  }
})(typeof self !== 'undefined' ? self : globalThis);
