'use strict';

// Exercises the root helper without root and without touching the system:
// STREKOZA_HELPER_TEST_ROOT redirects every file it writes into a temp
// directory, and PATH holds nothing but a few real coreutils plus shims that
// record how systemctl and the package manager were called. The helper runs
// from a stand-in "application copy" that carries the engine files next to it,
// the way the driver hands them over.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { renderConfig, AD_BLOCK_DNS } = require('../src/core/config');
const { generateKeyPair } = require('../src/core/keys');
const { awgProfile, enrollmentBody, tempDir } = require('./helpers/fixtures');

const HELPER = path.resolve(__dirname, '..', 'resources', 'linux', 'strekoza-helper');
const REAL_TOOLS = ['sh', 'mktemp', 'mv', 'cat', 'grep', 'install', 'readlink', 'awk', 'chmod', 'dirname', 'mkdir', 'rm', 'rmdir', 'ln', 'touch'];
const ENGINE_FILES = ['amneziawg-go', 'awg', 'awg-quick'];
const UNIT = 'strekoza-awg.service';
const LEGACY_UNIT = 'wg-quick@strekoza.service';
const SYSTEM_SHIMS = ['systemctl', 'resolvconf', 'bash', 'ip', 'nft'];
const skip = process.platform !== 'linux' ? 'the helper is a Linux script' : false;

const privateKey = generateKeyPair().privateKey;
const validConfig = renderConfig({ privateKey, enrollment: enrollmentBody() });
const configWith = (awg, overrides = {}) => renderConfig({ privateKey, enrollment: enrollmentBody({ ...overrides, awg: { ...awgProfile, ...awg } }) });

function findTool(name) {
  return ['/usr/bin', '/bin'].map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
}

