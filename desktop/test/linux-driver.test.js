'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createLinuxDriver } = require('../src/core/drivers/linux');
const { DriverError } = require('../src/core/drivers/errors');
const { tempDir } = require('./helpers/fixtures');

const HELPER = path.resolve(__dirname, '..', 'resources', 'linux', 'strekoza-helper');
const INSTALLED = '/usr/local/lib/strekoza/strekoza-helper';
const INSTALLED_ENGINE = '/usr/local/lib/strekoza/bin';
const ENGINE_FILES = ['amneziawg-go', 'awg', 'awg-quick'];

/** A fake filesystem root plus a scripted process runner. */
function setup(t, { systemd = true, pkexec = true, tunnelUp = false, silent = true, engine = true } = {}) {
  const root = tempDir(t, 'strekoza-linux-');
  const touch = (file, content = '') => {
    fs.mkdirSync(path.dirname(root + file), { recursive: true });
    fs.writeFileSync(root + file, content);
  };
  if (systemd) fs.mkdirSync(`${root}/run/systemd/system`, { recursive: true });
  if (pkexec) touch('/usr/bin/pkexec');
  // The engine as the app ships it (stand-in files).
  const engineSource = path.join(root, 'app', 'vendor', 'linux', 'x64');
  if (engine) for (const name of ENGINE_FILES) touch(`/app/vendor/linux/x64/${name}`, `shipped ${name}\n`);
  const world = {
    root,
    touch,
    engineSource,
    installEngine(content = (name) => `shipped ${name}\n`) {
      for (const name of ENGINE_FILES) touch(`${INSTALLED_ENGINE}/${name}`, content(name));
    },
    calls: [],
    silent,
    results: {}, // "<program> <first distinguishing arg>" -> { code, stdout, stderr }
    clock: 1_000_000,
    link(up) {
      if (up) {
        touch('/sys/class/net/strekoza/statistics/rx_bytes', '4096\n');
        touch('/sys/class/net/strekoza/statistics/tx_bytes', '1024\n');
      } else {
        fs.rmSync(`${root}/sys/class/net/strekoza`, { recursive: true, force: true });
      }
    },
  };
  world.link(tunnelUp);
  const run = async (file, args, options = {}) => {
    world.calls.push({ file, args, input: options.input });
    if (file === 'pkcheck') return { code: world.silent ? 0 : 1, stdout: '', stderr: '' };
    const action = args[0] === '/bin/sh' ? args[2] : args[1];
    return { code: 0, stdout: '', stderr: '', ...world.results[action] };
  };
  world.driver = createLinuxDriver({ helperSource: HELPER, engineSource, root, run, now: () => world.clock });
  world.pkexecCalls = () => world.calls.filter((call) => call.file === 'pkexec').map((call) => call.args);
  return world;
}

const rejectsWith = (promise, code) => assert.rejects(promise, (err) => err instanceof DriverError && err.code === code);

test('engine detection looks for the bundled engine in its root-owned directory, not for system packages', async (t) => {
  const world = setup(t);
  assert.equal(await world.driver.isEngineInstalled(), false);
  world.touch('/usr/bin/wg-quick');
  world.touch('/usr/bin/awg-quick');
  assert.equal(await world.driver.isEngineInstalled(), false, 'what the distribution has installed does not count');
  world.touch(`${INSTALLED_ENGINE}/awg-quick`);
  assert.equal(await world.driver.isEngineInstalled(), false, 'all three files are needed');
  world.installEngine();
  assert.equal(await world.driver.isEngineInstalled(), true);
});

test('setup is due until the installed helper and engine match the shipped ones', async (t) => {
  const world = setup(t);
  assert.equal(await world.driver.needsFirstTimeSetup(), true);
  world.touch(INSTALLED, '#!/bin/sh\n# an older helper\n');
  world.installEngine();
  assert.equal(await world.driver.needsFirstTimeSetup(), true, 'an app update with a new helper asks once more');
  world.touch(INSTALLED, fs.readFileSync(HELPER));
  assert.equal(await world.driver.needsFirstTimeSetup(), false);

  world.touch(`${INSTALLED_ENGINE}/amneziawg-go`, 'an older engine\n');
  assert.equal(await world.driver.needsFirstTimeSetup(), true, 'an app update with a new engine asks once more');
  world.installEngine();
  fs.rmSync(`${world.root}${INSTALLED_ENGINE}/awg`);
  assert.equal(await world.driver.needsFirstTimeSetup(), true, 'a missing engine file');
  world.installEngine();
  assert.equal(await world.driver.needsFirstTimeSetup(), false);
});

