// Address pool: peers get the lowest free host address of the IPv4 subnet and,
// when IPv6 is enabled, the IPv6 address with the same host number.

const MIN_PREFIX4 = 16;
const MAX_PREFIX4 = 29;
const MAX_PREFIX6 = 112;
const SERVER_OFFSET = 1;

export function parseSubnet4(cidr) {
  const match = /^([\d.]+)\/(\d{1,2})$/.exec(cidr);
  const base = match && parseAddress4(match[1]);
  if (base === null) throw new RangeError(`invalid IPv4 subnet: ${cidr}`);
  const prefix = Number(match[2]);
  if (prefix < MIN_PREFIX4 || prefix > MAX_PREFIX4) {
    throw new RangeError(`IPv4 prefix must be between /${MIN_PREFIX4} and /${MAX_PREFIX4}`);
  }
  const size = 2 ** (32 - prefix);
  if (base % size !== 0) throw new RangeError(`${cidr} is not a network address`);
  return { base, prefix, size };
}

export function parseSubnet6(cidr) {
  const match = /^([0-9a-fA-F:]+)\/(\d{1,3})$/.exec(cidr);
  if (!match) throw new RangeError(`invalid IPv6 subnet: ${cidr}`);
  const groups = parseAddress6(match[1]);
  const prefix = Number(match[2]);
  if (prefix < 8 || prefix > MAX_PREFIX6) {
    throw new RangeError(`IPv6 prefix must be between /8 and /${MAX_PREFIX6}`);
  }
  const hostBitsAreZero = groups.every((group, index) => {
    const hostBits = Math.min(16, Math.max(0, (index + 1) * 16 - prefix));
    return group % 2 ** hostBits === 0;
  });
  if (!hostBitsAreZero) throw new RangeError(`${cidr} is not a network address`);
  return { groups, prefix };
}

// Dotted quad as a number, or null when the text is not an IPv4 address.
function parseAddress4(text) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.some((octet) => octet > 255) ? null : octets.reduce((acc, octet) => acc * 256 + octet, 0);
}

function parseAddress6(text) {
  const halves = text.split('::');
  if (halves.length > 2) throw new RangeError(`invalid IPv6 address: ${text}`);
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) {
    throw new RangeError(`invalid IPv6 address: ${text}`);
  }
  return [...head, ...new Array(missing).fill('0'), ...tail].map((group) => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) throw new RangeError(`invalid IPv6 address: ${text}`);
    return Number.parseInt(group, 16);
  });
}

function formatAddress4(value) {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');
}

// RFC 5952: lower case, longest run of two or more zero groups collapsed.
function formatAddress6(groups) {
  let best = { start: -1, length: 1 };
  for (let start = 0; start < 8; start += 1) {
    let length = 0;
    while (start + length < 8 && groups[start + length] === 0) length += 1;
    if (length > best.length) best = { start, length };
  }
  const hex = groups.map((group) => group.toString(16));
  if (best.start < 0) return hex.join(':');
  const head = hex.slice(0, best.start).join(':');
  const tail = hex.slice(best.start + best.length).join(':');
  return `${head}::${tail}`;
}

export class AddressPool {
  #subnet4;
  #subnet6;

  constructor(subnet4, subnet6 = null) {
    this.#subnet4 = subnet4;
    this.#subnet6 = subnet6;
  }

  // Network, server and broadcast addresses are never handed out.
  get capacity() {
    return this.#subnet4.size - 3;
  }

  get subnet4() {
    return `${formatAddress4(this.#subnet4.base)}/${this.#subnet4.prefix}`;
  }

  get subnet6() {
    return this.#subnet6 && `${formatAddress6(this.#subnet6.groups)}/${this.#subnet6.prefix}`;
  }

  get serverAddress4() {
    return `${this.#host4(SERVER_OFFSET)}/${this.#subnet4.prefix}`;
  }

  get serverAddress6() {
    return this.#subnet6 && `${this.#host6(SERVER_OFFSET)}/${this.#subnet6.prefix}`;
  }

  peerAddress4(offset) {
    return `${this.#host4(offset)}/32`;
  }

  peerAddress6(offset) {
    return this.#subnet6 && `${this.#host6(offset)}/128`;
  }

  // Returns the host number of a stored "a.b.c.d/32" peer address, or null
  // when it does not belong to the peer range of this pool.
  offsetOf(address) {
    const text = String(address);
    const value = text.endsWith('/32') ? parseAddress4(text.slice(0, -3)) : null;
    if (value === null) return null;
    const offset = value - this.#subnet4.base;
    return this.#isPeerOffset(offset) ? offset : null;
  }

  // True when a bare address (no prefix length) lies inside the VPN subnets,
  // i.e. it belongs to the server itself or to a tunnel client.
  contains(address) {
    const value = parseAddress4(address);
    if (value !== null) return value >= this.#subnet4.base && value < this.#subnet4.base + this.#subnet4.size;
    if (!this.#subnet6) return false;
    let groups;
    try {
      groups = parseAddress6(address);
    } catch {
      return false;
    }
    return groups.every((group, index) => {
      const hostBits = Math.min(16, Math.max(0, (index + 1) * 16 - this.#subnet6.prefix));
      return Math.floor(group / 2 ** hostBits) === Math.floor(this.#subnet6.groups[index] / 2 ** hostBits);
    });
  }

  // Lowest free host number, or null when the pool is exhausted.
  allocate(usedOffsets) {
    for (let offset = SERVER_OFFSET + 1; this.#isPeerOffset(offset); offset += 1) {
      if (!usedOffsets.has(offset)) return offset;
    }
    return null;
  }

  #isPeerOffset(offset) {
    return offset > SERVER_OFFSET && offset < this.#subnet4.size - 1;
  }

  #host4(offset) {
    return formatAddress4(this.#subnet4.base + offset);
  }

  #host6(offset) {
    const groups = [...this.#subnet6.groups];
    groups[7] = offset;
    return formatAddress6(groups);
  }
}