/** A fake system: root directory, tool directory, application copy, call log. */
function sandbox(t, { systemd = true, shims = SYSTEM_SHIMS, engine = ENGINE_FILES } = {}) {
  const root = tempDir(t, 'strekoza-helper-');
  const bin = path.join(root, 'test-bin');
  const app = path.join(root, 'app');
  const log = path.join(root, 'calls.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
  fs.writeFileSync(log, '');
  if (systemd) fs.mkdirSync(path.join(root, 'run/systemd/system'), { recursive: true });
  for (const tool of REAL_TOOLS) fs.symlinkSync(findTool(tool), path.join(bin, tool));
  fs.copyFileSync(HELPER, path.join(app, 'strekoza-helper'));
  // Stand-ins for the engine: each says which file it is and logs its calls.
  for (const name of engine) {
    fs.writeFileSync(path.join(app, 'bin', name), `#!/bin/sh\n# shipped ${name}\necho "${name} $*" >> "${log}"\n`, { mode: 0o755 });
  }

  const libDir = path.join(root, 'usr/local/lib/strekoza');
  const box = {
    root,
    app,
    conf: path.join(root, 'etc/strekoza/strekoza.conf'),
    legacyConf: path.join(root, 'etc/wireguard/strekoza.conf'),
    unit: path.join(root, 'etc/systemd/system', UNIT),
    binDir: path.join(libDir, 'bin'),
    installed: path.join(libDir, 'strekoza-helper'),
    policy: path.join(root, 'usr/share/polkit-1/actions/app.strekoza.vpn.policy'),
    shim(name, body = '') {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    },
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
    run(args, { input = '', helper = path.join(app, 'strekoza-helper'), env = {} } = {}) {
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

test('install: writes config, engine, unit, policy and the installed helper, enables and starts the unit', { skip }, (t) => {
  const box = sandbox(t);
  const result = box.run(['install', 'on'], { input: validConfig });
  assert.equal(result.status, 0, result.stderr);

  assert.equal(fs.readFileSync(box.conf, 'utf8'), validConfig);
  assert.equal(fs.statSync(box.conf).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(box.conf)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(box.installed), fs.readFileSync(HELPER));
  assert.equal(fs.statSync(box.installed).mode & 0o777, 0o755);

  // The engine: the three shipped files, byte for byte, plus the ip stand-in.
  assert.deepEqual(fs.readdirSync(box.binDir).sort(), ['amneziawg-go', 'awg', 'awg-quick', 'ip']);
  for (const name of ENGINE_FILES) {
    assert.deepEqual(fs.readFileSync(path.join(box.binDir, name)), fs.readFileSync(path.join(box.app, 'bin', name)), name);
    assert.equal(fs.statSync(path.join(box.binDir, name)).mode & 0o777, 0o755);
  }

  const unit = fs.readFileSync(box.unit, 'utf8');
  assert.equal(fs.statSync(box.unit).mode & 0o777, 0o644);
  assert.match(unit, /^Type=oneshot$/m);
  assert.match(unit, /^RemainAfterExit=yes$/m);
  assert.ok(unit.includes(`ExecStart=${box.binDir}/awg-quick up ${box.conf}\n`), unit);
  assert.ok(unit.includes(`ExecStop=${box.binDir}/awg-quick down ${box.conf}\n`), unit);
  assert.ok(unit.includes(`Environment=WG_QUICK_USERSPACE_IMPLEMENTATION=${box.binDir}/amneziawg-go\n`), unit);
  assert.ok(unit.includes(`Environment=PATH=${box.binDir}:`), 'the bundled tools come first');
  assert.match(unit, /^WantedBy=multi-user\.target$/m);
  assert.doesNotMatch(unit, /wg-quick@|\/etc\/wireguard|\/etc\/amnezia/);

  const policy = fs.readFileSync(box.policy, 'utf8');
  assert.match(policy, /<action id="app\.strekoza\.vpn\.helper">/);
  assert.match(policy, /<annotate key="org\.freedesktop\.policykit\.exec\.path">\/usr\/local\/lib\/strekoza\/strekoza-helper<\/annotate>/);
  assert.match(policy, /<allow_active>yes<\/allow_active>/);
  assert.match(policy, /<allow_any>auth_admin<\/allow_any>/);

  assert.deepEqual(box.calls(), [
    'systemctl daemon-reload',
    `systemctl --quiet enable ${UNIT}`,
    `systemctl restart ${UNIT}`,
  ]);
});

test('install: accepts the DNS servers of the ad filter', { skip }, (t) => {
  const box = sandbox(t);
  const filtered = renderConfig({ privateKey, enrollment: enrollmentBody(), dns: AD_BLOCK_DNS });
  const result = box.run(['install', 'on'], { input: filtered });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(box.conf, 'utf8'), filtered);
});

test('install off: does not enable start at boot', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'off'], { input: validConfig }).status, 0);
  assert.deepEqual(box.calls(), [
    'systemctl daemon-reload',
    `systemctl --quiet disable ${UNIT}`,
    `systemctl restart ${UNIT}`,
  ]);
});

test('install: the ip stand-in starts the bundled engine for the tunnel link and passes everything else on', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  const shim = path.join(box.binDir, 'ip');
  assert.equal(fs.statSync(shim).mode & 0o777, 0o755);
  const before = box.calls().length;
  // Exactly what awg-quick runs to create the interface.
  assert.equal(spawnSync(shim, ['link', 'add', 'strekoza', 'type', 'amneziawg'], { encoding: 'utf8' }).status, 0);
  assert.deepEqual(box.calls().slice(before), ['amneziawg-go strekoza'], 'the userspace engine, never the kernel module');
  // Anything else is not for the stand-in. (The real ip lives outside the sandbox;
  // here it is enough that the engine is not started.)
  for (const args of [['link', 'add', 'other', 'type', 'amneziawg'], ['link', 'add', 'strekoza', 'type', 'wireguard'], ['-4', 'address', 'add', '10.66.0.7/32', 'dev', 'strekoza']]) {
    spawnSync(shim, args, { encoding: 'utf8' });
  }
  assert.deepEqual(box.calls().slice(before), ['amneziawg-go strekoza']);
});

