'use strict';

// The Windows driver cannot run here; these tests cover its parsing and the
// exact commands it would issue, with a scripted process runner.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createWindowsDriver, parseWgDump, parseSubinterfaces } = require('../src/core/drivers/windows');
const { DriverError } = require('../src/core/drivers/errors');

const ENV = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData' };
const SC = 'C:\\Windows\\System32\\sc.exe';
const SERVICE = 'AmneziaWGTunnel$strekoza';
const LEGACY_SERVICE = 'WireGuardTunnel$strekoza';
const NO_SUCH_SERVICE = { code: 1060 };
const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
// "awg show strekoza dump": the interface line carries the obfuscation
// parameters (far more columns than WireGuard's), the peer line is unchanged.
const DUMP = [
  'cHJpdmF0ZQ==\tcHVibGlj\t51820\t4\t24\t87\t123\t22\t40\t12\t1-2\t3-4\t5-6\t7-8\t(null)\t(null)\t(null)\t(null)\t(null)\t(none)\toff\toff\toff\toff\toff\toff\toff\toff\toff',
  'cGVlcg==\tcHNr\t203.0.113.7:51820\t10.66.0.0/22\t1767225600\t123456\t7890\t25',
  '',
].join('\r\n');

function scQuery(state) {
  return {
    code: 0,
    stdout: `\r\nSERVICE_NAME: ${SERVICE}\r\n        TYPE               : 10  WIN32_OWN_PROCESS\r\n        STATE              : ${state}  WHATEVER\r\n`,
  };
}

/**
 * Driver with a runner answering from `script(file, args) -> partial result`.
 * Questions about the pre-AmneziaWG service are answered by `legacy` and kept
 * out of `calls` (they are in `legacyCalls`), so each test reads as before.
 */
function setup(script, { legacy = () => NO_SUCH_SERVICE } = {}) {
  const calls = [];
  const legacyCalls = [];
  const run = async (file, args, options = {}) => {
    if (args[1] === LEGACY_SERVICE) {
      legacyCalls.push(args);
      return { code: 0, stdout: '', stderr: '', ...legacy(args) };
    }
    calls.push({ file, args, options });
    return { code: 0, stdout: '', stderr: '', ...script(path.win32.basename(file), args) };
  };
  return { calls, legacyCalls, driver: createWindowsDriver({ resourcesDir: 'C:\\App\\resources', env: ENV, run }) };
}

const rejectsWith = (promise, code) => assert.rejects(promise, (err) => err instanceof DriverError && err.code === code);

test('parseWgDump reads the peer line', () => {
  assert.deepEqual(parseWgDump(DUMP), { lastHandshake: 1767225600000, rx: 123456, tx: 7890 });
  assert.deepEqual(parseWgDump(DUMP.replace('1767225600', '0')), { lastHandshake: null, rx: 123456, tx: 7890 });
  assert.equal(parseWgDump('only\tthe\tinterface\tline\n'), null);
  assert.equal(parseWgDump('Unable to access interface: Access is denied.\n'), null);
  assert.equal(parseWgDump(''), null);
});

test('parseSubinterfaces finds the tunnel row regardless of header language', () => {
  const english = [
    '',
    '   MTU  MediaSenseState      Bytes In     Bytes Out  Interface',
    '------  ---------------  ------------  ------------  -------------',
    '4294967295                1             0         66093  Loopback Pseudo-Interface 1',
    '  1500                1      10905538       1263466  Ethernet',
    '  1280                1        424242          1717  strekoza',
    '',
  ].join('\r\n');
  assert.deepEqual(parseSubinterfaces(english, 'strekoza'), { rx: 424242, tx: 1717 });
  const russian = english.replace('MediaSenseState      Bytes In     Bytes Out  Interface', 'Состояние            Байт вх      Байт исх   Интерфейс');
  assert.deepEqual(parseSubinterfaces(russian, 'strekoza'), { rx: 424242, tx: 1717 });
  assert.equal(parseSubinterfaces(english, 'wg0'), null);
});

test('setup is due while the service is missing', async () => {
  const { driver, calls } = setup(() => ({ code: 1060 }));
  assert.equal(await driver.needsFirstTimeSetup(), true);
  assert.deepEqual([calls[0].file, calls[0].args], [SC, ['query', SERVICE]]);
});

