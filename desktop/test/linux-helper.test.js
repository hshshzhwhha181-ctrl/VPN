'use strict';

// Exercises the root helper without root and without touching the system:
// STREKOZA_HELPER_TEST_ROOT redirects every file it writes into a temp
// directory, and PATH holds nothing but a few real coreutils plus shims that
// record how systemctl, wg and the package manager were called.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { renderConfig } = require('../src/core/config');
const { generateKeyPair } = require('../src/core/keys');
const { enrollmentBody, tempDir } = require('./helpers/fixtures');

const HELPER = path.resolve(__dirname, '..', 'resources', 'linux', 'strekoza-helper');
const REAL_TOOLS = ['sh', 'mktemp', 'mv', 'cat', 'grep', 'install', 'readlink', 'awk', 'chmod', 'dirname', 'mkdir', 'rm', 'rmdir', 'ln', 'touch'];
const skip = process.platform !== 'linux' ? 'the helper is a Linux script' : false;

const validConfig = renderConfig({ privateKey: generateKeyPair().privateKey, enrollment: enrollmentBody() });

function findTool(name) {
  return ['/usr/bin', '/bin'].map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
}

/** A fake system: root directory, tool directory, call log. */
function sandbox(t, { systemd = true, shims = ['systemctl', 'wg', 'wg-quick', 'resolvconf'] } = {}) {
  const root = tempDir(t, 'strekoza-helper-');
  const bin = path.join(root, 'test-bin');
  const log = path.join(root, 'calls.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(log, '');
  if (systemd) fs.mkdirSync(path.join(root, 'run/systemd/system'), { recursive: true });
  for (const tool of REAL_TOOLS) fs.symlinkSync(findTool(tool), path.join(bin, tool));

  const box = {
    root,
    conf: path.join(root, 'etc/wireguard/strekoza.conf'),
    installed: path.join(root, 'usr/local/lib/strekoza/strekoza-helper'),
    policy: path.join(root, 'usr/share/polkit-1/actions/app.strekoza.vpn.policy'),
    shim(name, body = '') {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    },
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
    run(args, { input = '', helper = HELPER, env = {} } = {}) {
      return spawnSync('/bin/sh', [helper, ...args], {
        input,
        encoding: 'utf8',
        env: { PATH: `${bin}:${path.join(root, 'usr/local/sbin')}`, STREKOZA_HELPER_TEST_ROOT: root, ...env },
      });
    },
  };
  for (const name of shims) box.shim(name);
  return box;
}

test('install: writes config, policy and the installed helper, enables and starts the unit', { skip }, (t) => {
  const box = sandbox(t);
  const result = box.run(['install', 'on'], { input: validConfig });
  assert.equal(result.status, 0, result.stderr);

  assert.equal(fs.readFileSync(box.conf, 'utf8'), validConfig);
  assert.equal(fs.statSync(box.conf).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(box.conf)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(box.installed), fs.readFileSync(HELPER));
  assert.equal(fs.statSync(box.installed).mode & 0o777, 0o755);

  const policy = fs.readFileSync(box.policy, 'utf8');
  assert.match(policy, /<action id="app\.strekoza\.vpn\.helper">/);
  assert.match(policy, /<annotate key="org\.freedesktop\.policykit\.exec\.path">\/usr\/local\/lib\/strekoza\/strekoza-helper<\/annotate>/);
  assert.match(policy, /<allow_active>yes<\/allow_active>/);
  assert.match(policy, /<allow_any>auth_admin<\/allow_any>/);

  assert.deepEqual(box.calls(), [
    'systemctl --quiet enable wg-quick@strekoza.service',
    'systemctl restart wg-quick@strekoza.service',
  ]);
});

test('install off: does not enable start at boot', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'off'], { input: validConfig }).status, 0);
  assert.deepEqual(box.calls(), [
    'systemctl --quiet disable wg-quick@strekoza.service',
    'systemctl restart wg-quick@strekoza.service',
  ]);
});

test('install: refuses systems without systemd before touching anything', { skip }, (t) => {
  const box = sandbox(t, { systemd: false });
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 22);
  assert.equal(fs.existsSync(box.conf), false);
  assert.equal(fs.existsSync(box.installed), false);
  assert.deepEqual(box.calls(), []);
});

test('install: an invalid config stops everything', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'on'], { input: `${validConfig}PostUp = id\n` }).status, 2);
  assert.equal(fs.existsSync(box.conf), false);
  assert.equal(fs.existsSync(box.installed), false);
  assert.equal(fs.existsSync(box.policy), false);
  assert.deepEqual(box.calls(), []);
});

test('install: needs an explicit on/off', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install'], { input: validConfig }).status, 2);
  assert.equal(box.run(['install', 'yes; reboot'], { input: validConfig }).status, 2);
  assert.deepEqual(box.calls(), []);
});

