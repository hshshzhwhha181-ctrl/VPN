// Exercises the kernel backend against stand-in `awg` and `ip` executables
// that record how they were called. The real tools are covered by the
// integration smoke test, which needs root and a tun device.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { generateAwgProfile } from '../src/awg.js';
import { generatePresharedKey, generatePrivateKey } from '../src/keys.js';
import { KernelBackend, WgError } from '../src/wg/kernel.js';
import { newPublicKey, tempDir } from './helpers.js';

async function fakeTools(t, dump = '') {
  const dir = await tempDir(t);
  const secretsDir = path.join(dir, 'data');
  await fs.mkdir(secretsDir);
  const record = path.join(dir, 'calls.log');
  // Logs argv (secret file paths shown as <file>) and, separately, the mode
  // and content of every secret file it was pointed at.
  const script = (name) => `#!/bin/sh
printf '%s' "${name}" >> "${record}"
secret=""
for arg in "$@"; do
  case "$arg" in
    ${secretsDir}/*) secret=$arg; printf ' [<file>]' >> "${record}" ;;
    *) printf ' [%s]' "$arg" >> "${record}" ;;
  esac
done
printf '\\n' >> "${record}"
if [ -n "$secret" ]; then
  { printf 'FILE mode=%s <' "$(stat -c %a "$secret")"; cat "$secret"; printf '>\\n'; } >> "${record}"
fi
case "$*" in *dump*) cat "${dir}/dump" ;; esac
if [ -e "${dir}/fail" ]; then echo "boom from ${name}" >&2; exit 1; fi
`;
  for (const name of ['awg', 'ip']) {
    await fs.writeFile(path.join(dir, name), script(name), { mode: 0o755 });
  }
  await fs.writeFile(path.join(dir, 'dump'), dump);
  const backend = new KernelBackend({ iface: 'strekoza', secretsDir, awgBin: path.join(dir, 'awg'), ipBin: path.join(dir, 'ip') });
  const calls = async () => (await fs.readFile(record, 'utf8').catch(() => '')).trimEnd().split('\n');
  return { backend, calls, dir, secretsDir };
}

// The profile of the SPEC examples: fixed, so the expected file is literal.
const AWG = Object.freeze({
  v: 1,
  jc: 4,
  jmin: 24,
  jmax: 87,
  s1: 123,
  s2: 22,
  s3: 40,
  s4: 12,
  h1: '722277631-946167158',
  h2: '1678580771-1828181429',
  h3: '1459572522-1563351361',
  h4: '119074661-286572083',
});

test('sync feeds awg syncconf from a private file that is removed afterwards', async (t) => {
  const { backend, calls, secretsDir } = await fakeTools(t);
  // A leftover from a killed process is cleaned up on the next start.
  await fs.mkdir(path.join(secretsDir, 'wg-secret-stale'));
  await fs.writeFile(path.join(secretsDir, 'wg-secret-stale', 'conf'), 'old');
  await fs.writeFile(path.join(secretsDir, 'state.json'), '{}');
  const privateKey = generatePrivateKey();
  const peers = [
    { publicKey: newPublicKey(), presharedKey: generatePresharedKey(), allowedIps: ['10.66.0.2/32', 'fd66:6666:6666::2/128'] },
    { publicKey: newPublicKey(), presharedKey: null, allowedIps: ['10.66.0.3/32'] },
  ];
  // Signature packets are a client-side setting: they never reach the server interface.
  await backend.sync({ privateKey, listenPort: 51820, awg: { ...AWG, i1: '<b 0xc0ffee><r 16>' }, peers });

  const log = await calls();
  assert.equal(log[0], 'ip [-o] [link] [show] [dev] [strekoza]');
  assert.equal(log[1], 'awg [syncconf] [strekoza] [<file>]');
  assert.deepEqual(log.slice(2), [
    'FILE mode=600 <[Interface]',
    `PrivateKey = ${privateKey}`,
    'ListenPort = 51820',
    'Jc = 4',
    'Jmin = 24',
    'Jmax = 87',
    'S1 = 123',
    'S2 = 22',
    'S3 = 40',
    'S4 = 12',
    'H1 = 722277631-946167158',
    'H2 = 1678580771-1828181429',
    'H3 = 1459572522-1563351361',
    'H4 = 119074661-286572083',
    '',
    '[Peer]',
    `PublicKey = ${peers[0].publicKey}`,
    `PresharedKey = ${peers[0].presharedKey}`,
    'AllowedIPs = 10.66.0.2/32, fd66:6666:6666::2/128',
    '',
    '[Peer]',
    `PublicKey = ${peers[1].publicKey}`,
    'AllowedIPs = 10.66.0.3/32',
    '>',
  ]);
  assert.deepEqual(await fs.readdir(secretsDir), ['state.json']);
});