test('setup: one elevated script run with parameters, config staged in a private temp file', async () => {
  let staged = null;
  const { driver, calls } = setup((program, args) => {
    if (program === 'whoami.exe') return { stdout: `"pc\\user","${SID}"\r\n` };
    if (program === 'powershell.exe') staged = fs.readFileSync(args[args.indexOf('-ConfigPath') + 1], 'utf8');
    return {};
  });
  await driver.setup('CONFIG TEXT', { autostart: true });

  const ps = calls.find((call) => call.file.endsWith('powershell.exe'));
  assert.equal(ps.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const configPath = ps.args[ps.args.indexOf('-ConfigPath') + 1];
  assert.deepEqual(ps.args, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', 'C:\\App\\resources\\windows\\strekoza-setup.ps1',
    '-Action', 'install', '-ConfigPath', configPath, '-UserSid', SID,
  ]);
  assert.equal(staged, 'CONFIG TEXT');
  assert.ok(!ps.args.includes('CONFIG TEXT'));
  assert.equal(fs.existsSync(configPath), false, 'the staged config is deleted afterwards');
});

test('setup: script exit codes become user-facing errors', async () => {
  const cases = { 1223: 'permission_denied', 10: 'engine_missing', 11: 'engine_missing', 12: 'setup_failed', 13: 'setup_failed', 1: 'setup_failed' };
  for (const [code, expected] of Object.entries(cases)) {
    const { driver } = setup((program) => {
      if (program === 'whoami.exe') return { stdout: `"pc\\user","${SID}"\r\n` };
      return program === 'powershell.exe' ? { code: Number(code) } : {};
    });
    await rejectsWith(driver.setup('x', { autostart: true }), expected);
  }
});

test('setup: refuses to continue without a user SID', async () => {
  const { driver, calls } = setup((program) => (program === 'whoami.exe' ? { stdout: 'garbage' } : {}));
  await rejectsWith(driver.setup('x', { autostart: true }), 'setup_failed');
  assert.equal(calls.some((call) => call.file.endsWith('powershell.exe')), false);
});

test('up: starts the service unelevated and waits until it runs', async () => {
  let queries = 0;
  const { driver, calls } = setup((program, args) => {
    if (args[0] === 'query') {
      queries += 1;
      return scQuery(queries < 2 ? 2 : 4);
    }
    return {};
  });
  await driver.up({ interactive: false });
  assert.deepEqual(calls[0].args, ['start', SERVICE]);
  assert.equal(queries, 2);
});

test('up: already running is fine; access denied and a failed start are reported', async () => {
  await setup((program, args) => (args[0] === 'start' ? { code: 1056 } : scQuery(4))).driver.up({});
  await rejectsWith(setup((program, args) => (args[0] === 'start' ? { code: 5 } : scQuery(1))).driver.up({}), 'permission_required');
  await rejectsWith(setup((program, args) => (args[0] === 'start' ? { code: 0 } : scQuery(1))).driver.up({}), 'tunnel_failed');
  await rejectsWith(setup((program, args) => (args[0] === 'start' ? { code: 1058 } : scQuery(1))).driver.up({}), 'tunnel_failed');
});

test('down: stops the service; "not running" and "no such service" are not errors', async () => {
  const { driver, calls } = setup((program, args) => (args[0] === 'stop' ? {} : scQuery(1)));
  await driver.down({});
  assert.deepEqual(calls[0].args, ['stop', SERVICE]);
  await setup(() => ({ code: 1062 })).driver.down({});
  await setup(() => ({ code: 1060 })).driver.down({});
  await rejectsWith(setup((program, args) => (args[0] === 'stop' ? { code: 5 } : scQuery(4))).driver.down({}), 'tunnel_failed');
});

test('status: service not running', async () => {
  const { driver, calls } = setup(() => scQuery(1));
  assert.deepEqual(await driver.status({ fresh: true }), {
    running: false, handshakeKnown: false, lastHandshake: null, rx: 0, tx: 0, peerRx: null, peerTx: null,
  });
  assert.equal(calls.length, 1, 'awg.exe is not consulted for a stopped tunnel');
});

test('status: uses awg.exe when it answers', async () => {
  const { driver, calls } = setup((program) => (program === 'awg.exe' ? { stdout: DUMP } : scQuery(4)));
  assert.deepEqual(await driver.status({ fresh: true }), {
    running: true, handshakeKnown: true, lastHandshake: 1767225600000, rx: 123456, tx: 7890, peerRx: 123456, peerTx: 7890,
  });
  assert.deepEqual([calls[1].file, calls[1].args], ['C:\\Program Files\\AmneziaWG\\awg.exe', ['show', 'strekoza', 'dump']]);
});