test('install: refuses to run without the engine files next to it', { skip }, (t) => {
  const box = sandbox(t, { engine: ['amneziawg-go', 'awg'] });
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 24);
  assert.equal(fs.existsSync(box.conf), false);
  assert.equal(fs.existsSync(box.installed), false);
  assert.deepEqual(box.calls(), []);
});

test('install: an update stops the running tunnel before replacing its engine', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  fs.writeFileSync(path.join(box.app, 'bin', 'awg'), '#!/bin/sh\n# a newer awg\n', { mode: 0o755 });
  const before = box.calls().length;
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  assert.deepEqual(box.calls().slice(before), [
    `systemctl stop ${UNIT}`,
    'systemctl daemon-reload',
    `systemctl --quiet enable ${UNIT}`,
    `systemctl restart ${UNIT}`,
  ]);
  assert.equal(fs.readFileSync(path.join(box.binDir, 'awg'), 'utf8'), '#!/bin/sh\n# a newer awg\n');
});

test('install: migrates from the WireGuard-based setup (wg-quick@strekoza, /etc/wireguard)', { skip }, (t) => {
  const box = sandbox(t);
  fs.mkdirSync(path.dirname(box.legacyConf), { recursive: true });
  fs.writeFileSync(box.legacyConf, '[Interface]\nPrivateKey = old\n', { mode: 0o600 });
  fs.writeFileSync(path.join(path.dirname(box.legacyConf), 'office.conf'), 'someone else\'s tunnel\n');
  const result = box.run(['install', 'on'], { input: validConfig });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(box.legacyConf), false, 'the old config with its keys is gone');
  assert.deepEqual(fs.readdirSync(path.dirname(box.legacyConf)), ['office.conf'], 'other WireGuard tunnels are left alone');
  assert.deepEqual(box.calls(), [
    `systemctl stop ${LEGACY_UNIT}`,
    `systemctl --quiet disable ${LEGACY_UNIT}`,
    'systemctl daemon-reload',
    `systemctl --quiet enable ${UNIT}`,
    `systemctl restart ${UNIT}`,
  ], 'the old tunnel goes down before the new one comes up');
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

test('install: needs no WireGuard or AmneziaWG package from the system', { skip }, (t) => {
  const box = sandbox(t);
  // A package manager is present; it must not be asked for anything.
  box.shim('apt-get');
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  assert.deepEqual(box.calls().filter((call) => call.startsWith('apt-get')), []);
});

test('install: asks the package manager for the packet filter when the tunnel takes the default route', { skip }, (t) => {
  const box = sandbox(t, { shims: ['systemctl', 'resolvconf', 'bash', 'ip'] });
  // The fake apt-get "installs" nft by dropping a shim next to itself.
  box.shim('apt-get', 'case "$*" in *nftables*) printf "#!/bin/sh\\n" > "$(dirname "$0")/nft"; chmod +x "$(dirname "$0")/nft";; esac');
  const result = box.run(['install', 'on'], { input: validConfig });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(box.calls()[0], 'apt-get install -y --no-install-recommends nftables');
});

test('install: exit 20 when a system program is missing and cannot be installed', { skip }, (t) => {
  const noFilter = sandbox(t, { shims: ['systemctl', 'resolvconf', 'bash', 'ip'] });
  noFilter.shim('dnf', 'exit 1');
  assert.equal(noFilter.run(['install', 'on'], { input: validConfig }).status, 20);
  assert.deepEqual(noFilter.calls(), ['dnf install -y nftables']);
  assert.equal(fs.existsSync(noFilter.installed), false, 'setup is not marked complete');

  const noIp = sandbox(t, { shims: ['systemctl', 'resolvconf', 'bash', 'nft'] });
  assert.equal(noIp.run(['install', 'on'], { input: validConfig }).status, 20);
  assert.equal(fs.existsSync(noIp.installed), false);

  // iptables-restore does instead of nft, and a split tunnel needs neither.
  const iptables = sandbox(t, { shims: ['systemctl', 'resolvconf', 'bash', 'ip', 'iptables-restore'] });
  assert.equal(iptables.run(['install', 'on'], { input: validConfig }).status, 0);
  const split = sandbox(t, { shims: ['systemctl', 'resolvconf', 'bash', 'ip'] });
  assert.equal(split.run(['install', 'on'], { input: configWith({}, { server: { allowedIPs: ['10.66.0.0/22'] } }) }).status, 0);
});

test('install: provides resolvconf through systemd-resolved when the config sets DNS', { skip }, (t) => {
  const box = sandbox(t, { shims: ['systemctl', 'bash', 'ip', 'nft', 'resolvectl'] });
  const result = box.run(['install', 'on'], { input: validConfig });
  assert.equal(result.status, 0, result.stderr);
  const link = path.join(box.root, 'usr/local/sbin/resolvconf');
  assert.equal(fs.readlinkSync(link), path.join(box.root, 'test-bin/resolvectl'));
  assert.ok(box.calls().includes('systemctl is-active --quiet systemd-resolved.service'));
});

test('install: exit 21 when DNS cannot be applied; no resolvconf needed without a DNS line', { skip }, (t) => {
  const withoutResolvconf = { shims: ['systemctl', 'bash', 'ip', 'nft'] };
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
      peer: { address6: widest, dns: Array(4).fill('ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255'), mtu: 1388 },
      server: {
        endpoint: `[ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255]:65535`,
        allowedIPs: Array(16).fill(widest),
        persistentKeepalive: 65535,
      },
      awg: {
        v: 1, jc: 16, jmin: 1279, jmax: 1280, s1: 150, s2: 149, s3: 64, s4: 32,
        h1: '1000000000-1999999999', h2: '2000000000-2999999999', h3: '3000000000-3999999999', h4: '4000000000-4294967295',
        // Five signature packets of the greatest length the client accepts (600 characters).
        ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`i${n}`, `<b 0x${'ab'.repeat(256)}><b 0x${'cd'.repeat(32)}><r 900><t>`])),
      },
    }),
  });
  assert.equal(largest.split('\n').length - 1, 28, 'well below the helper\'s limit of 48 lines');
  const box = sandbox(t);
  const result = box.run(['write-config'], { input: largest });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(box.conf, 'utf8'), largest);
});

