'use strict';

// The poke is tried with real sockets on the loopback interface.

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { once } = require('node:events');
const { hasNetwork, isOneOf, pokeTunnel } = require('../src/core/network');

test('hasNetwork: an interface with a usable address other than the tunnel', () => {
  const lo = [{ address: '127.0.0.1', internal: true }];
  const has = (interfaces) => hasNetwork({ read: () => interfaces });
  assert.equal(has({ lo }), false);
  assert.equal(has({ lo, strekoza: [{ address: '10.66.0.7', internal: false }] }), false, 'the tunnel itself is no network');
  assert.equal(has({ lo, eth0: [{ address: '192.168.1.5', internal: false }] }), true);
  assert.equal(has({ lo, eth0: [{ address: '2001:db8::5', internal: false }] }), true);
  assert.equal(has({ lo, eth0: [{ address: '169.254.10.1', internal: false }, { address: 'fe80::1', internal: false }] }), false, 'no DHCP answer yet');
  assert.equal(has({}), false);
  assert.equal(hasNetwork({ read: () => { throw new Error('EPERM'); } }), true, 'in doubt there is one');
  assert.equal(typeof hasNetwork(), 'boolean');
});

test('isOneOf compares addresses, not their spelling', () => {
  assert.equal(isOneOf('10.66.0.7', ['10.66.0.7', 'fd66::7']), true);
  assert.equal(isOneOf('fd66:0:0::0007', ['10.66.0.7', 'fd66::7']), true);
  assert.equal(isOneOf('192.0.2.2', ['10.66.0.7', 'fd66::7']), false);
  assert.equal(isOneOf(undefined, ['10.66.0.7']), false, 'a socket that is gone already');
  assert.equal(isOneOf('10.66.0.7', []), false);
});

/** A stand-in for the DNS server behind the tunnel; loopback plays the tunnel. */
const settle = () => new Promise((resolve) => { setTimeout(resolve, 50); });

async function resolver(t, { answers = true } = {}) {
  const socket = dgram.createSocket('udp4');
  const queries = [];
  socket.on('message', (message, from) => {
    queries.push(message);
    if (answers) socket.send(message, from.port, from.address);
  });
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  t.after(() => new Promise((resolve) => {
    socket.once('close', resolve);
    try {
      socket.close();
    } catch {
      resolve(); // closed by the test
    }
  }));
  return { port: socket.address().port, queries, socket };
}

test('poke: one small, well-formed DNS query', async (t) => {
  const { port, queries, socket } = await resolver(t);
  const arrived = once(socket, 'message');
  assert.equal(await pokeTunnel({ targets: ['127.0.0.1', '127.0.0.2'], tunnelAddresses: ['127.0.0.1'], port }), true);
  await arrived;
  assert.equal(queries.length, 1, 'the first address does, the second is left alone');
  const [query] = queries;
  assert.equal(query.length, 17);
  assert.equal(query.subarray(2).toString('hex'), '010000010000000000000000060001', 'recursion desired, one question: SOA of the root');
});

test('poke: resolves as soon as it is sent; an answer is reported when it comes', async (t) => {
  let answered = 0;
  const poke = (port) => pokeTunnel({
    targets: ['127.0.0.1'], tunnelAddresses: ['127.0.0.1'], port, onAnswer: () => { answered += 1; },
  });
  const silent = await resolver(t, { answers: false });
  const startedAt = Date.now();
  assert.equal(await poke(silent.port), true);
  assert.ok(Date.now() - startedAt < 1000);
  await settle();
  assert.equal(answered, 0);

  const talking = await resolver(t);
  assert.equal(await poke(talking.port), true);
  await settle();
  assert.equal(answered, 1);

  // "Nobody listens on this port" comes from the host itself, so it is an answer too.
  const gone = await resolver(t);
  gone.socket.removeAllListeners('message');
  const closing = once(gone.socket, 'close');
  gone.socket.close();
  await closing;
  assert.equal(await poke(gone.port), true);
  await settle();
  assert.equal(answered, 2);
});

test('poke: not sent when the route does not lead into the tunnel; the next address is tried', async (t) => {
  const { port, queries } = await resolver(t);
  assert.equal(await pokeTunnel({ targets: ['127.0.0.1'], tunnelAddresses: ['10.66.0.7', 'fd66:6666:6666::7'], port }), false);
  await settle();
  assert.equal(queries.length, 0, 'nothing left outside the tunnel');
  // An address that cannot be reached at all is no obstacle.
  assert.equal(await pokeTunnel({ targets: ['0.0.0.1', '127.0.0.1'], tunnelAddresses: ['127.0.0.1'], port }), true);
  assert.equal(await pokeTunnel({ targets: [], tunnelAddresses: ['127.0.0.1'], port }), false);
});
