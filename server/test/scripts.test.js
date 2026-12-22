// The shell helpers of install.sh / strekozactl must agree with the server
// about what a valid SERVER_LIST is: a value they write is read back by
// config.js on the next start.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const LIB = fileURLToPath(new URL('../scripts/lib.sh', import.meta.url));
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;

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