test('status: falls back to adapter counters when awg.exe is refused, and stops asking it', async () => {
  const { driver, calls } = setup((program) => {
    if (program === 'awg.exe') return { code: 1, stderr: 'Unable to access interface: Access is denied.' };
    if (program === 'netsh.exe') return { stdout: '  1280                1        5000          700  strekoza\r\n' };
    return scQuery(4);
  });
  const expected = { running: true, handshakeKnown: false, lastHandshake: null, rx: 5000, tx: 700, peerRx: null, peerTx: null };
  assert.deepEqual(await driver.status({ fresh: true }), expected);
  assert.deepEqual(await driver.status({ fresh: true }), expected);
  assert.equal(calls.filter((call) => call.file.endsWith('awg.exe')).length, 1);
  assert.deepEqual(calls.find((call) => call.file.endsWith('netsh.exe')).args, ['interface', 'ipv4', 'show', 'subinterfaces']);
});

test('engine detection looks for amneziawg.exe; an installed WireGuard does not count', async () => {
  const { driver } = setup(() => ({}));
  // Nothing of the kind exists on the machine running the tests.
  assert.equal(await driver.isEngineInstalled(), false);
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'core', 'drivers', 'windows.js'), 'utf8');
  assert.match(source, /win\.join\(engineDir, 'amneziawg\.exe'\)/);
  assert.match(source, /'AmneziaWG'\)/);
  assert.doesNotMatch(source, /wireguard\.exe|[^a]wg\.exe|wireguard-amd64/);
});

test('a tunnel service left by a WireGuard-based release is stopped once, before the new tunnel is touched', async () => {
  const running = { stdout: `STATE              : 4  RUNNING\r\n` };
  let state = 1;
  const world = setup((program, args) => {
    if (args[0] === 'start') state = 4;
    if (args[0] === 'stop') state = 1;
    return args[0] === 'query' ? scQuery(state) : {};
  }, {
    legacy: (args) => (args[0] === 'query' ? running : {}),
  });
  await world.driver.up({ interactive: false });
  assert.deepEqual(world.legacyCalls, [['query', LEGACY_SERVICE], ['stop', LEGACY_SERVICE]]);
  await world.driver.down({});
  await world.driver.up({ interactive: false });
  assert.equal(world.legacyCalls.length, 2, 'looked for only once per run');

  // Already stopped, or not there at all: nothing to do.
  const stopped = setup(() => scQuery(1), { legacy: () => ({ stdout: 'STATE              : 1  STOPPED\r\n' }) });
  await stopped.driver.status({ fresh: true });
  assert.deepEqual(stopped.legacyCalls, [['query', LEGACY_SERVICE]]);
  const absent = setup((program, args) => (args[0] === 'stop' ? {} : scQuery(1)));
  await absent.driver.down({});
  assert.deepEqual(absent.legacyCalls, [['query', LEGACY_SERVICE]]);

  // It cannot be stopped (no rights): the driver carries on regardless.
  const refused = setup((program, args) => (args[0] === 'start' ? {} : scQuery(4)), {
    legacy: (args) => (args[0] === 'query' ? running : { code: 5 }),
  });
  await refused.driver.up({ interactive: false });
});

test('remove: runs the uninstall action of the setup script', async () => {
  const { driver, calls } = setup(() => ({}));
  await driver.remove();
  assert.deepEqual(calls[0].args.slice(-2), ['-Action', 'uninstall']);
});

// ---- the PowerShell scripts ---------------------------------------------------

const SETUP_SCRIPT = path.resolve(__dirname, '..', 'resources', 'windows', 'strekoza-setup.ps1');
const SMOKE_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'ci-smoke-windows.ps1');

test('setup script grants service control without any right that leads to SYSTEM', () => {
  const text = fs.readFileSync(SETUP_SCRIPT, 'utf8');
  const ace = /\$ace = "\(A;;([A-Z]+);;;\$UserSid\)"/.exec(text);
  assert.ok(ace, 'the ACE definition is present');
  const rights = ace[1].match(/../g);
  assert.deepEqual(rights, ['CC', 'LC', 'SW', 'RP', 'WP', 'LO', 'RC']);
  // DC = change config (binary path!), WD = write DAC, WO = take ownership, SD = delete.
  for (const dangerous of ['DC', 'WD', 'WO', 'SD']) assert.ok(!rights.includes(dangerous), dangerous);
  assert.match(text, /start= demand/);
});

