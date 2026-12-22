'use strict';

// Renders the awg-quick style config (AmneziaWG). Every value is re-validated
// here, so the text can only ever contain the fixed set of keys below.
//
// The layout is the one every AmneziaWG parser was checked against: LF line
// endings, "Key = value", each key once, no comments, the obfuscation keys
// between MTU and the blank line, and no key with the value 0 (some engines
// reject a zero, others silently drop it).

const crypto = require('node:crypto');
const { isKey, normalizeEnrollment } = require('./validate');

const AWG_NUMBER_LINES = [['Jc', 'jc'], ['Jmin', 'jmin'], ['Jmax', 'jmax'], ['S1', 's1'], ['S2', 's2'], ['S3', 's3'], ['S4', 's4']];
const AWG_TEXT_LINES = [
  ['H1', 'h1'], ['H2', 'h2'], ['H3', 'h3'], ['H4', 'h4'],
  ['I1', 'i1'], ['I2', 'i2'], ['I3', 'i3'], ['I4', 'i4'], ['I5', 'i5'],
];

function renderConfig({ privateKey, enrollment }) {
  if (!isKey(privateKey)) throw new TypeError('invalid private key');
  const { peer, server, presharedKey, awg } = normalizeEnrollment(enrollment);

  const lines = [
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${[peer.address, peer.address6].filter(Boolean).join(', ')}`,
  ];
  if (peer.dns.length > 0) lines.push(`DNS = ${peer.dns.join(', ')}`);
  lines.push(`MTU = ${peer.mtu}`);
  for (const [key, field] of AWG_NUMBER_LINES) {
    if (awg[field] !== 0) lines.push(`${key} = ${String(awg[field])}`);
  }
  for (const [key, field] of AWG_TEXT_LINES) {
    if (awg[field] !== undefined) lines.push(`${key} = ${awg[field]}`);
  }
  lines.push('', '[Peer]', `PublicKey = ${server.publicKey}`);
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
