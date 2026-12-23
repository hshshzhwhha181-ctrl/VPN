'use strict';

// Turns android/direct/services.json, the hand-kept list of services that are reached past the
// VPN, into the resources the Android app ships:
//
//   res/raw/direct.json        the applications of every service and the address blocks of its web sites
//   res/raw/ru_networks.bin    all address blocks registered in Russia
//   res/raw/cdn_networks.bin   the address blocks of foreign networks that serve many sites from one address
//
// A tunnel is routed by address, not by name, so the names have to become addresses, and only
// addresses that belong to the service alone: whatever else answers there leaves the VPN too.
// Three kinds of them are used:
//
//   - blocks of networks the service runs itself ("asn"), read from the global routing table;
//   - blocks a provider has registered for the service ("nets");
//   - single addresses of the other names ("sites", "hosts"), unless they are abroad or shared.
//
// A phone takes only so many blocks before the VPN comes up noticeably later. That is why a block
// of the first two kinds is used only if one of the listed names is in it, unless the service is
// marked "whole", and why "hosts" names no more than the log-in and the API. The order of the
// services is the order in which they get their blocks: the most used first.
//
// The rest of a service: "apps" are its package names, "prefixes" the beginnings of package names
// that only banks use, "sites" are shown to the user, "hosts" are not. "offered" at the top are
// applications that are not let past the VPN before the user says so, "shared" are addresses behind
// which other people's sites have been seen, "cdn" are networks by their AS numbers.
//
// Where the site of a bank has to stay in the VPN, being abroad or a guest on a shared server, its
// log-in is written as one more of its "sites": it often has an address of its own, and it is the
// part that turns visitors from abroad away.
//
// A name can look right and belong to somebody else: sbp.ru is a travel agency, not the payment
// system. The Bank of Russia publishes the sites of all banks, https://www.cbr.ru/banking_sector/credit/cowebsites/
//
//   node .github/scripts/direct-list.js            writes the resources
//   node .github/scripts/direct-list.js --check    only reports what would be written
//
// Plain Node 22, no packages. Behind a proxy: NODE_USE_ENV_PROXY=1. Takes about a minute.
//
// Addresses drift, so run it before every release.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { domainToASCII } = require('node:url');

const ANDROID = path.resolve(__dirname, '..', '..', 'android');
const SOURCE = path.join(ANDROID, 'direct', 'services.json');
const RAW = path.join(ANDROID, 'app', 'src', 'main', 'res', 'raw');
const LIST = path.join(RAW, 'direct.json');
const RUSSIA = path.join(RAW, 'ru_networks.bin');
const CDN = path.join(RAW, 'cdn_networks.bin');

// What a tunnel of the app takes, see core/Routes.kt; here only for the report.
const MOST_BLOCKS = 600;
const MOST_ROUTES = 400;

const ROUTES = { 4: 'https://www.ris.ripe.net/dumps/riswhoisdump.IPv4.gz', 6: 'https://www.ris.ripe.net/dumps/riswhoisdump.IPv6.gz' };
const REGISTRY = 'https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-latest';
const DNS = 'https://dns.google/resolve';

