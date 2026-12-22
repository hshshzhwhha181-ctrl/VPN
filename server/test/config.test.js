import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';

const load = (env) => loadConfig({ WG_BACKEND: 'mock', ...env });

test('SERVER_LIST is optional and parsed into de-duplicated origins', () => {
  assert.deepEqual(load({}).serverList, []);
  assert.deepEqual(load({ SERVER_LIST: '' }).serverList, []);
  assert.deepEqual(load({ SERVER_LIST: '  ' }).serverList, []);
  assert.deepEqual(load({ SERVER_LIST: 'https://vpn1.example.com' }).serverList, ['https://vpn1.example.com']);
  assert.deepEqual(
    load({ SERVER_LIST: ' https://vpn1.example.com , https://VPN2.Example.com/ ,http://203.0.113.10,, https://vpn3.example.com:8443,' }).serverList,
    ['https://vpn1.example.com', 'https://vpn2.example.com', 'http://203.0.113.10', 'https://vpn3.example.com:8443'],
  );
  // The same origin written differently counts once; the first spelling's place is kept.
  assert.deepEqual(
    load({ SERVER_LIST: 'https://a.example,https://b.example,https://A.example/,https://a.example:443,HTTPS://b.example' }).serverList,
    ['https://a.example', 'https://b.example'],
  );
  assert.deepEqual(load({ SERVER_LIST: 'http://a.example:80,https://[2001:db8::1],https://xn--e1afmkfd.xn--p1ai' }).serverList, [
    'http://a.example',
    'https://[2001:db8::1]',
    'https://xn--e1afmkfd.xn--p1ai',
  ]);
  const list = load({ SERVER_LIST: 'https://a.example' }).serverList;
  assert.ok(Object.isFrozen(list));

  const sixteen = Array.from({ length: 16 }, (_, i) => `https://vpn${i}.example.com`);
  assert.deepEqual(load({ SERVER_LIST: sixteen.join(',') }).serverList, sixteen);
  // Duplicates do not count towards the limit.
  assert.equal(load({ SERVER_LIST: [...sixteen, ...sixteen].join(',') }).serverList.length, 16);
});

test('SERVER_LIST rejects anything that is not a plain http(s) origin, in Russian', () => {
  const bad = [
    'vpn.example.com',
    'vpn.example.com:443',
    '//vpn.example.com',
    'ftp://vpn.example.com',
    'wss://vpn.example.com',
    'javascript:alert(1)',
    'https:/vpn.example.com',
    'https:vpn.example.com',
    'https://',
    'https://vpn.example.com/api',
    'https://vpn.example.com/api/v1/info',
    'https://vpn.example.com//',
    'https://vpn.example.com/?a=1',
    'https://vpn.example.com?a=1',
    'https://vpn.example.com?',
    'https://vpn.example.com/#k=abc',
    'https://vpn.example.com#',
    'https://user@vpn.example.com',
    'https://user:secret@vpn.example.com',
    'https://@vpn.example.com',
    'https://vpn.example.com:0x50',
    'https://vpn.example.com:99999',
    'https://vpn_1.example.com',
    'https://vpn.example.com.',
    'https://-vpn.example.com',
    'https://vpn example.com',
    'https://vpn.example.com\\evil',
    'https://a.example;https://b.example',
    'https://a.example https://b.example',
    'https://a.example\nhttps://b.example',
    'https://[::1',
  ];
  for (const entry of bad) {
    for (const value of [entry, `https://ok.example.com,${entry}`]) {
      assert.throws(
        () => load({ SERVER_LIST: value }),
        (err) => {
          assert.ok(err instanceof ConfigError, `unexpected error type for ${JSON.stringify(value)}`);
          assert.match(err.message, /^SERVER_LIST: «.*» не подходит\. Ожидаются адреса серверов через запятую/s);
          return true;
        },
        `accepted ${JSON.stringify(value)}`,
      );
    }
  }
  // A password typed into an address does not end up in the log.
  assert.throws(() => load({ SERVER_LIST: 'https://user:secret@vpn.example.com' }), (err) => !err.message.includes('secret') && err.message.includes('«https://…@vpn.example.com»'));
  const seventeen = Array.from({ length: 17 }, (_, i) => `https://vpn${i}.example.com`).join(',');
  assert.throws(() => load({ SERVER_LIST: seventeen }), /SERVER_LIST: не больше 16 серверов, указано 17\.$/);
});

test('AWG_I1..AWG_I5 are optional and validated with the signature grammar', () => {
  assert.deepEqual(load({}).awgSignatures, {});
  assert.deepEqual(load({ AWG_I1: '', AWG_I2: '  ' }).awgSignatures, {});
  const config = load({
    AWG_I1: ' <r 2><b 0x858000010001000000000669636c6f756403636f6d0000010001> ',
    AWG_I3: '<b 0x0102><t><rc 8><rd 4><r 16>',
  });
  assert.deepEqual(config.awgSignatures, {
    i1: '<r 2><b 0x858000010001000000000669636c6f756403636f6d0000010001>',
    i3: '<b 0x0102><t><rc 8><rd 4><r 16>',
  });
  assert.ok(Object.isFrozen(config.awgSignatures));

  const bad = ['hello', '<b 0xC0FFEE>', '<b c0ffee>', '<c>', '<t> <t>', '<t>\nprivate_key=00', '<t>#', '<r 1>=', '"<t>"', "'<t>'", '<r 999><r 202>'];
  for (const name of ['AWG_I1', 'AWG_I2', 'AWG_I3', 'AWG_I4', 'AWG_I5']) {
    for (const value of bad) {
      assert.throws(
        () => load({ [name]: value }),
        (err) => err instanceof ConfigError && err.message.startsWith(`${name}: ожидается цепочка тегов`),
        `accepted ${name}=${JSON.stringify(value)}`,
      );
    }
  }
  // Only I1..I5 can be overridden: the other parameters are not read from the environment.
  const other = load({ AWG_JC: '99', AWG_S1: '1', AWG_H1: '1', AWG_I6: '<t>', JC: '1', H1: '1' });
  assert.deepEqual(other.awgSignatures, {});
});

test('MTU: 1280 by default, never above 1420', () => {
  assert.equal(load({}).mtu, 1280);
  assert.equal(load({ MTU: '1420' }).mtu, 1420);
  assert.throws(() => load({ MTU: '1421' }), ConfigError);
  assert.throws(() => load({ MTU: '1500' }), ConfigError);
  assert.throws(() => load({ MTU: '1279' }), ConfigError);
});

test('DNS: one to four addresses, the most every client accepts', () => {
  assert.deepEqual(load({}).dns, ['1.1.1.1', '1.0.0.1']);
  assert.equal(load({ DNS: '1.1.1.1, 1.0.0.1, 9.9.9.9, 2606:4700:4700::1111' }).dns.length, 4);
  assert.throws(() => load({ DNS: '1.1.1.1,1.0.0.1,9.9.9.9,8.8.8.8,8.8.4.4' }), ConfigError);
  assert.throws(() => load({ DNS: ' , ' }), ConfigError);
  assert.throws(() => load({ DNS: 'dns.example.com' }), ConfigError);
});

test('WG_BACKEND keeps its two values', () => {
  assert.equal(loadConfig({}).wgBackend, 'kernel');
  assert.equal(loadConfig({ WG_BACKEND: 'kernel' }).wgBackend, 'kernel');
  assert.equal(loadConfig({ WG_BACKEND: 'mock' }).wgBackend, 'mock');
  assert.throws(() => loadConfig({ WG_BACKEND: 'amneziawg' }), ConfigError);
});
