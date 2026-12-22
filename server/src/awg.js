// AmneziaWG obfuscation profile, generation "v1" (the AWG 2.0 parameter
// subset every supported client engine understands): junk packets before a
// handshake (Jc, Jmin, Jmax), random prefixes on every message type (S1..S4),
// message type ranges instead of the constants 1..4 (H1..H4) and optional
// "signature" datagrams (I1..I5).
//
// One profile belongs to one server. S1..S4 and H1..H4 must be identical on
// both ends and are baked into every issued client configuration, so the
// profile is generated once, kept in the state file and never changed silently.

import { randomInt } from 'node:crypto';

export const AWG_PROTOCOL = 'amneziawg';
export const AWG_PROFILE_VERSION = 1;

// Sizes of the stock WireGuard handshake initiation, response and cookie reply,
// and of an empty transport message; 16 is the transport padding granularity.
const INIT_SIZE = 148;
const RESPONSE_SIZE = 92;
const COOKIE_SIZE = 64;
const TRANSPORT_SIZE = 32;
const TRANSPORT_BLOCK = 16;
// 32 bytes of WireGuard framing, 8 of UDP and 40 of IPv6 around an inner packet.
const MAX_MTU_PLUS_S4 = 1420;

const NUMBER_KEYS = ['jc', 'jmin', 'jmax', 's1', 's2', 's3', 's4'];
const HEADER_KEYS = ['h1', 'h2', 'h3', 'h4'];
export const SIGNATURE_KEYS = Object.freeze(['i1', 'i2', 'i3', 'i4', 'i5']);
const REQUIRED_KEYS = ['v', ...NUMBER_KEYS, ...HEADER_KEYS];
const KNOWN_KEYS = new Set([...REQUIRED_KEYS, ...SIGNATURE_KEYS]);

const NUMBER_RANGES = {
  jc: [1, 16],
  jmin: [1, 1280],
  jmax: [1, 1280],
  s1: [0, 150],
  s2: [0, 150],
  s3: [0, 64],
  s4: [0, 32],
};
const MAX_HEADER = 4294967295;
const HEADER_RE = /^(0|[1-9][0-9]{0,9})(-(0|[1-9][0-9]{0,9}))?$/;
const MAX_SIGNATURE_LENGTH = 600;
const MAX_SIGNATURE_DATAGRAM = 1200;
const SIGNATURE_RE =
  /^(<b 0x([0-9a-f]{2}){1,256}>|<t>|<r [1-9][0-9]{0,2}>|<rc [1-9][0-9]{0,2}>|<rd [1-9][0-9]{0,2}>)+$/;
const SIGNATURE_TAG_RE = /<(b|t|r|rc|rd)(?: (?:0x([0-9a-f]+)|([0-9]+)))?>/g;

// The message is shown to the server owner, hence Russian.
export class AwgProfileError extends Error {}

const randomInclusive = (low, high) => randomInt(low, high + 1);

// The generator's own rules on top of the validation below:
//  1. the three handshake messages have pairwise different lengths;
//  2. none of them has the length of a stock WireGuard handshake message;
//  3. a transport packet (32 + S4 + 16k bytes) can never be as long as a
//     handshake message. The receiver looks at the length first and then
//     reads the type field at the handshake offset; with a type RANGE the
//     ciphertext found there falls into the range often enough to get data
//     packets of that length dropped as broken handshakes.
export function paddingsOk({ s1, s2, s3, s4 }) {
  const sizes = [INIT_SIZE + s1, RESPONSE_SIZE + s2, COOKIE_SIZE + s3];
  if (new Set(sizes).size !== sizes.length) return false;
  if (sizes.some((size) => size === INIT_SIZE || size === RESPONSE_SIZE || size === COOKIE_SIZE)) return false;
  return sizes.every((size) => (size - TRANSPORT_SIZE - s4) % TRANSPORT_BLOCK !== 0);
}

export function generateAwgProfile() {
  let paddings;
  do {
    paddings = {
      s1: randomInclusive(15, 150),
      s2: randomInclusive(15, 150),
      s3: randomInclusive(15, 64),
      s4: randomInclusive(12, 24),
    };
  } while (!paddingsOk(paddings));

  // Four disjoint type ranges: [5, 2^31 - 1] is cut into four equal slots and
  // each slot holds one range 2^24..2^28 values wide.
  const low = 5;
  const high = 2147483647;
  const slot = Math.floor((high - low + 1) / 4);
  const headers = [0, 1, 2, 3].map((index) => {
    const width = randomInclusive(1 << 24, 1 << 28);
    const start = low + index * slot + randomInclusive(0, slot - width);
    return `${start}-${start + width - 1}`;
  });
  // Shuffled, so that H1..H4 are not in ascending order.
  for (let i = headers.length - 1; i > 0; i -= 1) {
    const j = randomInclusive(0, i);
    [headers[i], headers[j]] = [headers[j], headers[i]];
  }

  const jmin = randomInclusive(8, 40);
  return {
    v: AWG_PROFILE_VERSION,
    jc: randomInclusive(4, 8),
    jmin,
    jmax: jmin + randomInclusive(40, 120),
    ...paddings,
    h1: headers[0],
    h2: headers[1],
    h3: headers[2],
    h4: headers[3],
  };
}