// A route that fewer observers see is a test or a mistake.
const MIN_PEERS = 10;
// Names are asked for as seen from Moscow and from Stockholm too: a phone may ask through the
// tunnel or past it, and both answers have to be on the list.
const CLIENT_NETWORKS = ['', '95.165.0.0/24', '78.72.0.0/24'];
// A site whose answers differ sits on a content network that sends every visitor to one of a
// dozen or two servers. These are networks of large Russian providers, from Moscow to Vladivostok.
const MORE_CLIENT_NETWORKS = [
  '109.252.10.0/24', '46.138.10.0/24', '5.228.118.0/24', '109.173.10.0/24', '109.105.64.0/24', '79.143.238.0/24',
  '109.71.200.0/24', '109.106.192.0/24', '212.48.150.0/24', '176.59.10.0/24', '217.169.84.0/24', '213.145.10.0/24',
  '78.36.208.0/24', '109.108.32.0/24', '46.0.244.0/24', '185.45.60.0/24', '178.204.10.0/24', '178.207.22.0/24',
  '188.186.48.0/24', '37.113.188.0/24', '109.171.10.0/24', '178.49.26.0/24', '212.107.192.0/24', '77.34.208.0/24',
];
const MOST_ROUNDS = 8;
const PARALLEL = 40;
// How long to wait before a name is asked for once more. Big sites too are silent for some seconds.
const PAUSES = [500, 2_000, 6_000, 12_000];
// No service here has a block of its own above this size; one that shows up is somebody else's.
const WIDEST = { 4: 18, 6: 29 };
// Servers on which a hoster keeps hundreds of small sites, and its page for expired domains.
const MASS_HOSTING = new RegExp([
  '^(vip|server)\\d+\\.hosting\\.reg\\.ru$', '\\.hosting\\.nic\\.ru$', '^std-carp\\d+-http\\.nic\\.ru$', '^expirepages',
  '^(vh|bitrix)\\d+\\.timeweb\\.ru$', '^bone\\d+\\.timeweb\\.ru$', '^(vh|vip)\\d+\\.sweb\\.ru$',
  '^(ssl|m2)\\.\\w+\\.beget\\.com$', '^fe\\.shared\\.masterhost\\.ru$', '^website\\.yandexcloud\\.net$',
].join('|'));

const fail = (message) => { throw new Error(message); };

// ---- addresses -----------------------------------------------------------------------------
// IPv4 and IPv6 alike are BigInt ranges [first, last]; a list of ranges is of one family.

const BITS = { 4: 32, 6: 128 };
const familyOf = (text) => (text.includes(':') ? 6 : 4);

