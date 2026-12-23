// Unit tests for web/shared/neon.js (its pure parts) and a check that the pages
// ask only for files that exist. Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MOODS, flowLevel, waveAt, WAVE_LIFE } = require('../../../web/shared/neon.js');

const WEB = path.join(__dirname, '../../../web');

test('flow: silence is dark, more traffic is never less light, the top is 1', () => {
  for (const nothing of [0, -1, 150, NaN, undefined, null]) {
    assert.equal(flowLevel(nothing), 0, String(nothing));
  }
  let last = 0;
  for (const speed of [300, 1e3, 1e4, 1e5, 1e6, 1e7]) {
    const level = flowLevel(speed);
    assert.ok(level > last && level <= 1, speed + ' -> ' + level);
    last = level;
  }
  assert.ok(flowLevel(1e5) > 0.4 && flowLevel(1e5) < 0.7);
  assert.equal(flowLevel(1e9), 1);
});

test('wave: starts at the ring, runs outwards, fades and ends', () => {
  let last = waveAt(0);
  assert.ok(last.radius < 1 && last.strength === 1);
  for (let age = 0.1; age < WAVE_LIFE; age += 0.1) {
    const wave = waveAt(age);
    assert.ok(wave.radius > last.radius && wave.strength < last.strength, String(age));
    last = wave;
  }
  for (const age of [WAVE_LIFE, WAVE_LIFE + 5, -1, NaN]) {
    assert.deepEqual(waveAt(age), { radius: 0, strength: 0 }, String(age));
  }
});

test('moods: all four set the same levels, and an error has no blue light', () => {
  assert.deepEqual(Object.keys(MOODS).sort(), ['active', 'alert', 'calm', 'standby']);
  const levels = Object.keys(MOODS.standby);
  for (const [name, mood] of Object.entries(MOODS)) {
    assert.deepEqual(Object.keys(mood), levels, name);
    assert.ok(Object.values(mood).every(Number.isFinite), name);
  }
  assert.equal(MOODS.alert.blue, 0);
});

test('pages: every linked file and every picture of the scripts exists', () => {
  for (const page of ['index.html', 'app/index.html', 'setup/index.html', 'admin/index.html']) {
    const html = fs.readFileSync(path.join(WEB, page), 'utf8');
    const links = [...html.matchAll(/<(?:script|img|link)\b[^>]*?\b(?:src|href)="([^"#]+)"/g)].map((match) => match[1]);
    assert.ok(links.length > 5, page);
    for (const link of links) {
      assert.ok(fs.existsSync(path.join(WEB, path.dirname(page), link)), page + ' -> ' + link);
    }
  }
  const shared = path.join(WEB, 'shared');
  const used = new Set();
  for (const file of fs.readdirSync(shared).filter((name) => name.endsWith('.js'))) {
    for (const [, name] of fs.readFileSync(path.join(shared, file), 'utf8').matchAll(/'(art\/[\w-]+\.\w+)'/g)) {
      assert.ok(fs.existsSync(path.join(shared, name)), file + ' -> ' + name);
      used.add(name);
    }
  }
  assert.ok(used.has('art/drone-neon.webp'));
});
