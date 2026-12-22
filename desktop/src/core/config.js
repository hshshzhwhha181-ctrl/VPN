'use strict';

// Renders the wg-quick style config. Every value is re-validated here, so the
// text can only ever contain the fixed set of keys below.

const crypto = require('node:crypto');
const { isKey, normalizeEnrollment } = require('./validate');

function renderConfig({ privateKey, enrollment }) {
  if (!isKey(privateKey)) throw new TypeError('invalid private key');
  const { peer, server, presharedKey } = normalizeEnrollment(enrollment);

  const lines = [
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${[peer.address, peer.address6].filter(Boolean).join(', ')}`,
  ];
  if (peer.dns.length > 0) lines.push(`DNS = ${peer.dns.join(', ')}`);
  lines.push(`MTU = ${peer.mtu}`, '', '[Peer]', `PublicKey = ${server.publicKey}`);
  if (presharedKey) lines.push(`PresharedKey = ${presharedKey}`);
  lines.push(`Endpoint = ${server.endpoint}`, `AllowedIPs = ${server.allowedIPs.join(', ')}`);
  if (server.persistentKeepalive > 0) lines.push(`PersistentKeepalive = ${server.persistentKeepalive}`);
  return `${lines.join('\n')}\n`;
}

/** Stable fingerprint used to tell whether the installed config is current. */
function configFingerprint(configText) {
  return crypto.createHash('sha256').update(configText).digest('hex');
}

module.exports = { renderConfig, configFingerprint };