test('install: installs wireguard-tools through the package manager when missing', { skip }, (t) => {
  const box = sandbox(t, { shims: ['systemctl', 'wg', 'resolvconf'] });
  // The fake apt-get "installs" wg-quick by dropping a shim next to itself.
  box.shim('apt-get', 'case "$*" in *wireguard-tools*) printf "#!/bin/sh\\n" > "$(dirname "$0")/wg-quick"; chmod +x "$(dirname "$0")/wg-quick";; esac');
  const result = box.run(['install', 'on'], { input: validConfig });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(box.calls()[0], 'apt-get install -y --no-install-recommends wireguard-tools');
});

test('install: exit 20 when WireGuard cannot be installed', { skip }, (t) => {
  const box = sandbox(t, { shims: ['systemctl', 'wg', 'resolvconf'] });
  box.shim('dnf', 'exit 1');
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 20);
  assert.deepEqual(box.calls(), ['dnf install -y wireguard-tools']);
  assert.equal(fs.existsSync(box.installed), false, 'setup is not marked complete');
});

test('install: provides resolvconf through systemd-resolved when the config sets DNS', { skip }, (t) => {
  const box = sandbox(t, { shims: ['systemctl', 'wg', 'wg-quick', 'resolvectl'] });
  const result = box.run(['install', 'on'], { input: validConfig });
  assert.equal(result.status, 0, result.stderr);
  const link = path.join(box.root, 'usr/local/sbin/resolvconf');
  assert.equal(fs.readlinkSync(link), path.join(box.root, 'test-bin/resolvectl'));
  assert.ok(box.calls().includes('systemctl is-active --quiet systemd-resolved.service'));
});

test('install: exit 21 when DNS cannot be applied; no resolvconf needed without a DNS line', { skip }, (t) => {
  const withoutResolvconf = { shims: ['systemctl', 'wg', 'wg-quick'] };
  assert.equal(sandbox(t, withoutResolvconf).run(['install', 'on'], { input: validConfig }).status, 21);
  const noDns = validConfig.replace(/^DNS = .*\n/m, '');
  assert.equal(sandbox(t, withoutResolvconf).run(['install', 'on'], { input: noDns }).status, 0);
});

test('the installed copy refuses "install" (it is callable without a password)', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  const again = box.run(['install', 'on'], { input: validConfig, helper: box.installed });
  assert.equal(again.status, 2);
  assert.match(again.stderr, /application copy/);
});

test('write-config: replaces the config with a validated copy', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['write-config'], { input: validConfig }).status, 0);
  const next = validConfig.replace('10.66.0.7/32', '10.66.0.99/32');
  assert.equal(box.run(['write-config'], { input: next }).status, 0);
  assert.equal(fs.readFileSync(box.conf, 'utf8'), next);
  assert.equal(fs.statSync(box.conf).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(box.conf)), ['strekoza.conf']);
  assert.deepEqual(box.calls(), [], 'writing the config runs nothing');
});

test('write-config accepts the largest config the client can render', { skip }, (t) => {
  const widest = 'ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255/128';
  const largest = renderConfig({
    privateKey: generateKeyPair().privateKey,
    enrollment: enrollmentBody({
      peer: { address6: widest, dns: Array(4).fill('ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255'), mtu: 1500 },
      server: {
        endpoint: `[ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255]:65535`,
        allowedIPs: Array(16).fill(widest),
        persistentKeepalive: 65535,
      },
    }),
  });
  const box = sandbox(t);
  const result = box.run(['write-config'], { input: largest });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(box.conf, 'utf8'), largest);
});

const line = (after, extra) => validConfig.replace(`${after}\n`, `${after}\n${extra}\n`);
const REJECTED_CONFIGS = {
  'PostUp hook': line('[Interface]', 'PostUp = touch /tmp/pwned'),
  'PreUp hook': line('[Interface]', 'PreUp = id'),
  'PreDown hook': line('[Interface]', 'PreDown = id'),
  'PostDown hook': line('[Interface]', 'PostDown = id'),
  'SaveConfig': line('[Interface]', 'SaveConfig = true'),
  'Table': line('[Interface]', 'Table = off'),
  'FwMark': line('[Interface]', 'FwMark = 51820'),
  'hook in the peer section': line('[Peer]', 'PostUp = id'),
  'lower-case hook': line('[Interface]', 'postup = id'),
  'hook without spaces': line('[Interface]', 'PostUp=id'),
  'unknown key': line('[Peer]', 'Color = blue'),
  'interface key in the peer section': line('[Peer]', 'MTU = 1280'),
  'key before any section': `MTU = 1280\n${validConfig}`,
  'comment line': line('[Interface]', '# just a comment'),
  'unknown section': `${validConfig}\n[Extra]\n`,
  'duplicate section': `${validConfig}\n[Peer]\n`,
  'duplicate key': line('[Interface]', 'MTU = 1400'),
  'command substitution in Address': validConfig.replace('10.66.0.7/32', '$(reboot)'),
  'semicolon in DNS': validConfig.replace('1.1.1.1', '1.1.1.1; reboot'),
  'host name in DNS': validConfig.replace('1.1.1.1', 'dns.example.com'),
  'shell syntax in Endpoint': validConfig.replace('vpn.example.com:51820', 'vpn.example.com:51820 `id`'),
  'non-numeric MTU': validConfig.replace('MTU = 1280', 'MTU = 12e3'),
  'oversized MTU': validConfig.replace('MTU = 1280', 'MTU = 128000'),
  'short private key': validConfig.replace(/PrivateKey = .*/, 'PrivateKey = AAAA'),
  'key with bad characters': validConfig.replace(/PublicKey = .{4}/, 'PublicKey = $(x)'),
  'CRLF line endings': validConfig.replace(/\n/g, '\r\n'),
  'missing peer public key': validConfig.replace(/PublicKey = .*\n/, ''),
  'missing endpoint': validConfig.replace(/Endpoint = .*\n/, ''),
  'missing address': validConfig.replace(/Address = .*\n/, ''),
  'empty input': '',
  'too many lines': `${validConfig}${'\n'.repeat(40)}`,
  'overlong line': validConfig.replace('0.0.0.0/0', Array(100).fill('10.0.0.0/8').join(', ')),
};
for (const [name, config] of Object.entries(REJECTED_CONFIGS)) {
  test(`write-config rejects: ${name}`, { skip }, (t) => {
    const box = sandbox(t);
    assert.equal(box.run(['write-config'], { input: validConfig }).status, 0);
    const result = box.run(['write-config'], { input: config });
    assert.equal(result.status, 2, `stdout: ${result.stdout} stderr: ${result.stderr}`);
    assert.equal(fs.readFileSync(box.conf, 'utf8'), validConfig, 'the previous config is untouched');
    assert.deepEqual(fs.readdirSync(path.dirname(box.conf)), ['strekoza.conf'], 'no temp file left');
    assert.deepEqual(box.calls(), []);
  });
}

