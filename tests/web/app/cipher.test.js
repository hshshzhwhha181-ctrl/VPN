// Unit tests for the pure parts of web/app/js/cipher.js. Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DIGITS, settleTime, orderOf, lineOf } = require('../../../web/app/js/cipher.js');

const PLAIN = 'какие сайты вы открываете';

test('letters settle from left to right within the same time, however many there are', () => {
  for (const count of [2, 7, 24]) {
    for (let i = 1; i < count; i++) {
      assert.ok(settleTime(i, count) > settleTime(i - 1, count));
    }
    assert.equal(settleTime(count - 1, count), settleTime(1, 2));
  }
  assert.ok(Number.isFinite(settleTime(0, 1)));
});

test('order: every place turns once, not from left to right', () => {
  const order = orderOf(60);
  assert.deepEqual([...order].sort((a, b) => a - b), Array.from({ length: 60 }, (_, i) => i));
  assert.ok(order.slice(0, 20).some((place) => place > 30));
});

test('line: words, a mixture, then pairs of digits only', () => {
  const order = orderOf(30);
  const line = (turned, previous = '', busy = 1, chance = () => 0) => lineOf(PLAIN, turned, order, previous, busy, chance, () => 'A');
  assert.equal(line(0).trimEnd(), PLAIN);
  assert.equal(line(0).length, 30);
  assert.equal(line(30), 'AA '.repeat(10));
  const mixed = line(10);
  assert.equal([...mixed].filter((sign, i) => sign !== (PLAIN[i] || ' ')).length <= 10, true);
  assert.ok(mixed.includes('A') && /[а-я]/.test(mixed));
});

test('line: a digit stays until chance changes it', () => {
  const order = orderOf(30);
  const before = lineOf(PLAIN, 30, order, '', 1, () => 0, () => '7');
  assert.equal(lineOf(PLAIN, 30, order, before, 0.1, () => 0.5, () => 'B'), before);
  assert.equal(lineOf(PLAIN, 30, order, before, 0.6, () => 0.5, () => 'B'), 'BB '.repeat(10));
  assert.ok(DIGITS.length === 16);
});
