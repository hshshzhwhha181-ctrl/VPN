'use strict';

// The pure parts of server selection: the probe, the known-server list and the
// cooldown bookkeeping. The controller tests cover how they are put to use.

const test = require('node:test');
const assert = require('node:assert/strict');
const { probeServers, rankByLatency, PROBE_TIMEOUT_MS } = require('../src/core/probe');
const { knownServers, learnServers, createCooldowns, COOLDOWN_BASE_MS, COOLDOWN_MAX_MS } = require('../src/core/servers');
const { MAX_KNOWN_SERVERS } = require('../src/core/validate');

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const C = 'https://c.example.com';
const D = 'https://d.example.com';

/** A hand-driven clock plus a fetch whose answers are released by the test. */
function probeBench() {
  const bench = { time: 1000, pending: new Map() };
  bench.now = () => bench.time;
  bench.fetchInfo = (url) => new Promise((resolve, reject) => { bench.pending.set(url, { resolve, reject }); });
  bench.answer = async (url, afterMs, info = { name: url }) => {
    bench.time = 1000 + afterMs;
    bench.pending.get(url).resolve(info);
    await new Promise((resolve) => { setImmediate(resolve); });
  };
  return bench;
}

test('probe: asks every server at once; latency is the time until the valid answer', async () => {
  const bench = probeBench();
  const running = probeServers({ urls: [A, B, C], fetchInfo: bench.fetchInfo, now: bench.now });
  await Promise.resolve();
  assert.deepEqual([...bench.pending.keys()], [A, B, C], 'all requests are out before any answer');
  await bench.answer(B, 40);
  await bench.answer(C, 95);
  await bench.answer(A, 310);
  const results = await running;
  assert.deepEqual(results.map(({ url, ok, latencyMs, error }) => [url, ok, latencyMs, error]), [
    [A, true, 310, null], [B, true, 40, null], [C, true, 95, null],
  ]);
  assert.deepEqual(results[1].info, { name: B });
  assert.deepEqual(rankByLatency(results).map((result) => result.url), [B, C, A]);
});

test('probe: a failed, throwing or silent server is unreachable; the deadline is 4 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(PROBE_TIMEOUT_MS, 4000);
  const refused = Object.assign(new Error('refused'), { code: 'unsupported_server' });
  const fetchInfo = (url) => {
    if (url === A) return Promise.reject(refused);
    if (url === B) throw new Error('sync failure');
    if (url === C) return new Promise(() => {});
    return Promise.resolve({ name: 'ok' });
  };
  let settled = false;
  const running = probeServers({ urls: [A, B, C, D], fetchInfo, now: () => 0 }).then((results) => {
    settled = true;
    return results;
  });
  await new Promise((resolve) => { setImmediate(resolve); });
  t.mock.timers.tick(3999);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(settled, false, 'waits for the silent server until the deadline');
  t.mock.timers.tick(1);
  const results = await running;
  assert.deepEqual(results.map((result) => result.ok), [false, false, false, true]);
  assert.equal(results[0].error, refused);
  assert.equal(results[1].error.message, 'sync failure');
  assert.equal(results[2].error.code, 'timeout');
  assert.deepEqual(results.slice(0, 3).map((result) => [result.latencyMs, result.info]), [[null, null], [null, null], [null, null]]);
  assert.deepEqual(rankByLatency(results).map((result) => result.url), [D]);
});

test('probe: an answer after the deadline does not count', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release;
  const fetchInfo = () => new Promise((resolve) => { release = resolve; });
  const running = probeServers({ urls: [A], fetchInfo, now: () => 0, timeoutMs: 100 });
  await new Promise((resolve) => { setImmediate(resolve); });
  t.mock.timers.tick(100);
  release({ name: 'late' });
  const [result] = await running;
  assert.deepEqual([result.ok, result.error.code], [false, 'timeout']);
});

test('ranking: fastest first, ties in the order given, unreachable ones left out', () => {
  const result = (url, latencyMs) => ({ url, ok: latencyMs !== null, latencyMs });
  assert.deepEqual(rankByLatency([result(A, 80), result(B, null), result(C, 20), result(D, 80)]).map((r) => r.url), [C, A, D]);
  assert.deepEqual(rankByLatency([result(A, 0), result(B, 0), result(C, 0)]).map((r) => r.url), [A, B, C]);
  assert.deepEqual(rankByLatency([result(A, null)]), []);
  assert.deepEqual(rankByLatency([]), []);
});

test('known servers: roots first, then learned https servers, each once, at most 16', () => {
  assert.equal(MAX_KNOWN_SERVERS, 16);
  assert.deepEqual(knownServers([A, B], [C, A, 'http://plain.example.com', C]), [A, B, C]);
  assert.deepEqual(knownServers(['http://10.0.0.5:8080'], []), ['http://10.0.0.5:8080'], 'a root may be plain http (a developer build)');
  const many = Array.from({ length: 40 }, (_, i) => `https://s${i}.example.com`);
  const known = knownServers([A, B], many);
  assert.equal(known.length, 16);
  assert.deepEqual(known.slice(0, 3), [A, B, many[0]]);
});