// The grammar excludes CR, LF, "#", "=" and everything non-ASCII, so a value
// that passes can be written into a config file or UAPI text as is.
export function isAwgSignature(value) {
  if (typeof value !== 'string' || value.length > MAX_SIGNATURE_LENGTH || !SIGNATURE_RE.test(value)) return false;
  let bytes = 0;
  for (const [, tag, hex, count] of value.matchAll(SIGNATURE_TAG_RE)) {
    if (tag === 'b') bytes += hex.length / 2;
    else if (tag === 't') bytes += 4;
    else bytes += Number(count);
  }
  return bytes <= MAX_SIGNATURE_DATAGRAM;
}

function parseHeader(key, value) {
  if (typeof value !== 'string' || !HEADER_RE.test(value)) {
    throw new AwgProfileError(`${key}: ожидается число или диапазон вида «5-2147483647»`);
  }
  const [low, high = low] = value.split('-').map(Number);
  if (low > MAX_HEADER || high > MAX_HEADER || low > high) {
    throw new AwgProfileError(`${key}: значения от 0 до ${MAX_HEADER}, начало диапазона не больше конца`);
  }
  return { key, low, high };
}

// Checks a profile against the rules shared by the server and every client
// and returns a frozen copy with the keys in canonical order. `mtu`, when
// given, adds the rule that a full-size transport packet still fits into a
// 1500-byte path. Throws AwgProfileError.
export function validateAwgProfile(value, { mtu = null } = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AwgProfileError('ожидается объект с параметрами');
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_KEYS.has(key)) throw new AwgProfileError(`неизвестный параметр «${key.slice(0, 32)}»`);
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(value, key)) throw new AwgProfileError(`нет параметра ${key}`);
  }
  if (value.v !== AWG_PROFILE_VERSION) {
    throw new AwgProfileError(`v: поддерживается только поколение параметров ${AWG_PROFILE_VERSION}`);
  }

  const profile = { v: AWG_PROFILE_VERSION };
  for (const key of NUMBER_KEYS) {
    const [min, max] = NUMBER_RANGES[key];
    const number = value[key];
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < min || number > max) {
      throw new AwgProfileError(`${key}: ожидается целое число от ${min} до ${max}`);
    }
    profile[key] = number;
  }
  if (profile.jmin >= profile.jmax) throw new AwgProfileError('jmin должен быть меньше jmax');

  const headers = HEADER_KEYS.map((key) => parseHeader(key, value[key]));
  const ordered = [...headers].sort((a, b) => a.low - b.low);
  for (let i = 1; i < ordered.length; i += 1) {
    if (ordered[i].low <= ordered[i - 1].high) {
      throw new AwgProfileError(`диапазоны ${ordered[i - 1].key} и ${ordered[i].key} пересекаются`);
    }
  }
  for (const key of HEADER_KEYS) profile[key] = value[key];

  for (const key of SIGNATURE_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    if (!isAwgSignature(value[key])) throw new AwgProfileError(`${key}: недопустимое описание пакета`);
    profile[key] = value[key];
  }

  const sizes = [INIT_SIZE + profile.s1, RESPONSE_SIZE + profile.s2, COOKIE_SIZE + profile.s3];
  if (new Set(sizes).size !== sizes.length) {
    throw new AwgProfileError('длины 148+s1, 92+s2 и 64+s3 должны быть разными');
  }
  if (mtu !== null && mtu + profile.s4 > MAX_MTU_PLUS_S4) {
    throw new AwgProfileError(`MTU ${mtu} слишком велик: при s4 = ${profile.s4} допустимо не больше ${maxMtuFor(profile)}`);
  }
  return Object.freeze(profile);
}

export function maxMtuFor({ s4 }) {
  return MAX_MTU_PLUS_S4 - s4;
}

// [Interface] lines of a config file. A parameter equal to 0 means "off" and
// is left out: some engines reject an explicit zero.
export function awgInterfaceLines(profile) {
  const lines = [];
  for (const key of NUMBER_KEYS) {
    if (profile[key] !== 0) lines.push(`${key[0].toUpperCase()}${key.slice(1)} = ${String(profile[key])}`);
  }
  for (const key of HEADER_KEYS) lines.push(`${key.toUpperCase()} = ${profile[key]}`);
  return lines;
}