function parseAddress(text) {
  if (familyOf(text) === 4) return text.split('.').reduce((sum, part) => sum * 256n + BigInt(part), 0n);
  const [head, tail] = text.split('::').map((half) => (half ? half.split(':') : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return groups.reduce((sum, part) => sum * 65536n + BigInt(`0x${part}`), 0n);
}

function formatAddress(value, family) {
  if (family === 4) return [24n, 16n, 8n, 0n].map((shift) => (value >> shift) & 255n).join('.');
  const groups = Array.from({ length: 8 }, (_, i) => ((value >> BigInt(112 - 16 * i)) & 65535n).toString(16));
  // Only blocks are ever written, so the zeros to leave out are always the last ones.
  let used = 8;
  while (used > 0 && groups[used - 1] === '0') used -= 1;
  return used > 6 ? groups.join(':') : `${groups.slice(0, used).join(':')}::`;
}

function parseBlock(text) {
  const family = familyOf(text);
  const [address, prefix = BITS[family]] = text.split('/');
  const size = 1n << BigInt(BITS[family] - Number(prefix));
  const first = (parseAddress(address) / size) * size;
  return [first, first + size - 1n];
}

/** Sorted ranges without overlaps; neighbours are joined. */
function merge(ranges) {
  const merged = [];
  for (const [first, last] of [...ranges].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const previous = merged[merged.length - 1];
    if (previous && first <= previous[1] + 1n) {
      if (last > previous[1]) previous[1] = last;
    } else {
      merged.push([first, last]);
    }
  }
  return merged;
}

/** The fewest blocks that make up the merged [ranges] exactly. */
function toBlocks(ranges, family) {
  const blocks = [];
  for (const [first, last] of ranges) {
    for (let start = first; start <= last;) {
      let free = 0n;
      while (free < BigInt(BITS[family]) && start % (2n << free) === 0n && start + (2n << free) - 1n <= last) free += 1n;
      blocks.push(`${formatAddress(start, family)}/${BITS[family] - Number(free)}`);
      start += 1n << free;
    }
  }
  return blocks;
}

const aggregate = (blocks) => [4, 6].flatMap((family) =>
  toBlocks(merge(blocks.filter((block) => familyOf(block) === family).map(parseBlock)), family));

/** The [blocks] as the app hands them to the tunnel: neighbours in a /24 become one block (IpSet.rounded). */
function rounded(blocks) {
  const whole = aggregate(blocks);
  const near = new Map();
  for (const block of whole.filter((one) => familyOf(one) === 4)) {
    const [first, last] = parseBlock(block);
    if (last - first >= 256n) continue;
    const seen = near.get(first >> 8n);
    near.set(first >> 8n, seen ? [seen[0], last] : [first, last]);
  }
  const fills = [...near.values()].map(([first, last]) => {
    let free = 0n;
    while (first >> free !== last >> free) free += 1n;
    return `${formatAddress((first >> free) << free, 4)}/${32n - free}`;
  });
  return aggregate([...whole, ...fills]);
}

/** Whether the merged [ranges] contain all of [first, last]. */
function covers(ranges, [first, last]) {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (last < ranges[middle][0]) high = middle - 1;
    else if (first > ranges[middle][1]) low = middle + 1;
    else return first >= ranges[middle][0] && last <= ranges[middle][1];
  }
  return false;
}

// ---- the source file -----------------------------------------------------------------------

function readSource() {
  const source = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
  const groups = new Set(['banks', 'markets', 'max']);
  const ids = new Set();
  const apps = new Set();
  const known = new Set(['id', 'name', 'group', 'apps', 'prefixes', 'sites', 'hosts', 'asn', 'nets', 'whole']);
  const checkApp = (where, app) => {
    if (!/^[A-Za-z]\w*(\.[A-Za-z]\w*)+$/.test(app) || apps.has(app)) fail(`${where}: "${app}" is no package name or not unique`);
    apps.add(app);
  };
  for (const app of source.offered) checkApp('services.json, offered', app.id);
  for (const service of source.services) {
    const where = `services.json, ${service.id || service.name}`;
    for (const key of Object.keys(service)) if (!known.has(key)) fail(`${where}: unknown field "${key}"`);
    if (!/^[a-z0-9-]+$/.test(service.id) || ids.has(service.id)) fail(`${where}: the id is missing or not unique`);
    ids.add(service.id);
    if (!service.name || !groups.has(service.group)) fail(`${where}: no name or an unknown group`);
    for (const app of service.apps || []) checkApp(where, app);
    for (const prefix of service.prefixes || []) if (!/^[A-Za-z]\w*(\.\w+){2,}\.$/.test(prefix)) fail(`${where}: "${prefix}" is too short or no prefix`);
    for (const name of [...(service.sites || []), ...(service.hosts || [])]) {
      // Cyrillic names are written as people know them.
      if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(domainToASCII(name))) fail(`${where}: "${name}" is no host name`);
    }
    for (const net of service.nets || []) if (aggregate([net])[0] !== net) fail(`${where}: "${net}" is no block`);
  }
  return source;
}

// ---- the network ---------------------------------------------------------------------------

