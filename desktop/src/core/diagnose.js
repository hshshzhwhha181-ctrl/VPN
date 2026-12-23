'use strict';

// Why does no server answer? Mobile operators (and networks behind them) switch
// on "white lists": only chosen Russian sites are let through, everything else is
// dropped without a word. From this device that looks like dead servers or like
// no internet at all. Three small requests, sent at once, tell these apart:
//
//   offline     none of the big Russian sites answers: there is no internet
//   whitelist   one does, and a big foreign site does not
//   internet    the foreign one answers too: the network is fine and the servers
//               are down. Without that question every outage of the servers
//               would be blamed on the user's operator.
//
// The caller (controller.js) asks only when no server answers, with the tunnel
// down, and at most once a minute.

const http = require('node:http');
const https = require('node:https');

// Both answered from behind a white list, the foreign one did not. The Android
// app asks the same three.
const RUSSIAN_SITES = ['https://ya.ru/', 'https://vk.com/'];
const FOREIGN_SITE = 'https://www.cloudflare.com/';
const SITE_TIMEOUT_MS = 4000;

/**
 * Does the site give any HTTP answer, whatever it says? One HEAD request,
 * redirects are not followed. An invalid certificate is no answer: that is
 * somebody else, a Wi-Fi login page for instance.
 */
function answers(url, timeoutMs, signal) {
  return new Promise((resolve) => {
    const finish = (answered) => {
      clearTimeout(deadline);
      req.destroy();
      resolve(answered);
    };
    const transport = url.startsWith('https:') ? https : http;
    const req = transport.request(url, { method: 'HEAD', agent: false, signal }, () => finish(true));
    const deadline = setTimeout(() => finish(false), timeoutMs);
    req.on('error', () => finish(false));
    req.end();
  });
}

/**
 * Never rejects. Whether the internet works is known as soon as the foreign site
 * answers; everything else takes until the last one has answered or run out of time.
 *
 * @param {object} [options]
 * @param {string[]} [options.russian]   (tests)
 * @param {string} [options.foreign]     (tests)
 * @param {number} [options.timeoutMs]   per site
 * @param {AbortSignal} [options.signal] calls the requests off; the result then means nothing
 * @returns {Promise<'internet'|'whitelist'|'offline'>}
 */
async function checkSites({ russian = RUSSIAN_SITES, foreign = FOREIGN_SITE, timeoutMs = SITE_TIMEOUT_MS, signal } = {}) {
  const enough = new AbortController();
  const stop = signal === undefined ? enough.signal : AbortSignal.any([signal, enough.signal]);
  const [abroad, ...home] = [foreign, ...russian].map((url) => answers(url, timeoutMs, stop));
  if (await abroad) {
    enough.abort();
    return 'internet';
  }
  return (await Promise.all(home)).includes(true) ? 'whitelist' : 'offline';
}

module.exports = { checkSites, RUSSIAN_SITES, FOREIGN_SITE, SITE_TIMEOUT_MS };