test('sync leaves out parameters that are zero and writes single-value headers as they are', async (t) => {
  const { backend, calls } = await fakeTools(t);
  const privateKey = generatePrivateKey();
  const awg = { ...AWG, s3: 0, s4: 0, h1: '5', h2: '6', h3: '7', h4: '4294967295' };
  await backend.sync({ privateKey, listenPort: 443, awg, peers: [] });
  assert.deepEqual((await calls()).slice(2), [
    'FILE mode=600 <[Interface]',
    `PrivateKey = ${privateKey}`,
    'ListenPort = 443',
    'Jc = 4',
    'Jmin = 24',
    'Jmax = 87',
    'S1 = 123',
    'S2 = 22',
    'H1 = 5',
    'H2 = 6',
    'H3 = 7',
    'H4 = 4294967295',
    '>',
  ]);
});

test('sync refuses a profile that is missing or invalid before anything is written', async (t) => {
  const { backend, calls, secretsDir } = await fakeTools(t);
  const privateKey = generatePrivateKey();
  const bad = [
    undefined,
    null,
    {},
    { ...AWG, v: 2 },
    { ...AWG, h1: '5\nPrivateKey = x' },
    { ...AWG, h2: '5 # comment' },
    { ...AWG, h3: '1-2=3' },
    { ...AWG, s1: '123' },
    { ...AWG, jc: 4.5 },
    { ...AWG, h4: AWG.h1 },
    { ...AWG, i1: '<b 0xzz>' },
    { ...AWG, PostUp: 'reboot' },
  ];
  for (const awg of bad) {
    await assert.rejects(backend.sync({ privateKey, listenPort: 51820, awg, peers: [] }), (err) => {
      assert.ok(err instanceof WgError);
      assert.match(err.message, /invalid AmneziaWG profile/);
      return true;
    });
  }
  assert.ok((await calls()).every((line) => line === 'ip [-o] [link] [show] [dev] [strekoza]'));
  assert.deepEqual(await fs.readdir(secretsDir), []);
});

test('generated profiles render to exactly eleven well-formed lines', async (t) => {
  const { backend, calls } = await fakeTools(t);
  for (let i = 0; i < 20; i += 1) {
    await backend.sync({ privateKey: generatePrivateKey(), listenPort: 51820, awg: generateAwgProfile(), peers: [] });
  }
  const lines = (await calls()).filter((line) => /^(J|S|H)/.test(line));
  assert.equal(lines.length, 20 * 11);
  for (const line of lines) assert.match(line, /^(Jc|Jmin|Jmax|S[1-4]) = [1-9][0-9]{0,3}$|^H[1-4] = [1-9][0-9]{0,9}-[1-9][0-9]{0,9}$/);
});

test('addPeer and removePeer use argument arrays and keep the preshared key out of argv', async (t) => {
  const { backend, calls, secretsDir } = await fakeTools(t);
  const withPsk = { publicKey: newPublicKey(), presharedKey: generatePresharedKey(), allowedIps: ['10.66.0.2/32', 'fd66:6666:6666::2/128'] };
  const withoutPsk = { publicKey: newPublicKey(), presharedKey: null, allowedIps: ['10.66.0.3/32'] };
  await backend.addPeer(withPsk);
  await backend.addPeer(withoutPsk);
  await backend.removePeer(withPsk.publicKey);

  const log = await calls();
  assert.deepEqual(log, [
    `awg [set] [strekoza] [peer] [${withPsk.publicKey}] [preshared-key] [<file>] [allowed-ips] [10.66.0.2/32,fd66:6666:6666::2/128]`,
    `FILE mode=600 <${withPsk.presharedKey}`,
    '>',
    `awg [set] [strekoza] [peer] [${withoutPsk.publicKey}] [allowed-ips] [10.66.0.3/32]`,
    `awg [set] [strekoza] [peer] [${withPsk.publicKey}] [remove]`,
  ]);
  const argvLines = log.filter((line) => line.startsWith('awg '));
  assert.ok(argvLines.every((line) => !line.includes(withPsk.presharedKey)));
  // `awg` rejects "persistent-keepalive off" (stock `wg` accepts it); the
  // server never sets a keepalive at all.
  assert.ok(log.every((line) => !/keepalive/i.test(line)));
  assert.deepEqual(await fs.readdir(secretsDir), []);
});