test('a development run without the built engine keeps what is installed', async (t) => {
  const world = setup(t, { engine: false });
  world.touch(INSTALLED, fs.readFileSync(HELPER));
  world.installEngine(() => 'whatever is there\n');
  assert.equal(await world.driver.needsFirstTimeSetup(), false);
});

test('setup: refused before any prompt when the app does not carry the engine', async (t) => {
  const world = setup(t, { engine: false });
  await rejectsWith(world.driver.setup('x', { autostart: true }), 'engine_missing');
  assert.deepEqual(world.calls, []);
  assert.match(new DriverError('engine_missing').message, /[А-Яа-я]/);
});

test('setup: one pkexec call, config on stdin, helper and engine passed as a private copy', async (t) => {
  const world = setup(t);
  let copyMode = null;
  let copyContent = null;
  let engineCopy = null;
  const { driver } = world;
  // Peek at the temporary copy while the "prompt" is open.
  world.results.install = {};
  const originalPush = world.calls.push.bind(world.calls);
  world.calls.push = (call) => {
    if (call.file === 'pkexec') {
      copyMode = fs.statSync(call.args[1]).mode & 0o777;
      copyContent = fs.readFileSync(call.args[1]);
      const bin = path.join(path.dirname(call.args[1]), 'bin');
      engineCopy = Object.fromEntries(fs.readdirSync(bin).sort().map((name) => [name, fs.readFileSync(path.join(bin, name), 'utf8')]));
      assert.equal(fs.statSync(path.dirname(call.args[1])).mode & 0o777, 0o700, 'nobody else can swap the files before root reads them');
    }
    return originalPush(call);
  };
  await driver.setup('CONFIG TEXT', { autostart: true });

  const [call] = world.calls;
  assert.equal(world.calls.length, 1);
  assert.equal(call.file, 'pkexec');
  assert.deepEqual([call.args[0], call.args[2], call.args[3]], ['/bin/sh', 'install', 'on']);
  assert.equal(call.input, 'CONFIG TEXT');
  assert.ok(!call.args.join(' ').includes('CONFIG'), 'the config is not in argv');
  assert.equal(copyMode, 0o700);
  assert.deepEqual(copyContent, fs.readFileSync(HELPER));
  assert.deepEqual(engineCopy, { 'amneziawg-go': 'shipped amneziawg-go\n', awg: 'shipped awg\n', 'awg-quick': 'shipped awg-quick\n' });
  assert.equal(fs.existsSync(path.dirname(call.args[1])), false, 'the copy is removed afterwards');

  await driver.setup('CONFIG TEXT', { autostart: false });
  assert.equal(world.calls[1].args[3], 'off');
});

test('setup: maps helper and pkexec exit codes to user-facing errors', async (t) => {
  const cases = {
    126: 'permission_denied', 127: 'permission_denied', 20: 'tools_missing', 21: 'dns_unavailable', 22: 'unsupported', 23: 'tunnel_failed',
    24: 'engine_missing', 2: 'setup_failed',
  };
  for (const [code, expected] of Object.entries(cases)) {
    const world = setup(t);
    world.results.install = { code: Number(code), stderr: 'details' };
    await rejectsWith(world.driver.setup('x', { autostart: true }), expected);
    assert.match(new DriverError(expected).message, /[А-Яа-я]/);
    assert.doesNotMatch(new DriverError(expected).message, /WireGuard/);
  }
});

test('setup: clear errors without systemd or polkit, and no prompt is attempted', async (t) => {
  const noSystemd = setup(t, { systemd: false });
  await rejectsWith(noSystemd.driver.setup('x', { autostart: true }), 'unsupported');
  const noPolkit = setup(t, { pkexec: false });
  await rejectsWith(noPolkit.driver.setup('x', { autostart: true }), 'no_polkit');
  assert.deepEqual([...noSystemd.calls, ...noPolkit.calls], []);
  for (const code of ['unsupported', 'no_polkit']) assert.match(new DriverError(code).message, /[А-Яа-я]/);
});