test('write-config accepts what the client renders for the edges of the obfuscation profile', { skip }, (t) => {
  const ACCEPTED = {
    'single-value headers': configWith({ h1: '1', h2: '2', h3: '3', h4: '4' }),
    'header bounds': configWith({ h1: '0', h2: '1-2', h3: '3-4294967294', h4: '4294967295' }),
    'no padding at all': configWith({ s1: 0, s2: 0, s3: 0, s4: 0 }),
    'smallest junk': configWith({ jc: 1, jmin: 1, jmax: 2 }),
    'largest junk and padding': configWith({ jc: 16, jmin: 1279, jmax: 1280, s1: 150, s2: 149, s3: 64, s4: 32 }),
    'every signature tag': configWith({ i1: '<b 0xc0ffee><t><r 16><rc 8><rd 4>', i5: '<r 999><r 197><t>' }),
    'split tunnel without DNS': configWith({}, { peer: { dns: [], address6: null }, server: { allowedIPs: ['10.66.0.0/22'], persistentKeepalive: 0 }, presharedKey: null }),
  };
  for (const [name, config] of Object.entries(ACCEPTED)) {
    const box = sandbox(t);
    const result = box.run(['write-config'], { input: config });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(fs.readFileSync(box.conf, 'utf8'), config, name);
  }
});

