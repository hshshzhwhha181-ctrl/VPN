// Unit tests for web/shared/flags.js and the pictures in web/shared/flags/.
// Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SHARED = path.join(__dirname, '../../../web/shared');
const { Geo } = require(path.join(SHARED, 'geo.js'));

// Loads core.js the way a page does, from the given script address
function boot(src) {
  const window = {
    document: { hidden: false, addEventListener() {}, currentScript: src === null ? null : { getAttribute: () => src } }
  };
  window.window = window;
  const context = vm.createContext(window);
  for (const file of ['core.js', 'flags.js']) {
    vm.runInContext(fs.readFileSync(path.join(SHARED, file), 'utf8'), context, { filename: file });
  }
  return window.Strekoza;
}

test('url: relative to the page that linked the scripts, any case, null for the unknown', () => {
  const { Flags } = boot('../shared/core.js');
  assert.equal(Flags.url('SE'), '../shared/flags/se.svg');
  assert.equal(Flags.url('de'), '../shared/flags/de.svg');
  assert.equal(boot('shared/core.js').Flags.url('se'), 'shared/flags/se.svg');
  for (const bad of ['XX', '', null, undefined, '../se', 'Швеция', 'SWE']) {
    assert.equal(Flags.url(bad), null, String(bad));
  }
});

test('every country Geo knows has a flag, and there are no other pictures', () => {
  const { Flags } = boot('../shared/core.js');
  const files = fs.readdirSync(path.join(SHARED, 'flags')).filter((file) => file.endsWith('.svg')).map((file) => file.slice(0, 2).toUpperCase());
  assert.deepEqual([...Flags.codes].sort(), Object.keys(Geo.countries).sort());
  assert.deepEqual(files.sort(), Object.keys(Geo.countries).sort());
});

test('pictures: small, round, self-contained, no scripts', () => {
  for (const file of fs.readdirSync(path.join(SHARED, 'flags')).filter((name) => name.endsWith('.svg'))) {
    const svg = fs.readFileSync(path.join(SHARED, 'flags', file), 'utf8');
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]* viewBox="0 0 512 512">.*<\/svg>\s*$/s, file);
    assert.match(svg, /<circle cx="256" cy="256" r="256"/, file);
    assert.doesNotMatch(svg.replace('http://www.w3.org/2000/svg', ''), /https?:|<script|<image|<foreignObject|<style|\bon\w+=|href|<!/i, file);
    assert.ok(svg.length < 2500, file);
  }
  assert.match(fs.readFileSync(path.join(SHARED, 'flags/LICENSE.txt'), 'utf8'), /HatScripts[\s\S]*Permission is hereby granted, free of charge/);
});
