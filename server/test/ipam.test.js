import assert from 'node:assert/strict';
import test from 'node:test';
import { AddressPool, parseSubnet4, parseSubnet6 } from '../src/ipam.js';
import { RateLimiter, rateLimitKey } from '../src/ratelimit.js';

test('default pool layout', () => {
  const pool = new AddressPool(parseSubnet4('10.66.0.0/22'), parseSubnet6('fd66:6666:6666::/64'));
  assert.equal(pool.capacity, 1021);
  assert.equal(pool.serverAddress4, '10.66.0.1/22');
  assert.equal(pool.serverAddress6, 'fd66:6666:6666::1/64');
  assert.equal(pool.peerAddress4(2), '10.66.0.2/32');
  assert.equal(pool.peerAddress6(2), 'fd66:6666:6666::2/128');
  assert.equal(pool.peerAddress4(258), '10.66.1.2/32');
  assert.equal(pool.peerAddress6(258), 'fd66:6666:6666::102/128');
  assert.equal(pool.peerAddress4(1022), '10.66.3.254/32');
});

test('allocation returns the lowest free host and skips reserved addresses', () => {
  const pool = new AddressPool(parseSubnet4('192.168.50.0/29'));
  const used = new Set();
  const handedOut = [];
  for (let offset = pool.allocate(used); offset !== null; offset = pool.allocate(used)) {
    used.add(offset);
    handedOut.push(pool.peerAddress4(offset));
  }
  // .0 network, .1 server and .7 broadcast are never handed out.
  assert.deepEqual(handedOut, ['192.168.50.2/32', '192.168.50.3/32', '192.168.50.4/32', '192.168.50.5/32', '192.168.50.6/32']);
  assert.equal(handedOut.length, pool.capacity);
  used.delete(4);
  assert.equal(pool.allocate(used), 4);
  assert.equal(pool.peerAddress6(4), null);
});

test('offsetOf accepts only peer addresses of this pool', () => {
  const pool = new AddressPool(parseSubnet4('10.66.0.0/22'));
  assert.equal(pool.offsetOf('10.66.0.2/32'), 2);
  assert.equal(pool.offsetOf('10.66.3.254/32'), 1022);
  for (const address of ['10.66.0.0/32', '10.66.0.1/32', '10.66.3.255/32', '10.66.4.2/32', '10.67.0.2/32', '10.66.0.2', '10.66.0.2/24', 'x', '', null]) {
    assert.equal(pool.offsetOf(address), null, String(address));
  }
});

test('contains tells tunnel addresses from everything else', () => {
  const pool = new AddressPool(parseSubnet4('10.66.0.0/22'), parseSubnet6('fd66:6666:6666::/64'));
  for (const address of ['10.66.0.0', '10.66.0.1', '10.66.2.7', '10.66.3.255', 'fd66:6666:6666::1', 'FD66:6666:6666:0:1:2:3:4']) {
    assert.equal(pool.contains(address), true, address);
  }
  for (const address of ['10.65.255.255', '10.66.4.0', '172.18.0.3', '127.0.0.1', '::1', 'fd66:6666:6667::1', 'fe80::1%eth0', '10.66.0.2/32', '']) {
    assert.equal(pool.contains(address), false, address);
  }
  // A prefix that ends inside a group is compared bit by bit.
  const odd = new AddressPool(parseSubnet4('10.66.0.0/22'), parseSubnet6('fd00:0:0:ff80::/57'));
  assert.equal(odd.contains('fd00::ffff:0:0:0:1'), true);
  assert.equal(odd.contains('fd00::ff7f:0:0:0:1'), false);
  assert.equal(new AddressPool(parseSubnet4('10.66.0.0/22')).contains('fd66:6666:6666::1'), false);
});

test('subnet parsing rejects malformed input', () => {
  for (const cidr of ['10.66.0.0', '10.66.0.1/22', '300.1.1.0/24', '10.0.0.0/8', '10.66.0.0/30', '10.66.0.0/22; rm -rf /', '']) {
    assert.throws(() => parseSubnet4(cidr), RangeError, cidr);
  }
  for (const cidr of ['fd66::/120', 'fd66::1/64', 'fd66:::/64', 'zz::/64', 'fd66:1:2:3:4:5:6:7:8/64', 'fd66::']) {
    assert.throws(() => parseSubnet6(cidr), RangeError, cidr);
  }
  const pool = new AddressPool(parseSubnet4('10.0.0.0/24'), parseSubnet6('2001:DB8:0:1::/64'));
  assert.equal(pool.subnet6, '2001:db8:0:1::/64');
  assert.equal(pool.peerAddress6(10), '2001:db8:0:1::a/128');
});

test('token bucket refills over time and reports the wait', () => {
  let now = 0;
  const limiter = new RateLimiter({ perMinute: 3, now: () => now });
  assert.deepEqual([limiter.take('a'), limiter.take('a'), limiter.take('a')], [0, 0, 0]);
  assert.equal(limiter.take('a'), 20);
  assert.equal(limiter.take('b'), 0);
  now += 19000;
  assert.equal(limiter.take('a'), 1);
  now += 1000;
  assert.equal(limiter.take('a'), 0);
});

test('rate limiter memory stays bounded', () => {
  const limiter = new RateLimiter({ perMinute: 1, now: () => 0 });
  assert.equal(limiter.take('first'), 0);
  assert.ok(limiter.take('first') > 0);
  for (let i = 0; i < 20000; i += 1) limiter.take(`client-${i}`);
  // The oldest bucket was evicted, so the key starts fresh.
  assert.equal(limiter.take('first'), 0);
});

test('IPv6 clients are limited per /64', () => {
  assert.equal(rateLimitKey('203.0.113.7'), '203.0.113.7');
  assert.equal(rateLimitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), rateLimitKey('2001:0db8:1:2::1'));
  assert.notEqual(rateLimitKey('2001:db8:1:2::1'), rateLimitKey('2001:db8:1:3::1'));
  assert.equal(rateLimitKey('::1'), '0:0:0:0');
  assert.equal(rateLimitKey('2001:db8::1'), '2001:db8:0:0');
});
