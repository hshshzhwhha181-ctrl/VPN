'use strict';

// Static checks of what gets built and packed: the pinned engine sources, the
// packaging config and the scripts around them. The builds themselves are run
// by hand / in CI (see README).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { endpointOf } = require('../src/core/drivers/mock');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('the Linux engine is built from pinned commits, and awg-quick is taken unmodified', () => {
  const script = read('scripts/build-awg-linux.sh');
  // amneziawg-go v3.1.20261221, amneziawg-tools v3.1.20260812 (AmneziaWG spec, section 3).
  assert.match(script, /^AWG_GO_COMMIT=1015ffbe5c7c17b1911521bdd9c8f63b8bfc5c11$/m);
  assert.match(script, /^AWG_TOOLS_COMMIT=ee0f0a9aa34ff0a0da4b3433b9512781cfe02843$/m);
  assert.match(script, /^AWG_QUICK_SHA256=f4bb0f5d63665ade87f0cb9f2185c43515cff09868637eb311f98f65a318722c$/m);
  assert.match(script, /CGO_ENABLED=0/);
  assert.match(script, /-mod=readonly/, 'the Go build may not rewrite the pinned dependency list');
  for (const file of ['amneziawg-go', 'awg', 'awg-quick', 'VERSIONS', 'SHA256SUMS', 'amneziawg-go.LICENSE.txt', 'amneziawg-tools.COPYING.txt']) {
    assert.ok(script.includes(file), file);
  }
});

test('shell scripts of the build are shellcheck-clean', { skip: fs.existsSync('/usr/bin/shellcheck') ? false : 'shellcheck is not installed' }, () => {
  const result = spawnSync('/usr/bin/shellcheck', [path.join(root, 'scripts/build-awg-linux.sh')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout);
});

test('packaging: the engine and its licences are packed; no WireGuard package or installer is', () => {
  const config = read('electron-builder.yml');
  assert.match(config, /from: resources\/vendor\/linux\/\$\{arch\}\n\s+to: vendor\/linux\/\$\{arch\}/);
  assert.match(config, /- amneziawg-amd64-\*\.msi/);
  assert.match(config, /from: THIRD-PARTY-NOTICES\.md/);
  assert.doesNotMatch(config, /wireguard-tools|wireguard-amd64|fetch-wireguard/);
  const depends = /^deb:\n(?:.*\n)*? {2}depends:\n((?: {4}- .*\n)+)/m.exec(config)[1].trim().split('\n').map((line) => line.trim().slice(2));
  assert.ok(depends.includes('iproute2'));
  assert.ok(depends.includes('nftables | iptables'));
  assert.ok(depends.includes('pkexec | policykit-1'));
  assert.deepEqual(depends.filter((name) => /wireguard|amnezia/i.test(name)), [], 'the engine is bundled, not a dependency');

  const scripts = JSON.parse(read('package.json')).scripts;
  assert.match(scripts['dist:linux'], /build:awg/);
  assert.match(scripts['dist:win'], /fetch:amneziawg/);
  assert.equal(fs.existsSync(path.join(root, 'scripts/fetch-wireguard-msi.js')), false);
  assert.ok(fs.existsSync(path.join(root, 'THIRD-PARTY-NOTICES.md')));
});

test('third-party notices name every bundled program with its licence', () => {
  const notices = read('THIRD-PARTY-NOTICES.md');
  for (const needle of ['amneziawg-go', 'amneziawg-tools', 'awg-quick', 'AmneziaWG for Windows', 'Wintun', 'MIT', 'GPL-2.0', '1015ffbe5c7c17b1911521bdd9c8f63b8bfc5c11', 'ee0f0a9aa34ff0a0da4b3433b9512781cfe02843']) {
    assert.ok(notices.includes(needle), needle);
  }
});

test('mock driver: reads the endpoint of a rendered config', () => {
  assert.deepEqual(endpointOf('[Peer]\nEndpoint = vpn.example.com:51820\nAllowedIPs = 0.0.0.0/0\n'), { host: 'vpn.example.com', port: 51820 });
  assert.deepEqual(endpointOf('Endpoint = [2001:db8::1]:443\n'), { host: '2001:db8::1', port: 443 });
  assert.deepEqual(endpointOf('Endpoint = 127.0.0.1:18201\n'), { host: '127.0.0.1', port: 18201 });
  assert.equal(endpointOf('[Interface]\n'), null);
  assert.equal(endpointOf(null), null);
});