test('up/down/writeConfig/autostart go through the installed helper', async (t) => {
  const world = setup(t);
  const { driver } = world;
  await driver.setAutostart(true);
  assert.deepEqual(world.pkexecCalls(), [], 'nothing to change before first-time setup');
  world.touch(INSTALLED);
  await driver.up({ interactive: false });
  world.link(true);
  await driver.writeConfig('NEW CONFIG', { interactive: false });
  await driver.setAutostart(false);
  await driver.down({ interactive: false });
  assert.deepEqual(world.pkexecCalls(), [
    [INSTALLED, 'up'],
    [INSTALLED, 'write-config'],
    [INSTALLED, 'autostart', 'off'],
    [INSTALLED, 'down'],
  ]);
  assert.equal(world.calls.find((call) => call.args[1] === 'write-config').input, 'NEW CONFIG');
});

test('up and down are no-ops when the interface is already in the wanted state', async (t) => {
  const world = setup(t, { tunnelUp: true });
  await world.driver.up({ interactive: false });
  world.link(false);
  await world.driver.down({ interactive: true });
  assert.deepEqual(world.pkexecCalls(), []);
});

test('unattended work never prompts: refused when polkit would have to ask', async (t) => {
  const world = setup(t, { silent: false });
  await rejectsWith(world.driver.up({ interactive: false }), 'permission_required');
  await rejectsWith(world.driver.writeConfig('x', { interactive: false }), 'permission_required');
  assert.deepEqual(world.pkexecCalls(), []);

  await world.driver.up({ interactive: true });
  world.touch(INSTALLED);
  await world.driver.setAutostart(false);
  assert.deepEqual(world.pkexecCalls(), [[INSTALLED, 'up'], [INSTALLED, 'autostart', 'off']], 'user-initiated actions may let polkit ask');
});

test('helper failures: dismissed prompt and failed unit', async (t) => {
  const world = setup(t);
  world.results.up = { code: 126 };
  await rejectsWith(world.driver.up({ interactive: true }), 'permission_denied');
  world.results.up = { code: 23, stderr: 'unit failed' };
  await rejectsWith(world.driver.up({ interactive: true }), 'tunnel_failed');
});

test('status: interface absent', async (t) => {
  const world = setup(t);
  assert.deepEqual(await world.driver.status({ fresh: true }), {
    running: false, handshakeKnown: false, lastHandshake: null, rx: 0, tx: 0, peerRx: null, peerTx: null,
  });
  assert.deepEqual(world.calls, []);
});

test('status: counters from sysfs, handshake and the engine\'s own counters through the helper, cached for 30 s', async (t) => {
  const world = setup(t, { tunnelUp: true });
  world.results.stats = { stdout: '1767225600 111 222\n' };
  assert.deepEqual(await world.driver.status({ fresh: false }), {
    running: true, handshakeKnown: true, lastHandshake: 1767225600000, rx: 4096, tx: 1024, peerRx: 111, peerTx: 222,
  });
  const statsCalls = () => world.pkexecCalls().filter((args) => args[1] === 'stats').length;
  assert.equal(statsCalls(), 1);

  world.clock += 10000;
  world.results.stats = { stdout: '1767225600 159 314\n' };
  assert.equal((await world.driver.status({ fresh: false })).peerRx, 111);
  assert.equal(statsCalls(), 1, 'cached');
  assert.equal((await world.driver.status({ fresh: true })).peerRx, 159);
  assert.equal(statsCalls(), 2, 'fresh bypasses the cache');
  world.clock += 31000;
  await world.driver.status({ fresh: false });
  assert.equal(statsCalls(), 3, 'expired');
});

test('status: no handshake yet, unreadable stats, and no silent authorisation', async (t) => {
  const world = setup(t, { tunnelUp: true });
  world.results.stats = { stdout: '0 0 0\n' };
  assert.deepEqual(
    (({ handshakeKnown, lastHandshake }) => ({ handshakeKnown, lastHandshake }))(await world.driver.status({ fresh: true })),
    { handshakeKnown: true, lastHandshake: null },
  );
  for (const stdout of ['', '1767225600\n', '1767225600 x 1\n']) {
    world.results.stats = { stdout };
    const { handshakeKnown, peerRx, peerTx } = await world.driver.status({ fresh: true });
    assert.deepEqual([handshakeKnown, peerRx, peerTx], [false, null, null], JSON.stringify(stdout));
  }

  world.silent = false;
  const before = world.pkexecCalls().length;
  const st = await world.driver.status({ fresh: true });
  assert.deepEqual([st.running, st.handshakeKnown, st.rx, st.peerRx], [true, false, 4096, null]);
  assert.equal(world.pkexecCalls().length, before, 'no pkexec call that could prompt');
});