const line = (after, extra) => validConfig.replace(`${after}\n`, `${after}\n${extra}\n`);
const set = (key, value) => {
  assert.match(validConfig, new RegExp(`^${key} = .*$`, 'm'));
  return validConfig.replace(new RegExp(`^${key} = .*$`, 'm'), `${key} = ${value}`);
};
const drop = (key) => validConfig.replace(new RegExp(`^${key} = .*\n`, 'm'), '');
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
  // --- AmneziaWG keys: a plain WireGuard config is not accepted ---
  'no obfuscation keys at all': validConfig.replace(/^(Jc|Jmin|Jmax|S[1-4]|H[1-4]) = .*\n/gm, ''),
  'missing Jc': drop('Jc'),
  'missing Jmin': drop('Jmin'),
  'missing Jmax': drop('Jmax'),
  'missing H1': drop('H1'),
  'missing H4': drop('H4'),
  'obfuscation key in the peer section': line('[Peer]', 'I1 = <t>'),
  'duplicate H1': line('[Interface]', 'H1 = 5'),
  // --- AmneziaWG keys the client never writes ---
  'J1 (old signature key)': line('[Interface]', 'J1 = <t>'),
  'Itime': line('[Interface]', 'Itime = 60'),
  'I6': line('[Interface]', 'I6 = <t>'),
  'H5': line('[Interface]', 'H5 = 9'),
  'S5': line('[Interface]', 'S5 = 9'),
  'lower-case jc': drop('Jc').replace('Jmin = ', 'jc = 4\nJmin = '),
  // --- AmneziaWG values ---
  'Jc zero': set('Jc', '0'),
  'Jc too large': set('Jc', '17'),
  'Jc negative': set('Jc', '-1'),
  'Jc not a number': set('Jc', 'four'),
  'Jc with leading zero': set('Jc', '04'),
  'Jc hexadecimal': set('Jc', '0x4'),
  'Jc with command substitution': set('Jc', '$(id)'),
  'Jc with a second value': set('Jc', '4 5'),
  'Jc empty': set('Jc', ''),
  'Jc absurdly long': set('Jc', '9'.repeat(40)),
  'Jmin zero': set('Jmin', '0'),
  'Jmax too large': set('Jmax', '1281'),
  'Jmin equal to Jmax': set('Jmin', '87'),
  'Jmin above Jmax': set('Jmin', '90'),
  'S1 zero written out': set('S1', '0'),
  'S1 too large': set('S1', '151'),
  'S2 too large': set('S2', '151'),
  'S3 too large': set('S3', '65'),
  'S4 too large': set('S4', '33'),
  'S4 with shell syntax': set('S4', '12; reboot'),
  'paddings that make two handshake messages equal': set('S1', '10').replace('S2 = 22', 'S2 = 66'), // 148 + 10 == 92 + 66
  'S2 and S3 that collide': set('S2', '12'), // 92 + 12 == 64 + 40
  'S4 that does not fit the MTU': set('MTU', '1409'),
  'H1 not a number': set('H1', 'abc'),
  'H1 empty': set('H1', ''),
  'H1 negative': set('H1', '-5'),
  'H1 open range': set('H1', '5-'),
  'H1 reversed range': set('H1', '9-5'),
  'H1 above 32 bits': set('H1', '4294967296'),
  'H1 range end above 32 bits': set('H1', '5-4294967296'),
  'H1 with leading zero': set('H1', '05'),
  'H1 three numbers': set('H1', '1-2-3'),
  'H1 with a space': set('H1', '5 6'),
  'H1 with command substitution': set('H1', '$(reboot)'),
  'H1 with backticks': set('H1', '`id`'),
  'H1 overlapping H2': set('H1', '1678580771'),
  'H1 range overlapping H4': set('H1', '100-119074661'),
  'H3 equal to H2': set('H3', '1678580771-1828181429'),
  'I1 free text': line('[Interface]', 'I1 = hello'),
  'I1 unknown tag': line('[Interface]', 'I1 = <x 5>'),
  'I1 upper-case hex': line('[Interface]', 'I1 = <b 0xAB>'),
  'I1 odd number of hex digits': line('[Interface]', 'I1 = <b 0xabc>'),
  'I1 empty bytes': line('[Interface]', 'I1 = <b 0x>'),
  'I1 zero count': line('[Interface]', 'I1 = <r 0>'),
  'I1 four-digit count': line('[Interface]', 'I1 = <r 1000>'),
  'I1 with trailing text': line('[Interface]', 'I1 = <t> PostUp'),
  'I1 with command substitution': line('[Interface]', 'I1 = <b 0xaa>$(id)'),
  'I1 with a semicolon': line('[Interface]', 'I1 = <t>; reboot'),
  'I1 empty': line('[Interface]', 'I1 = '),
  'I1 with too many bytes in one tag': line('[Interface]', `I1 = <b 0x${'ab'.repeat(257)}>`),
  'I1 larger than a datagram': line('[Interface]', 'I1 = <r 999><r 198><t>'), // 1201 bytes
  'I1 longer than 600 characters': line('[Interface]', `I1 = ${'<t>'.repeat(201)}`),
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
    `systemctl restart ${UNIT}`,
    `systemctl stop ${UNIT}`,
    `systemctl --quiet enable ${UNIT}`,
    `systemctl --quiet disable ${UNIT}`,
  ]);
});