test('learning: only https entries from a known server that answered over https', () => {
  const learn = (options) => learnServers({ roots: [A], learned: [], ...options });
  assert.deepEqual(learn({ answers: [{ url: A, servers: [B, 'http://plain.example.com', A, B, C] }] }), [B, C]);
  // An http root cannot vouch for anything.
  assert.deepEqual(learnServers({ roots: ['http://a.example.com'], learned: [], answers: [{ url: 'http://a.example.com', servers: [B] }] }), []);
  // Neither can a server the client does not know.
  assert.deepEqual(learn({ answers: [{ url: D, servers: [B] }] }), []);
  // A learned server is known, so what it advertises counts as well.
  assert.deepEqual(learnServers({ roots: [A], learned: [B], answers: [{ url: B, servers: [C] }] }), [B, C]);
});

test('learning: the list is capped, keeps its order, and forgets servers that are silent and unnamed', () => {
  const many = Array.from({ length: 40 }, (_, i) => `https://s${i}.example.com`);
  const capped = learnServers({ roots: [A, B], learned: [], answers: [{ url: A, servers: many }] });
  assert.equal(capped.length, 14, '16 minus the two roots');
  assert.deepEqual(capped, many.slice(0, 14));

  // C was learned first and stays first; D is new and goes last.
  assert.deepEqual(learnServers({ roots: [A], learned: [C, B], answers: [{ url: A, servers: [D, B, C] }] }), [C, B, D]);
  // B is not named any more and did not answer: gone. C is not named but answered: stays.
  assert.deepEqual(learnServers({ roots: [A], learned: [B, C], answers: [{ url: A, servers: [] }, { url: C, servers: [] }] }), [C]);
  // The server in use is kept in any case.
  assert.deepEqual(learnServers({ roots: [A], learned: [B, C], answers: [{ url: A, servers: [] }], keep: [B] }), [B]);
  // Nothing answered over https: nothing can be concluded.
  assert.deepEqual(learnServers({ roots: [A], learned: [B, C], answers: [] }), [B, C]);
  assert.deepEqual(learnServers({ roots: [A], learned: [B, 'http://old.example.com'], answers: [] }), [B], 'an http entry from a damaged file is dropped regardless');
});

test('cooldown: 2 min, doubling per consecutive failure up to 30 min, cleared by a success', () => {
  let time = 0;
  const cooldowns = createCooldowns({ now: () => time });
  assert.equal(COOLDOWN_BASE_MS, 120000);
  assert.equal(COOLDOWN_MAX_MS, 1800000);
  assert.equal(cooldowns.active(A), false);
  assert.equal(cooldowns.remaining(A), 0);

  const pauses = [];
  for (let i = 0; i < 7; i += 1) {
    pauses.push(cooldowns.fail(A) / 60000);
    time += cooldowns.remaining(A);
  }
  assert.deepEqual(pauses, [2, 4, 8, 16, 30, 30, 30]);
  assert.equal(cooldowns.failures(A), 7);
  assert.equal(cooldowns.active(A), false, 'the pause has run out');

  assert.equal(cooldowns.failedAt(B), null);
  cooldowns.fail(A);
  assert.equal(cooldowns.failedAt(A), time, 'the time of the latest failure is kept');
  assert.equal(cooldowns.active(A), true);
  time += 30 * 60000 - 1;
  assert.equal(cooldowns.active(A), true);
  assert.equal(cooldowns.remaining(A), 1);
  time += 1;
  assert.equal(cooldowns.active(A), false);

  cooldowns.succeed(A);
  assert.equal(cooldowns.failures(A), 0);
  assert.equal(cooldowns.failedAt(A), null);
  assert.equal(cooldowns.fail(A), 120000, 'back to the base pause');
});

test('cooldown: per server; a pause the server asked for replaces the computed one', () => {
  let time = 0;
  const cooldowns = createCooldowns({ now: () => time });
  cooldowns.fail(A);
  assert.equal(cooldowns.fail(B, 300000), 300000);
  assert.deepEqual([cooldowns.active(A), cooldowns.active(B), cooldowns.active(C)], [true, true, false]);
  time = 120000;
  assert.deepEqual([cooldowns.active(A), cooldowns.active(B)], [false, true]);
  time = 300000;
  assert.equal(cooldowns.active(B), false);
  // A short pause asked for by the server is honoured as well.
  assert.equal(cooldowns.fail(B, 1000), 1000);
  time += 1000;
  assert.equal(cooldowns.active(B), false);

  cooldowns.fail(A);
  cooldowns.fail(C);
  cooldowns.retain([A]);
  assert.deepEqual([cooldowns.failures(A), cooldowns.failures(B), cooldowns.failures(C)], [2, 0, 0], 'records of forgotten servers are dropped');
  cooldowns.clear();
  assert.equal(cooldowns.active(A), false);
});
