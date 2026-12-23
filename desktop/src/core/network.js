'use strict';

// What this machine itself can tell about its network, and the one packet the
// client sends to find out whether its tunnel still works. Plain Node, the same
// on Windows and Linux; no privileges needed.

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');

const TUNNEL_INTERFACE = 'strekoza';
const DNS_PORT = 53;
// The socket stays open this long to take the answer; closed earlier, the
// system would report the answer to the resolver as undeliverable.
const LINGER_MS = 5000;
// What Windows calls its adapters unless the user renamed them.
const WINDOWS_ADAPTERS = [
  [/^(wi-?fi|беспроводная)/i, 'wifi'],
  [/^(cellular|сотовая)/i, 'cellular'],
  [/^(ethernet|подключение по локальной сети)/i, 'other'],
];

/** An address that reaches beyond the local link. */
function isUsable({ address, internal }) {
  return !internal && !address.startsWith('169.254.') && !/^fe[89ab][0-9a-f]:/i.test(address);
}

/**
 * Is there any network at all: an interface that is up and has a usable
 * address, not counting the tunnel? Says "yes" when in doubt (virtual adapters
 * count), so only the "no" is to be relied on.
 *
 * @param {object} [options]
 * @param {() => object} [options.read]  os.networkInterfaces stand-in (tests)
 */
function hasNetwork({ read = os.networkInterfaces } = {}) {
  let interfaces;
  try {
    interfaces = read();
  } catch {
    return true;
  }
  return Object.entries(interfaces).some(([name, addresses]) => name !== TUNNEL_INTERFACE && (addresses ?? []).some(isUsable));
}

/** The interface of the main default route on Linux, or null. The tunnel's own default route is in another table. */
function defaultInterface(table) {
  const routes = table.split('\n').slice(1).map((line) => line.split('\t'))
    .filter(([name, destination, , , , , , mask]) => name !== TUNNEL_INTERFACE && destination === '00000000' && mask === '00000000')
    .sort((a, b) => Number(a[6]) - Number(b[6]));
  return routes[0]?.[0] ?? null;
}

/**
 * What kind of network this machine is on, below the tunnel. Null when that
 * cannot be told for certain, which for a computer is quite common.
 *
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {() => object} [options.read]  os.networkInterfaces stand-in (tests)
 * @param {string} [options.root]        filesystem prefix (tests)
 * @returns {'wifi'|'cellular'|'other'|null}
 */
function networkType({ platform = process.platform, read = os.networkInterfaces, root = '' } = {}) {
  try {
    if (platform === 'linux') {
      const name = defaultInterface(fs.readFileSync(`${root}/proc/net/route`, 'utf8'));
      if (name === null) return null;
      const device = `${root}/sys/class/net/${name}`;
      const kind = /^DEVTYPE=(.*)$/m.exec(fs.readFileSync(`${device}/uevent`, 'utf8'))?.[1];
      if (kind === 'wlan') return 'wifi';
      if (kind === 'wwan') return 'cellular';
      // Real hardware that is neither; what is behind a virtual interface is anybody's guess.
      return fs.existsSync(`${device}/device`) ? 'other' : null;
    }
    // Windows has no simple way to ask for the default route, so only a single candidate is judged.
    const names = Object.entries(read())
      .filter(([name, addresses]) => name !== TUNNEL_INTERFACE && (addresses ?? []).some(isUsable))
      .map(([name]) => name);
    return names.length === 1 ? WINDOWS_ADAPTERS.find(([pattern]) => pattern.test(names[0]))?.[1] ?? null : null;
  } catch {
    return null;
  }
}

/** A minimal DNS query: "SOA of the root". It names no site and any resolver can answer it. */
function dnsQuery() {
  const header = Buffer.from([0, 0, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]);
  crypto.randomFillSync(header, 0, 2);
  return Buffer.concat([header, Buffer.from([0, 0, 6, 0, 1])]);
}

/** Is `address` among `addresses`, however each of them is written? */
function isOneOf(address, addresses) {
  const list = new net.BlockList();
  for (const own of addresses) list.addAddress(own, net.isIPv6(own) ? 'ipv6' : 'ipv4');
  return net.isIP(address) !== 0 && list.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

/**
 * Send one query to `target` if the system routes it into the tunnel. Never
 * rejects. onAnswer is called when the host is heard from: a DNS answer, or its
 * word that nobody listens there.
 */
function sendTo(target, { tunnelAddresses, port, onAnswer }) {
  return new Promise((resolve) => {
    let socket = null;
    let linger = null;
    let sent = false;
    let finished = false;
    const finish = (answered) => {
      if (finished) return;
      finished = true;
      clearTimeout(linger);
      socket?.close();
      if (answered && sent) onAnswer();
      resolve(sent);
    };
    try {
      socket = dgram.createSocket(net.isIPv6(target) ? 'udp6' : 'udp4');
      socket.on('error', (err) => finish(err.code === 'ECONNREFUSED'));
      socket.on('message', () => finish(true));
      socket.connect(port, target, (failure) => {
        if (finished) return;
        // Connecting a UDP socket sends nothing; it picks the route, and with
        // it the local address. Anything but the tunnel's own address means
        // that the packet would travel outside the tunnel and prove nothing.
        if (failure || !isOneOf(socket.address().address, tunnelAddresses)) {
          finish(false);
          return;
        }
        socket.send(dnsQuery(), (err) => {
          if (finished) return;
          if (err) {
            finish(false);
            return;
          }
          sent = true;
          resolve(true);
          linger = setTimeout(() => finish(false), LINGER_MS);
          linger.unref();
        });
      });
    } catch {
      finish(false);
    }
  });
}

/**
 * The poke: one small DNS query through the tunnel. That it is answered must not
 * be counted on.
 *
 * @param {object} options
 * @param {string[]} options.targets          the tunnel's DNS servers; the first one reached through the tunnel is used
 * @param {string[]} options.tunnelAddresses  this device's addresses inside the tunnel
 * @param {() => void} [options.onAnswer]     called if an answer comes within a few seconds
 * @param {number} [options.port]             (tests)
 * @returns {Promise<boolean>} whether a packet went into the tunnel
 */
async function pokeTunnel({ targets, tunnelAddresses, onAnswer = () => {}, port = DNS_PORT }) {
  for (const target of targets) {
    if (await sendTo(target, { tunnelAddresses, port, onAnswer })) return true;
  }
  return false;
}

module.exports = { hasNetwork, isOneOf, isUsable, networkType, pokeTunnel, DNS_PORT, TUNNEL_INTERFACE };