test('setup script works with AmneziaWG names only, and removes the old WireGuard tunnel service', () => {
  const text = fs.readFileSync(SETUP_SCRIPT, 'utf8');
  assert.match(text, /^\$ServiceName = 'AmneziaWGTunnel\$strekoza'$/m);
  assert.match(text, /^\$LegacyServiceName = 'WireGuardTunnel\$strekoza'$/m);
  assert.match(text, /^\$EngineExe = Join-Path \$ProgramFiles64 'AmneziaWG\\amneziawg\.exe'$/m);
  assert.match(text, /'\/installtunnelservice'/);
  assert.match(text, /'\/uninstalltunnelservice'/);
  assert.match(text, /'DO_NOT_LAUNCH=1'/);
  // Both the install and the uninstall path get rid of the old service.
  const install = text.slice(text.indexOf('function Install-Tunnel'), text.indexOf('function Uninstall-Tunnel'));
  const uninstall = text.slice(text.indexOf('function Uninstall-Tunnel'));
  assert.match(install, /Remove-LegacyTunnelService/);
  assert.match(uninstall, /Remove-LegacyTunnelService/);
  assert.ok(install.indexOf('Remove-LegacyTunnelService') < install.indexOf("'/installtunnelservice'"), 'old tunnel down before the new one comes up');
  // The only mentions of WireGuard left are the legacy service and its uninstaller.
  const others = text.split('\n').filter((line) => /wireguard/i.test(line) && !/Legacy|WireGuard-based|WireGuard for Windows|A WireGuard tunnel/.test(line));
  assert.deepEqual(others, []);
});

test('the MSI is pinned by SHA-256 in both the fetch script and the setup script, and they agree', () => {
  const pin = require('../scripts/fetch-amneziawg-msi');
  assert.deepEqual(pin, {
    VERSION: '3.1.0',
    SIZE: 3641344,
    SHA256: 'a1b48ea8699cd347832a3691d832004574ef8ad65bcf887611ac8acb99b7de8b',
    FILE_NAME: 'amneziawg-amd64-3.1.0.msi',
  });
  const text = fs.readFileSync(SETUP_SCRIPT, 'utf8');
  assert.equal(/^\$MsiSha256 = '([0-9a-f]{64})'$/m.exec(text)?.[1], pin.SHA256);
  // The hash is checked before the installer is run, and a mismatch is fatal.
  const check = text.slice(text.indexOf('function Test-BundledMsi'), text.indexOf('function Install-Engine'));
  assert.match(check, /Get-FileHash -LiteralPath \$MsiPath -Algorithm SHA256/);
  assert.match(check, /\$hash -ne \$MsiSha256/);
  assert.ok(check.indexOf('(Get-FileHash') < check.indexOf('= Get-AuthenticodeSignature'), 'the pinned hash comes first');
  assert.match(check, /'HashMismatch'/);
  assert.match(check, /'NotSigned'/);
  assert.match(text, /O=Privacy Technologies OU/);
  const engine = text.slice(text.indexOf('function Install-Engine'), text.indexOf('function Install-Config'));
  assert.ok(engine.indexOf('Test-BundledMsi') < engine.indexOf('msiexec'), 'checked before msiexec runs');
  // The file name the driver looks for is the one the fetch script writes.
  assert.match(pin.FILE_NAME, /^amneziawg-amd64-[0-9.]+\.msi$/);
});

test('PowerShell scripts are ASCII (Windows PowerShell reads BOM-less files as ANSI)', () => {
  for (const file of [SETUP_SCRIPT, SMOKE_SCRIPT]) {
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /[^\x00-\x7f]/, file);
  }
});

const pwsh = process.env.STREKOZA_PWSH || 'pwsh';
const hasPwsh = spawnSync(pwsh, ['-NoLogo', '-NoProfile', '-Command', 'exit 0']).status === 0;

test('PowerShell scripts parse without syntax errors', { skip: hasPwsh ? false : 'pwsh is not available (set STREKOZA_PWSH)' }, () => {
  for (const file of [SETUP_SCRIPT, SMOKE_SCRIPT]) {
    const command = '$errors = $null; $tokens = $null;'
      + ' [void][System.Management.Automation.Language.Parser]::ParseFile($args[0], [ref]$tokens, [ref]$errors);'
      + ' $errors | ForEach-Object { $_.ToString() }; exit $errors.Count';
    const result = spawnSync(pwsh, ['-NoLogo', '-NoProfile', '-Command', `& { ${command} } '${file}'`], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${file}: ${result.stdout}${result.stderr}`);
  }
});