async function download(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) fail(`${url}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt === 3) throw err;
    }
  }
}

/** The blocks each of the [wanted] networks announces to the world. */
async function announcedBlocks(wanted, anyWidth) {
  const announced = new Map([...wanted].map((asn) => [asn, []]));
  for (const family of [4, 6]) {
    const table = zlib.gunzipSync(await download(ROUTES[family])).toString('latin1');
    for (const line of table.split('\n')) {
      const [origin, block, peers] = line.split('\t');
      const own = announced.get(Number(origin));
      if (!own || Number(peers) < MIN_PEERS) continue;
      if (anyWidth.has(Number(origin)) || Number(block.split('/')[1]) >= WIDEST[family]) own.push(block);
    }
  }
  return announced;
}

/** All blocks registered in Russia, as merged ranges by family. */
async function russianRanges() {
  const ranges = { 4: [], 6: [] };
  for (const line of (await download(REGISTRY)).toString('latin1').split('\n')) {
    const [, country, type, start, size] = line.split('|');
    if (country !== 'RU') continue;
    if (type === 'ipv4') ranges[4].push([parseAddress(start), parseAddress(start) + BigInt(size) - 1n]);
    if (type === 'ipv6') ranges[6].push(parseBlock(`${start}/${size}`));
  }
  return { 4: merge(ranges[4]), 6: merge(ranges[6]) };
}

let running = 0;
const waiting = [];

/** The answers of record [type] for [name], or null when nobody could be asked. */
async function ask(name, type, clientNetwork = '') {
  if (running >= PARALLEL) await new Promise((resolve) => { waiting.push(resolve); });
  running += 1;
  try {
    const query = new URLSearchParams({ name, type });
    if (clientNetwork) query.set('edns_client_subnet', clientNetwork);
    for (const pause of [...PAUSES, 0]) {
      try {
        const res = await fetch(`${DNS}?${query}`, { signal: AbortSignal.timeout(10_000) });
        const reply = await res.json();
        // 2 is "the servers of this domain do not answer", often only for a moment.
        if (reply.Status !== 2) return (reply.Answer || []).filter((answer) => answer.type === { A: 1, AAAA: 28, PTR: 12 }[type]).map((answer) => answer.data);
      } catch { /* asked again below */ }
      await new Promise((resolve) => { setTimeout(resolve, pause); });
    }
    return null;
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/** Every address [name] has been seen with, from wherever it is asked for. */
async function addressesOf(name) {
  const found = await Promise.all(['A', 'AAAA'].map(async (type) => {
    const askFrom = (networks) => Promise.all(networks.map(async (network) => (await ask(name, type, network)) || []));
    const [first] = await askFrom(CLIENT_NETWORKS.slice(0, 1));
    if (!first.length) return [];
    const answers = [first, ...await askFrom(CLIENT_NETWORKS.slice(1))];
    const seen = new Set(answers.flat());
    const alike = answers.every((list) => list.length === seen.size);
    // The servers take turns too, so the question is put again until nothing new comes up.
    for (let round = 0, quiet = 0; !alike && round < MOST_ROUNDS && quiet < 2; round += 1) {
      const before = seen.size;
      for (const address of (await askFrom(MORE_CLIENT_NETWORKS)).flat()) seen.add(address);
      quiet = seen.size > before ? 0 : quiet + 1;
    }
    return [...seen];
  }));
  // Some domains answer with an IPv4 address in IPv6 notation, which leads nowhere.
  return [...new Set(found.flat())].filter((address) => /^([\d.]+|[\da-f:]+)$/i.test(address));
}

async function isMassHosting(address) {
  if (familyOf(address) === 6) return false;
  const names = await ask(`${address.split('.').reverse().join('.')}.in-addr.arpa`, 'PTR');
  return (names || []).some((name) => MASS_HOSTING.test(name.replace(/\.$/, '')));
}

// ---- the resources -------------------------------------------------------------------------

/** The [blocks] of one or both families as merged ranges, rounded to what [packRanges] can write. */
function toRanges(blocks) {
  const family = (wanted, longest) => merge(blocks.filter((block) => familyOf(block) === wanted)
    .map((block) => parseBlock(Number(block.split('/')[1]) > longest ? `${block.split('/')[0]}/${longest}` : block)));
  return { 4: family(4, 32), 6: family(6, 48) };
}

/**
 * A set of addresses as the phone reads it: for each family the number of ranges, then for
 * each range how much is left out before it and how long it is. Numbers are LEB128; the unit is
 * one address for IPv4 and a /48, the smallest block anybody is given, for IPv6.
 */
function packRanges(ranges) {
  const bytes = [];
  const put = (number) => {
    let rest = number;
    for (; rest > 127n; rest >>= 7n) bytes.push(Number(rest & 127n) | 128);
    bytes.push(Number(rest));
  };
  for (const [family, unit] of [[4, 1n], [6, 1n << 80n]]) {
    put(BigInt(ranges[family].length));
    let position = 0n;
    for (const [first, last] of ranges[family]) {
      if (first % unit || (last + 1n) % unit) fail(`a block smaller than the unit: ${formatAddress(first, family)}`);
      put((first - position) / unit);
      put((last + 1n - first) / unit);
      position = last + 1n;
    }
  }
  return Buffer.from(bytes);
}

/** One service per line, so that a change shows what it changes. */
function formatList(date, source, services) {
  const lines = services.map((service) => JSON.stringify(service));
  const top = { date, shared: source.shared, offered: source.offered.map((app) => app.id) };
  return `${JSON.stringify(top).slice(0, -1)},"services":[\n${lines.join(',\n')}\n]}\n`;
}

/** The services that fit into [most], as the app chooses them: in their order, each as a whole or not at all. */
function fitting(services, most, cost) {
  let blocks = [];
  return services.filter((service) => {
    if (!service.nets.length || cost([...blocks, ...service.nets]) > most) return false;
    blocks = [...blocks, ...service.nets];
    return true;
  });
}

/** Into how many routes the rest of the IPv4 internet falls apart once [blocks] are taken out of it. */
function routesAround(blocks) {
  const rest = [];
  let next = 0n;
  for (const [first, last] of merge(blocks.filter((block) => familyOf(block) === 4).map(parseBlock))) {
    if (first > next) rest.push([next, first - 1n]);
    next = last + 1n;
  }
  if (next < 1n << 32n) rest.push([next, (1n << 32n) - 1n]);
  return toBlocks(rest, 4).length;
}

async function main() {
  const source = readSource();
  const shared = new Set(source.shared);
  const cdnNetworks = Object.values(source.cdn).flat();
  const [announced, russia] = await Promise.all([
    announcedBlocks(new Set([...source.services.flatMap((service) => service.asn || []), ...cdnNetworks]), new Set(cdnNetworks)),
    russianRanges(),
  ]);

  const answering = new Set();
  const left = { abroad: new Set(), shared: new Set(), unused: 0 };
  const services = await Promise.all(source.services.map(async (service) => {
    const own = aggregate([...(service.asn || []).flatMap((asn) => announced.get(asn)), ...(service.nets || [])]);
    const ownRanges = toRanges(own);
    const used = new Set(service.whole ? own : []);
    const single = new Set();
    // Names whose address may change, and names that would still go through the VPN.
    const moving = new Map();
    const outside = new Set();
    const names = new Set((service.sites || []).flatMap((site) => [site, `www.${site}`]).concat(service.hosts || []).map(domainToASCII));
    await Promise.all([...names].map(async (name) => {
      const addresses = await addressesOf(name);
      if (addresses.length) answering.add(name);
      const strange = addresses.filter((address) => !covers(ownRanges[familyOf(address)], parseBlock(address)));
      for (const block of own) {
        const range = { 4: [], 6: [], [familyOf(block)]: [parseBlock(block)] };
        if (addresses.some((address) => covers(range[familyOf(address)], parseBlock(address)))) used.add(block);
      }
      // A bank whose site is abroad, behind Cloudflare for one, shares the address with the
      // very sites people use the VPN for. Nonsense such as 127.0.0.1 is no Russian block either.
      const russian = strange.filter((address) => covers(russia[familyOf(address)], parseBlock(address)));
      for (const address of strange) if (!russian.includes(address)) left.abroad.add(address);
      // One shared address means that the site is a guest on the others as well.
      const others = await Promise.all(russian.map(async (address) => shared.has(address) || isMassHosting(address)));
      for (const address of russian) (others.includes(true) ? left.shared : single).add(address);
      if (russian.length < strange.length || others.includes(true)) outside.add(name);
      else if (strange.length) moving.set(name, [...strange].sort().join());
    }));
    left.unused += own.length - used.size;
    // Where "www." leads to the same addresses, it is enough to ask for one of the two.
    const ask = [...names].filter((name) => moving.has(name) && !(name.startsWith('www.') && moving.get(name) === moving.get(name.slice(4))));
    // The user is told only of sites that are reached past the VPN entirely.
    const sites = (service.sites || []).filter((site) => {
      const both = [domainToASCII(site), `www.${domainToASCII(site)}`];
      return both.some((name) => answering.has(name)) && !both.some((name) => outside.has(name));
    });
    const { id, name, group, apps, prefixes } = service;
    const about = { id, name, group, ...(apps && { apps }), ...(prefixes && { prefixes }) };
    // Seen half from here and half from abroad, a site is worse off than all through the VPN.
    if (!sites.length) return { ...about, nets: [] };
    return { ...about, sites, ...(ask.length && { ask }), nets: aggregate([...used, ...single]) };
  }));

  // Some sites answer with "www." in front only.
  const listed = source.services.flatMap((service) => [...(service.sites || []), ...(service.hosts || [])]).map(domainToASCII);
  const silent = [...new Set(listed)].filter((name) => !answering.has(name) && !answering.has(`www.${name}`));

  const count = (list) => `${list.length} services with ${rounded(list.flatMap((service) => service.nets)).length} blocks`;
  const text = formatList(new Date().toISOString().slice(0, 10), source, services);
  const binaries = { [RUSSIA]: packRanges(russia), [CDN]: packRanges(toRanges(cdnNetworks.flatMap((asn) => announced.get(asn)))) };
  console.log(`all: ${count(services)}, ${services.flatMap((service) => service.apps || []).length} applications`);
  const last = (list) => (list.length ? list[list.length - 1].name : '-');
  const newer = fitting(services, MOST_BLOCKS, (nets) => rounded(nets).length);
  const older = fitting(services, MOST_ROUTES, (nets) => routesAround(rounded(nets)));
  console.log(`Android 13 and newer take ${count(newer)}, ${newer.flatMap((service) => service.sites || []).length} sites, the last one is ${last(newer)}`);
  console.log(`the older ones take ${count(older)}: ${older.map((service) => service.name).join(', ')}`);
  console.log(`not used: ${left.abroad.size} addresses abroad, ${left.shared.size} shared ones, ${left.unused} own blocks without a listed name`);
  console.log(`not shown, because the VPN carries a part of them: ${source.services.flatMap((service, i) => (service.sites || []).filter((site) => !(services[i].sites || []).includes(site))).join(' ') || '-'}`);
  console.log(`no address (${silent.length}): ${silent.sort().join(' ') || '-'}`);
  console.log(`direct.json ${text.length} characters${Object.entries(binaries).map(([file, bytes]) => `, ${path.basename(file)} ${bytes.length} bytes`).join('')}`);

  // A site must not lose its place because its name servers had a bad minute.
  const before = JSON.parse(fs.readFileSync(LIST, 'utf8')).services.flatMap((service) => service.sites || []).map(domainToASCII);
  const lost = before.filter((site) => silent.includes(site));
  if (lost.length) fail(`${lost.join(', ')}: on the last list and without an address now. Run this again; a site that is gone for good has to be taken out of services.json. Nothing is written`);
  // Better an older list than one made while the name servers or the registry were unwell.
  if (silent.length > listed.length / 5) fail(`${silent.length} of ${listed.length} names have no address, nothing is written`);
  if (russia[4].length < 5000) fail('the registry of addresses is incomplete, nothing is written');
  const gone = cdnNetworks.filter((asn) => !announced.get(asn).length);
  if (gone.length) fail(`services.json, cdn: AS${gone.join(', AS')} no longer announces anything, nothing is written`);
  for (const service of services) {
    const wide = service.nets.find((block) => Number(block.split('/')[1]) < WIDEST[familyOf(block)]);
    if (wide) fail(`${service.id}: ${wide} is too wide to belong to one service, nothing is written`);
  }
  if (process.argv.includes('--check')) return;
  fs.mkdirSync(RAW, { recursive: true });
  fs.writeFileSync(LIST, text);
  for (const [file, bytes] of Object.entries(binaries)) fs.writeFileSync(file, bytes);
}

main().catch((err) => {
  console.error(`direct-list: ${err.message}`);
  process.exit(1);
});
