// Exercises the kernel backend against stand-in `wg` and `ip` executables
// that record how they were called. The real tools are covered by the
// integration smoke test, which needs root and a tun device.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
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
  for (const name of ['wg', 'ip']) {
    await fs.writeFile(path.join(dir, name), script(name), { mode: 0o755 });
  }
  await fs.writeFile(path.join(dir, 'dump'), dump);
  const backend = new KernelBackend({ iface: 'strekoza', secretsDir, wgBin: path.join(dir, 'wg'), ipBin: path.join(dir, 'ip') });
  const calls = async () => (await fs.readFile(record, 'utf8').catch(() => '')).trimEnd().split('\n');
  return { backend, calls, dir, secretsDir };
}

test('sync feeds wg syncconf from a private file that is removed afterwards', async (t) => {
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
  await backend.sync({ privateKey, listenPort: 51820, peers });

  const log = await calls();
  assert.equal(log[0], 'ip [-o] [link] [show] [dev] [strekoza]');
  assert.equal(log[1], 'wg [syncconf] [strekoza] [<file>]');
  assert.deepEqual(log.slice(2), [
    'FILE mode=600 <[Interface]',
    `PrivateKey = ${privateKey}`,
    'ListenPort = 51820',
    '[Peer]',
    `PublicKey = ${peers[0].publicKey}`,
    `PresharedKey = ${peers[0].presharedKey}`,
    'AllowedIPs = 10.66.0.2/32, fd66:6666:6666::2/128',
    '[Peer]',
    `PublicKey = ${peers[1].publicKey}`,
    'AllowedIPs = 10.66.0.3/32',
    '>',
  ]);
  assert.deepEqual(await fs.readdir(secretsDir), ['state.json']);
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
    `wg [set] [strekoza] [peer] [${withPsk.publicKey}] [preshared-key] [<file>] [allowed-ips] [10.66.0.2/32,fd66:6666:6666::2/128]`,
    `FILE mode=600 <${withPsk.presharedKey}`,
    '>',
    `wg [set] [strekoza] [peer] [${withoutPsk.publicKey}] [allowed-ips] [10.66.0.3/32]`,
    `wg [set] [strekoza] [peer] [${withPsk.publicKey}] [remove]`,
  ]);
  const argvLines = log.filter((line) => line.startsWith('wg '));
  assert.ok(argvLines.every((line) => !line.includes(withPsk.presharedKey)));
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
    await assert.rejects(backend.sync({ privateKey: generatePrivateKey(), listenPort: 51820, peers: [peer] }), WgError);
  }
  await assert.rejects(backend.removePeer('x y'), WgError);
  await assert.rejects(backend.sync({ privateKey: 'nope', listenPort: 51820, peers: [] }), WgError);
  // Only the harmless interface probe was ever executed.
  assert.ok((await calls()).every((line) => line === 'ip [-o] [link] [show] [dev] [strekoza]'));
});

test('stats parses `wg show dump` and keeps secrets out', async (t) => {
  const [a, b, c] = [newPublicKey(), newPublicKey(), newPublicKey()];
  const psk = generatePresharedKey();
  const dump = [
    [generatePrivateKey(), newPublicKey(), '51820', 'off'],
    [a, psk, '198.51.100.9:40000', '10.66.0.2/32,fd66:6666:6666::2/128', '1766400000', '1234', '56789', 'off'],
    [b, '(none)', '(none)', '10.66.0.3/32', '0', '0', '0', 'off'],
    [c, psk, '[2001:db8::1]:51820', '10.66.0.4/32', '1766400123', '1', '2', '25'],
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
    assert.match(err.message, /boom from wg/);
    assert.ok(!err.message.includes(psk));
    return true;
  });
  assert.deepEqual(await fs.readdir(secretsDir), []);
  await assert.rejects(backend.sync({ privateKey: generatePrivateKey(), listenPort: 1, peers: [] }), /interface strekoza is not available/);
});

test('key material quoted by wg in an error message is masked', async (t) => {
  const { backend, dir } = await fakeTools(t);
  const leaked = generatePrivateKey();
  await fs.writeFile(
    path.join(dir, 'wg'),
    `#!/bin/sh\necho "Key is not the correct length or format: \\\`${leaked}'" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  await assert.rejects(backend.removePeer(newPublicKey()), (err) => {
    assert.match(err.message, /Key is not the correct length or format: `<key>'/);
    assert.ok(!err.message.includes(leaked));
    return true;
  });
});
