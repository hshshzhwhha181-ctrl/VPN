// Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Site = require('../../../web/assets/site.js');

const NBSP = '\u00a0';

test('detectPlatform reads the common user agents', () => {
  const detect = (userAgent, maxTouchPoints = 0) => Site.detectPlatform({ userAgent, maxTouchPoints });
  assert.equal(detect('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'), 'android');
  assert.equal(detect('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'), 'windows');
  assert.equal(detect('Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0'), 'linux');
  assert.equal(detect('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'), 'linux');
  assert.equal(detect('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1'), 'ios');
  assert.equal(detect('Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 Version/16.6 Mobile/15E148 Safari/604.1'), 'ios');
  assert.equal(detect('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15'), 'macos');
  // iPadOS asking for the desktop site: a "Mac" with a touch screen
  assert.equal(detect('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15', 5), 'ios');
  assert.equal(detect('Mozilla/5.0 (PlayStation; PlayStation 5/2.26) AppleWebKit/605.1.15'), 'other');
  assert.equal(detect(''), 'other');
  assert.equal(Site.detectPlatform({}), 'other');
});

test('formatBytes: Russian units, decimal comma, no-break space', () => {
  assert.equal(Site.formatBytes(0), '0' + NBSP + 'Б');
  assert.equal(Site.formatBytes(512), '512' + NBSP + 'Б');
  assert.equal(Site.formatBytes(1536), '1,5' + NBSP + 'КБ');
  assert.equal(Site.formatBytes(14900000), '14,2' + NBSP + 'МБ');
  assert.equal(Site.formatBytes(3.42e9), '3,2' + NBSP + 'ГБ');
  assert.equal(Site.formatBytes(250 * 1024 * 1024), '250' + NBSP + 'МБ');
  assert.equal(Site.formatBytes(-5), '0' + NBSP + 'Б');
  assert.equal(Site.formatBytes(NaN), '0' + NBSP + 'Б');
  assert.equal(Site.formatBytes('12'), '0' + NBSP + 'Б');
});

test('formatAgo and plural', () => {
  assert.equal(Site.formatAgo(0), 'только что');
  assert.equal(Site.formatAgo(9999), 'только что');
  assert.equal(Site.formatAgo(41000), '41 с назад');
  assert.equal(Site.formatAgo(5 * 60000), '5 мин назад');
  assert.equal(Site.formatAgo(3 * 3600000), '3 ч назад');
  assert.equal(Site.formatAgo(24 * 3600000), '1 день назад');
  assert.equal(Site.formatAgo(3 * 24 * 3600000), '3 дня назад');
  assert.equal(Site.formatAgo(11 * 24 * 3600000), '11 дней назад');
  assert.equal(Site.formatAgo(21 * 24 * 3600000), '21 день назад');
  assert.equal(Site.formatAgo(-500), 'только что');
  assert.deepEqual([1, 2, 5, 11, 12, 14, 21, 22, 25, 101, 111].map((n) => Site.plural(n, 'a', 'b', 'c')).join(''), 'abccccabcac');
});

test('inviteKey takes the key from a #k= fragment only', () => {
  assert.equal(Site.inviteKey('#k=Secret-Key_42'), 'Secret-Key_42');
  assert.equal(Site.inviteKey('k=abc'), 'abc');
  assert.equal(Site.inviteKey('#k=a%2Bb%3D'), 'a+b=');
  assert.equal(Site.inviteKey('#k=%E0%A4%A'), '%E0%A4%A');
  assert.equal(Site.inviteKey('#download'), null);
  assert.equal(Site.inviteKey('#k='), null);
  assert.equal(Site.inviteKey('#k=a&x=1'), null);
  assert.equal(Site.inviteKey(''), null);
  assert.equal(Site.inviteKey(undefined), null);
});

test('pageHref leaves folder links alone on a server', () => {
  // No `location` in Node: same answer as over http(s)
  assert.equal(Site.pageHref('./setup/'), './setup/');
  assert.equal(Site.pageHref('../'), '../');
});

test('api: parses answers and normalises failures', async () => {
  const realFetch = globalThis.fetch;
  const respond = (status, body, headers = {}) => async () => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => (name in headers ? headers[name] : null) },
    text: async () => body
  });
  try {
    globalThis.fetch = respond(200, '{"ok":true}');
    assert.deepEqual(await Site.api('/x'), { ok: true });
    globalThis.fetch = respond(204, '');
    assert.equal(await Site.api('/x'), null);
    globalThis.fetch = respond(429, '{"error":{"code":"rate_limited","message":"m"}}', { 'Retry-After': '42' });
    await assert.rejects(Site.api('/x'), (error) => error.code === 'rate_limited' && error.status === 429 && error.retryAfter === 42);
    globalThis.fetch = respond(502, '<html>Bad Gateway</html>');
    await assert.rejects(Site.api('/x'), (error) => error.code === 'bad_response' && error.status === 502 && error.retryAfter === null);
    globalThis.fetch = respond(200, 'null');
    await assert.rejects(Site.api('/x'), (error) => error.code === 'bad_response');
    globalThis.fetch = async () => { throw new TypeError('failed to fetch'); };
    await assert.rejects(Site.api('/x'), (error) => error.code === 'network' && error.status === 0);
    let seen = null;
    globalThis.fetch = async (url, options) => { seen = options; return respond(200, '{}')(); };
    await Site.api('/x', { method: 'POST' });
    assert.deepEqual(seen, { cache: 'no-store', credentials: 'omit', method: 'POST' });
  } finally {
    globalThis.fetch = realFetch;
  }
});