test('up, down and autostart control exactly the one unit', { skip }, (t) => {
  const box = sandbox(t);
  for (const args of [['up'], ['down'], ['autostart', 'on'], ['autostart', 'off']]) {
    assert.equal(box.run(args).status, 0);
  }
  assert.deepEqual(box.calls(), [
    'systemctl restart wg-quick@strekoza.service',
    'systemctl stop wg-quick@strekoza.service',
    'systemctl --quiet enable wg-quick@strekoza.service',
    'systemctl --quiet disable wg-quick@strekoza.service',
  ]);
});

test('up reports a unit that failed to start; extra arguments change nothing', { skip }, (t) => {
  const box = sandbox(t, { shims: ['wg', 'wg-quick'] });
  box.shim('systemctl', 'exit 1');
  assert.equal(box.run(['up', 'other.service']).status, 23);
  assert.deepEqual(box.calls(), ['systemctl restart wg-quick@strekoza.service']);
  assert.equal(box.run(['autostart', 'maybe']).status, 2);
});

test('stats: prints handshake and counters, never key material', { skip }, (t) => {
  const box = sandbox(t, { shims: ['systemctl', 'wg-quick'] });
  box.shim('wg', 'printf "PRIVATEKEY\\tPUBLICKEY\\t51820\\toff\\n"; printf "PEERKEY\\tPRESHARED\\t203.0.113.7:51820\\t0.0.0.0/0\\t1767225600\\t123456\\t7890\\t25\\n"');
  const result = box.run(['stats']);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '1767225600 123456 7890\n');
  assert.deepEqual(box.calls(), ['wg show strekoza dump']);
});

test('remove: stops the tunnel and deletes what install created', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  assert.equal(box.run(['remove'], { helper: box.installed }).status, 0);
  for (const file of [box.conf, box.policy, box.installed, path.dirname(box.installed)]) {
    assert.equal(fs.existsSync(file), false, file);
  }
  assert.deepEqual(box.calls().slice(-2), [
    'systemctl stop wg-quick@strekoza.service',
    'systemctl --quiet disable wg-quick@strekoza.service',
  ]);
});

test('unknown or missing actions are refused', { skip }, (t) => {
  const box = sandbox(t);
  for (const args of [[], ['shell'], ['--help'], ['write-config; id']]) {
    assert.equal(box.run(args, { input: validConfig }).status, 2);
  }
  assert.deepEqual(box.calls(), []);
});

test('the test hook is ignored when the helper is started by pkexec', { skip }, (t) => {
  // With PKEXEC_UID set the helper must use the real system paths. Here that
  // means: not root -> refuse; root on a machine without systemd -> exit 22.
  // (As root on a systemd machine the call would really install, so skip.)
  const isRoot = process.getuid() === 0;
  if (isRoot && fs.existsSync('/run/systemd/system')) {
    t.skip('would modify this system');
    return;
  }
  const box = sandbox(t);
  const result = box.run(['install', 'on'], { input: validConfig, env: { PKEXEC_UID: '1000' } });
  assert.equal(result.status, isRoot ? 22 : 2);
  assert.equal(fs.existsSync(box.conf), false, 'nothing was written under the test root');
  assert.deepEqual(box.calls(), [], 'PATH shims were not used');
});

test('shellcheck is clean', { skip: skip || (findTool('shellcheck') ? false : 'shellcheck is not installed') }, () => {
  const result = spawnSync(findTool('shellcheck'), ['-s', 'sh', HELPER], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout);
});