test('unsafe values never reach a command', async (t) => {
  const { backend, calls } = await fakeTools(t);
  const publicKey = newPublicKey();
  const bad = [
    { publicKey: 'peer; rm -rf /', presharedKey: null, allowedIps: ['10.66.0.2/32'] },
    { publicKey: '--help', presharedKey: null, allowedIps: ['10.66.0.2/32'] },
    { publicKey, presharedKey: 'not-a-key', allowedIps: ['10.66.0.2/32'] },
    { publicKey, presharedKey: null, allowedIps: ['0.0.0.0/0'] },
    { publicKey, presharedKey: null, allowedIps: ['10.66.0.2/32,0.0.0.0/0'] },
    { publicKey, presharedKey: null, allowedIps: ['10.66.0.2/32\nPrivateKey = x'] },
    { publicKey, presharedKey: null, allowedIps: [] },
  ];
  for (const peer of bad) {
    await assert.rejects(backend.addPeer(peer), WgError);
    await assert.rejects(backend.sync({ privateKey: generatePrivateKey(), listenPort: 51820, awg: AWG, peers: [peer] }), WgError);
  }
  await assert.rejects(backend.removePeer('x y'), WgError);
  await assert.rejects(backend.sync({ privateKey: 'nope', listenPort: 51820, awg: AWG, peers: [] }), WgError);
  // Only the harmless interface probe was ever executed.
  assert.ok((await calls()).every((line) => line === 'ip [-o] [link] [show] [dev] [strekoza]'));
});

test('stats parses `awg show dump` and keeps secrets out', async (t) => {
  const [a, b, c] = [newPublicKey(), newPublicKey(), newPublicKey()];
  const psk = generatePresharedKey();
  // The interface line of `awg` has 29 columns (stock `wg`: 4); peer lines
  // keep the stock 8, the last of which may be a range.
  const interfaceLine = [
    generatePrivateKey(), newPublicKey(), '51820',
    '4', '24', '87', '123', '22', '40', '12', AWG.h1, AWG.h2, AWG.h3, AWG.h4,
    '(null)', '(null)', '(null)', '(null)', '(null)',
    '(none)', '0', '0', '0', '0', '0', '0', 'off', 'off', 'off',
  ];
  assert.equal(interfaceLine.length, 29);
  const dump = [
    interfaceLine,
    [a, psk, '198.51.100.9:40000', '10.66.0.2/32,fd66:6666:6666::2/128', '1766400000', '1234', '56789', 'off'],
    [b, '(none)', '(none)', '10.66.0.3/32', '0', '0', '0', 'off'],
    [c, psk, '[2001:db8::1]:51820', '10.66.0.4/32', '1766400123', '1', '2', '25-35'],
  ].map((fields) => fields.join('\t')).join('\n');
  const { backend } = await fakeTools(t, `${dump}\n`);

  const stats = await backend.stats();
  assert.deepEqual([...stats.keys()], [a, b, c]);
  assert.deepEqual(stats.get(a), { latestHandshake: 1766400000000, rxBytes: 1234, txBytes: 56789, endpoint: '198.51.100.9:40000' });
  assert.deepEqual(stats.get(b), { latestHandshake: null, rxBytes: 0, txBytes: 0, endpoint: null });
  assert.equal(stats.get(c).endpoint, '[2001:db8::1]:51820');
  assert.doesNotMatch(JSON.stringify([...stats]), new RegExp(psk.replace(/[+/]/g, '\\$&')));
});

test('command failures surface as WgError with stderr only', async (t) => {
  const { backend, dir, secretsDir } = await fakeTools(t);
  await fs.writeFile(path.join(dir, 'fail'), '');
  const psk = generatePresharedKey();
  const peer = { publicKey: newPublicKey(), presharedKey: psk, allowedIps: ['10.66.0.2/32'] };
  await assert.rejects(backend.addPeer(peer), (err) => {
    assert.ok(err instanceof WgError);
    assert.match(err.message, /boom from awg/);
    assert.ok(!err.message.includes(psk));
    return true;
  });
  assert.deepEqual(await fs.readdir(secretsDir), []);
  await assert.rejects(backend.sync({ privateKey: generatePrivateKey(), listenPort: 1, awg: AWG, peers: [] }), /interface strekoza is not available/);
});

test('key material quoted by awg in an error message is masked', async (t) => {
  const { backend, dir } = await fakeTools(t);
  const leaked = generatePrivateKey();
  await fs.writeFile(
    path.join(dir, 'awg'),
    `#!/bin/sh\necho "Key is not the correct length or format: \\\`${leaked}'" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  await assert.rejects(backend.removePeer(newPublicKey()), (err) => {
    assert.match(err.message, /Key is not the correct length or format: `<key>'/);
    assert.ok(!err.message.includes(leaked));
    return true;
  });
});
