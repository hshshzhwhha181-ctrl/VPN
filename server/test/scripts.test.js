// The shell helpers of install.sh / strekozactl must agree with the server
// about what a valid SERVER_LIST is: a value they write is read back by
// config.js on the next start.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const LIB = fileURLToPath(new URL('../scripts/lib.sh', import.meta.url));
const INSTALL = fileURLToPath(new URL('../install.sh', import.meta.url));
const BOOTSTRAP = fileURLToPath(new URL('../bootstrap.sh', import.meta.url));
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;

// Runs bash code that can call the named functions of a script. The scripts
// themselves change the system when executed, so they are tested in parts.
function runWith(file, names, code, { args = [], input } = {}) {
  const source = fs.readFileSync(file, 'utf8');
  const functions = names.map((name) => {
    const match = source.match(new RegExp(`^${name}\\(\\) \\{\\n[^]*?\\n\\}$`, 'm'));
    assert.ok(match, `${name}() not found in ${file}`);
    return match[0];
  });
  const script = ['set -euo pipefail', ...functions, code].join('\n');
  return spawnSync('bash', ['-c', script, 'bash', ...args], { encoding: 'utf8', input });
}

function normalize(list) {
  const result = spawnSync('bash', ['-c', '. "$1"; normalize_server_list "$2"', 'bash', LIB, list], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('normalize_server_list produces exactly what the server parses', { skip: !hasBash && 'bash is not installed' }, () => {
  const lists = [
    '',
    'https://vpn1.example.com',
    ' https://vpn1.example.com , https://VPN2.Example.com/ ,http://203.0.113.10,, https://vpn3.example.com:8443,',
    'https://a.example,https://b.example,https://A.example/,https://a.example:443,HTTPS://b.example',
    'http://a.example:80,https://[2001:db8::1],https://xn--e1afmkfd.xn--p1ai,http://a.example:8080',
    Array.from({ length: 16 }, (_, i) => `https://vpn${i}.example.com`).join(','),
  ];
  for (const list of lists) {
    const shell = normalize(list);
    assert.equal(shell.status, 0, shell.stderr);
    assert.equal(shell.stdout, loadConfig({ SERVER_LIST: list }).serverList.join(','), `list: ${list}`);
    // Normalising twice changes nothing.
    assert.equal(normalize(shell.stdout).stdout, shell.stdout);
  }
});

test('normalize_server_list refuses what the server would refuse', { skip: !hasBash && 'bash is not installed' }, () => {
  const bad = [
    'vpn.example.com',
    'ftp://vpn.example.com',
    'https://vpn.example.com/api',
    'https://vpn.example.com?a=1',
    'https://vpn.example.com/#k=abc',
    'https://user:secret@vpn.example.com',
    'https://vpn_1.example.com',
    'https://vpn example.com',
    'https://a.example;https://b.example',
    'https://ok.example.com,https://vpn.example.com/x',
    'https://$(reboot).example.com',
    'https://`reboot`.example.com',
    Array.from({ length: 17 }, (_, i) => `https://vpn${i}.example.com`).join(','),
  ];
  for (const list of bad) {
    const shell = normalize(list);
    assert.equal(shell.status, 1, `accepted ${list}`);
    assert.equal(shell.stdout, '');
    assert.match(shell.stderr, /^Ошибка: /);
    assert.throws(() => loadConfig({ SERVER_LIST: list }), /SERVER_LIST/);
  }
});

test('install.sh leaves no half-filled .env behind', { skip: !hasBash && 'bash is not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strekoza-install-'));
  const env = path.join(dir, '.env');
  const configure = (domain, enrollKey = '') =>
    runWith(
      INSTALL,
      ['ask', 'is_hostname', 'is_ipv4', 'configure'],
      `. "$1"
      SERVER_DIR=$2 ENV_FILE=$2/.env
      ASSUME_YES=1 ARG_DOMAIN=$3 ARG_HOST="" ARG_LOCATION="" ARG_ENROLL_KEY=$4 ARG_SERVERS="" WITH_ENROLL_KEY=1
      detect_public_ip() { printf 203.0.113.7; }
      configure`,
      { args: [LIB, dir, domain, enrollKey] },
    );
  const enrollKey = () => /^ENROLL_KEY=(.*)$/m.exec(fs.readFileSync(env, 'utf8'))[1];
  try {
    fs.copyFileSync(fileURLToPath(new URL('../.env.example', import.meta.url)), path.join(dir, '.env.example'));

    // Refused on the very first run: the next one must start from scratch, or
    // it would skip the enroll key and leave the registration open to anyone.
    const refused = configure('not a domain');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /не похоже на доменное имя/);
    assert.equal(fs.existsSync(env), false);

    const accepted = configure('');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(enrollKey(), /^[0-9a-f]{32}$/);
    assert.match(fs.readFileSync(env, 'utf8'), /^PUBLIC_ENDPOINT=203\.0\.113\.7:51820$/m);
    assert.equal(fs.statSync(env).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.env', '.env.example']);

    // Later runs keep the settings; a key given explicitly replaces the old one.
    const before = fs.readFileSync(env, 'utf8');
    assert.equal(configure('').status, 0);
    assert.equal(fs.readFileSync(env, 'utf8'), before);
    assert.equal(configure('', 'fleet-key-0123456789').status, 0);
    assert.equal(enrollKey(), 'fleet-key-0123456789');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.sh restarts a Caddy that was running before, so that it reads the new Caddyfile', { skip: !hasBash && 'bash is not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strekoza-start-'));
  // `before` and `after`: the Caddy container around `compose up`.
  const calls = (before, after) => {
    const started = runWith(
      INSTALL,
      ['start'],
      `SERVER_DIR=$1 current=$2
      say() { :; }; die() { exit 1; }; retry() { "$@"; }; wait_healthy() { :; }; wait_site() { :; }; docker() { :; }
      compose() {
        case "$1" in
          ps) printf '%s' "$current" ;;
          up) current=$NEXT && printf 'up\n' ;;
          *) printf '%s\n' "$*" ;;
        esac
      }
      NEXT=$3
      start`,
      { args: [dir, before, after] },
    );
    assert.equal(started.status, 0, started.stderr);
    return started.stdout;
  };
  try {
    assert.equal(calls('', 'c1'), 'up\n', 'first installation');
    assert.equal(calls('c1', 'c1'), 'up\nrestart caddy\n', 'update');
    assert.equal(calls('c1', 'c2'), 'up\n', 'made anew by compose itself');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Caddy keeps addresses and keys of visitors out of its log', () => {
  const caddyfile = fs.readFileSync(fileURLToPath(new URL('../Caddyfile', import.meta.url)), 'utf8');
  const filter = /\tlog \{\n\t\tformat filter \{([^]*?)\n\t\t\}\n/.exec(caddyfile)?.[1] ?? '';
  for (const field of ['remote_ip', 'client_ip', 'headers']) assert.match(filter, new RegExp(`request>${field} delete\\n`));
  // The address is also a part of messages such as "write tcp 172.18.0.3:443->203.0.113.50:38520: broken pipe".
  const [, pattern, replacement] = /error regexp "([^"]+)" "([^"]+)"/.exec(filter);
  for (const address of ['203.0.113.50:38520', '[2001:db8::1]:38520']) {
    const message = `writing: write tcp 172.18.0.3:443->${address}: write: broken pipe`;
    assert.equal(message.replace(new RegExp(pattern), replacement), 'writing: write tcp 172.18.0.3:443->client: write: broken pipe');
  }
});

test('bootstrap.sh shows the messages of install.sh on an ASCII console', { skip: !hasBash && 'bash is not installed' }, () => {
  const toAscii = (input) => runWith(BOOTSTRAP, ['to_ascii'], 'to_ascii', { input }).stdout;

  const messages = fs.readFileSync(INSTALL, 'utf8') + fs.readFileSync(LIB, 'utf8');
  const shown = toAscii(messages);
  assert.match(shown, /^[\t\n\x20-\x7e]+$/);
  assert.equal(shown.split('\n').length, messages.split('\n').length);

  assert.equal(toAscii('Ошибка: «ключ» — 16–128 символов…\n'), 'Oshibka: "klyuch" - 16-128 simvolov...\n');
  const letters = [...'абвгдеёжзийклмнопрстуфхцчшщыэюя'];
  const lower = toAscii(`${letters.join('\n')}\n`).trimEnd().split('\n');
  const upper = toAscii(`${letters.join('\n').toUpperCase()}\n`).trimEnd().split('\n');
  letters.forEach((letter, i) => {
    assert.match(lower[i], /^[a-z]+$/, letter);
    assert.equal(upper[i].toLowerCase(), lower[i], letter);
  });
});

test('bootstrap.sh does not show keys and tokens when it fails', { skip: !hasBash && 'bash is not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strekoza-bootstrap-'));
  const log = path.join(dir, 'install.log');
  const key = 'Fleet.Key_2026~abc-';
  const token = '0123456789abcdef'.repeat(3);
  try {
    fs.writeFileSync(
      log,
      `Собираю и запускаю сервер…
ADMIN_TOKEN=${token}
Токен: ${token}
http://203.0.113.7/#k=${key}
sudo ./install.sh --enroll-key ${key} --servers http://203.0.113.7
VPN_ENROLL_KEY=something-else
Ошибка: не удалось установить Docker.
`,
    );
    const failed = runWith(
      BOOTSTRAP,
      ['to_ascii', 'stop_dots', 'fail'],
      'KEY=$1 LOG=$2 LOG_STARTED=1 DOTS=""; fail "installation failed"',
      { args: [key, log] },
    );
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /=== ERROR: installation failed ===\nSobirayu i zapuskayu server\.\.\.\nOshibka: ne udalos ustanovit Docker\.\n/);
    assert.match(failed.stdout, /^[\t\n\x20-\x7e]+$/);
    for (const secret of [key, token, 'something-else']) assert.equal(failed.stdout.includes(secret), false, secret);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrap.sh refuses a damaged key before it touches the system', { skip: !hasBash && 'bash is not installed' }, () => {
  // Only keys that are refused: with a good one the script would really install.
  for (const args of [[], ['short'], ['with space 0123456789abcdef'], ['ключ-0123456789abcdef'], ['--location', 'Amsterdam']]) {
    const result = spawnSync('bash', ['-s', '--', ...args], { encoding: 'utf8', input: fs.readFileSync(BOOTSTRAP) });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^\n=== ERROR: (the enroll key is missing or damaged|run this as root)[\x20-\x7e]*===\n$/);
  }
});