test('up reports a unit that failed to start; extra arguments change nothing', { skip }, (t) => {
  const box = sandbox(t, { shims: [] });
  box.shim('systemctl', 'exit 1');
  assert.equal(box.run(['up', 'other.service']).status, 23);
  assert.deepEqual(box.calls(), [`systemctl restart ${UNIT}`]);
  assert.equal(box.run(['autostart', 'maybe']).status, 2);
});

test('stats: asks the bundled awg, prints handshake and counters, never key material', { skip }, (t) => {
  const box = sandbox(t);
  // A system-wide awg or wg must not be what answers.
  box.shim('awg', 'echo "0 0 0"');
  box.shim('wg', 'echo "0 0 0"');
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  // The interface line of an AmneziaWG dump is longer than WireGuard's; the peer line is the same.
  fs.writeFileSync(path.join(box.binDir, 'awg'), [
    '#!/bin/sh',
    `echo "bundled-awg $*" >> "${path.join(box.root, 'calls.log')}"`,
    'printf "PRIVATEKEY\\tPUBLICKEY\\t51820\\t4\\t24\\t87\\t123\\t22\\t40\\t12\\t1-2\\t3-4\\t5-6\\t7-8\\t(null)\\t(null)\\t(null)\\t(null)\\t(null)\\toff\\n"',
    'printf "PEERKEY\\tPRESHARED\\t203.0.113.7:51820\\t0.0.0.0/0\\t1767225600\\t123456\\t7890\\t25\\n"',
    '',
  ].join('\n'), { mode: 0o755 });
  const before = box.calls().length;
  const result = box.run(['stats'], { helper: box.installed });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '1767225600 123456 7890\n');
  assert.deepEqual(box.calls().slice(before), ['bundled-awg show strekoza dump']);
});

test('remove: stops the tunnel and deletes what install created', { skip }, (t) => {
  const box = sandbox(t);
  assert.equal(box.run(['install', 'on'], { input: validConfig }).status, 0);
  const before = box.calls().length;
  assert.equal(box.run(['remove'], { helper: box.installed }).status, 0);
  for (const file of [box.conf, path.dirname(box.conf), box.unit, box.policy, box.installed, box.binDir, path.dirname(box.installed)]) {
    assert.equal(fs.existsSync(file), false, file);
  }
  assert.deepEqual(box.calls().slice(before), [
    `systemctl stop ${UNIT}`,
    `systemctl --quiet disable ${UNIT}`,
    'systemctl daemon-reload',
  ]);
});

test('remove: also clears what a WireGuard-based release left behind', { skip }, (t) => {
  const box = sandbox(t);
  fs.mkdirSync(path.dirname(box.legacyConf), { recursive: true });
  fs.writeFileSync(box.legacyConf, 'old\n');
  assert.equal(box.run(['remove']).status, 0);
  assert.equal(fs.existsSync(box.legacyConf), false);
  assert.ok(box.calls().includes(`systemctl stop ${LEGACY_UNIT}`));
  assert.ok(box.calls().includes(`systemctl --quiet disable ${LEGACY_UNIT}`));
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
