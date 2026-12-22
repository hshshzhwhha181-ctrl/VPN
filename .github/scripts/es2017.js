'use strict';

// The app screen also runs in the WebView of old Android phones, so its scripts
// may use nothing newer than ES2017 and have to be classic scripts, not modules.
// Parses every script of web/app and web/shared under those rules.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const web = path.resolve(__dirname, '..', '..', 'web');
const scripts = ['app', 'shared'].flatMap((dir) => fs.readdirSync(path.join(web, dir), { recursive: true })
  .map((name) => path.join(dir, name)))
  .filter((name) => name.endsWith('.js'));

let failed = scripts.length === 0;
for (const name of scripts) {
  try {
    acorn.parse(fs.readFileSync(path.join(web, name), 'utf8'), { ecmaVersion: 2017, sourceType: 'script' });
    console.log(`ok    web/${name}`);
  } catch (err) {
    failed = true;
    console.error(`FAIL  web/${name}: ${err.message}`);
  }
}
process.exit(failed ? 1 : 0);
