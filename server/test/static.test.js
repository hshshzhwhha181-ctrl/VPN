import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { startApp, tempDir } from './helpers.js';

async function startSite(t) {
  const root = await tempDir(t);
  const web = path.join(root, 'web');
  const downloads = path.join(root, 'downloads');
  await fs.mkdir(path.join(web, 'app', 'js'), { recursive: true });
  await fs.mkdir(path.join(web, 'shared', 'fonts'), { recursive: true });
  await fs.mkdir(path.join(web, '.git'), { recursive: true });
  await fs.mkdir(path.join(downloads, 'nested'), { recursive: true });
  await fs.writeFile(path.join(root, 'outside.txt'), 'TOP SECRET');
  await fs.writeFile(path.join(web, 'index.html'), '<!doctype html><title>Стрекоза VPN</title>');
  await fs.writeFile(path.join(web, 'app', 'index.html'), '<!doctype html><title>app</title>');
  await fs.writeFile(path.join(web, 'app', 'js', 'bridge.js'), 'window.VPN = {};');
  await fs.writeFile(path.join(web, 'shared', 'tokens.css'), ':root { --blue: #1e5bff; }');
  await fs.writeFile(path.join(web, 'shared', 'drone.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await fs.writeFile(path.join(web, 'shared', 'fonts', 'ui.woff2'), Buffer.from([1, 2, 3]));
  await fs.writeFile(path.join(web, 'имя файла.txt'), 'привет');
  await fs.writeFile(path.join(web, '.env'), 'ADMIN_TOKEN=leak');
  await fs.writeFile(path.join(web, '.git', 'config'), 'leak');
  await fs.symlink(path.join(root, 'outside.txt'), path.join(web, 'escape.txt'));
  await fs.symlink(root, path.join(web, 'up'));
  await fs.symlink(path.join(web, 'shared', 'tokens.css'), path.join(web, 'alias.css'));

  await fs.writeFile(path.join(downloads, 'strekoza-1.0.0.apk'), Buffer.alloc(2048, 1));
  await fs.writeFile(path.join(downloads, 'Strekoza-Setup-1.0.0.exe'), Buffer.alloc(4096, 2));
  await fs.writeFile(path.join(downloads, 'Strekoza-1.0.0.AppImage'), Buffer.alloc(10, 3));
  await fs.writeFile(path.join(downloads, 'strekoza_1.0.0_amd64.deb'), Buffer.alloc(20, 4));
  await fs.writeFile(path.join(downloads, 'Стрекоза (читай меня).txt'), '0123456789');
  await fs.writeFile(path.join(downloads, '.gitkeep'), '');
  await fs.writeFile(path.join(downloads, 'nested', 'inner.apk'), 'x');
  await fs.symlink(path.join(root, 'outside.txt'), path.join(downloads, 'link.apk'));

  return { root, ...(await startApp(t, { DATA_DIR: path.join(root, 'data'), WEB_DIR: web, DOWNLOADS_DIR: downloads })) };
}

test('static files: index, MIME types, cache and security headers', async (t) => {
  const { request } = await startSite(t);

  const home = await request('GET', '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(home.headers['cache-control'], 'no-cache');
  assert.match(home.text, /Стрекоза VPN/);
  assert.equal(home.headers['x-content-type-options'], 'nosniff');
  assert.equal(home.headers['referrer-policy'], 'no-referrer');
  assert.equal(home.headers['x-frame-options'], 'SAMEORIGIN');
  const csp = home.headers['content-security-policy'];
  assert.match(csp, /default-src 'self'/);
  // Scripts only from files of this origin: no inline script may ever run.
  assert.match(csp, /(^|; )script-src 'self'(;|$)/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.doesNotMatch(csp, /https?:|\*/);

  assert.match((await request('GET', '/app/')).text, /<title>app<\/title>/);
  assert.equal((await request('GET', '/index.html?utm=1')).status, 200);

  const expectations = {
    '/app/js/bridge.js': ['text/javascript; charset=utf-8', 'public, max-age=3600'],
    '/shared/tokens.css': ['text/css; charset=utf-8', 'public, max-age=3600'],
    '/shared/drone.svg': ['image/svg+xml', 'public, max-age=3600'],
    '/shared/fonts/ui.woff2': ['font/woff2', 'public, max-age=2592000'],
    '/alias.css': ['text/css; charset=utf-8', 'public, max-age=3600'],
  };
  for (const [urlPath, [type, cache]] of Object.entries(expectations)) {
    const res = await request('GET', urlPath);
    assert.equal(res.status, 200, urlPath);
    assert.equal(res.headers['content-type'], type, urlPath);
    assert.equal(res.headers['cache-control'], cache, urlPath);
  }
  assert.equal((await request('GET', `/${encodeURIComponent('имя файла.txt')}`)).text, 'привет');

  const redirect = await request('GET', '/app?x=1');
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.location, '/app/');
  // A redirect can never leave the site.
  const sneaky = await request('GET', '//app');
  assert.equal(sneaky.headers.location, '/app/');

  const head = await request('HEAD', '/shared/tokens.css');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], '26');
  assert.equal(head.text, '');

  const missing = await request('GET', '/nope.html');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'not_found');
  assert.equal((await request('POST', '/')).status, 405);
  assert.equal((await request('DELETE', '/shared/tokens.css')).status, 405);
});

test('static files: conditional requests', async (t) => {
  const { request } = await startSite(t);
  const first = await request('GET', '/shared/tokens.css');
  assert.ok(first.headers.etag);
  assert.ok(first.headers['last-modified']);
  const byTag = await request('GET', '/shared/tokens.css', { headers: { 'If-None-Match': first.headers.etag } });
  assert.equal(byTag.status, 304);
  assert.equal(byTag.text, '');
  const byDate = await request('GET', '/shared/tokens.css', { headers: { 'If-Modified-Since': first.headers['last-modified'] } });
  assert.equal(byDate.status, 304);
  const stale = await request('GET', '/shared/tokens.css', { headers: { 'If-None-Match': 'W/"other"' } });
  assert.equal(stale.status, 200);
});

test('static files: traversal, dotfiles and symlink escapes are refused', async (t) => {
  const { request } = await startSite(t);
  const attacks = [
    '/../outside.txt',
    '/../../../../etc/passwd',
    '/..%2foutside.txt',
    '/..%2Foutside.txt',
    '/%2e%2e/outside.txt',
    '/%2e%2e%2foutside.txt',
    '/app/../../outside.txt',
    '/app/..%2f..%2foutside.txt',
    '/app/%2e%2e/%2e%2e/outside.txt',
    '/..%252foutside.txt',
    '/%252e%252e/outside.txt',
    '/..\\outside.txt',
    '/..%5coutside.txt',
    '/app/..%5c..%5coutside.txt',
    '//etc/passwd',
    '/%2fetc%2fpasswd',
    '/etc/passwd',
    '/%00',
    '/index.html%00.css',
    '/%c0%ae%c0%ae/outside.txt',
    '/%zz',
    '/.env',
    '/%2eenv',
    '/.git/config',
    '/.git/',
    '/app/./../.env',
    '/shared/../.env',
    '/escape.txt',
    '/up/outside.txt',
    '/up/data/state.json',
    '/....//outside.txt',
  ];
  for (const urlPath of attacks) {
    const res = await request('GET', urlPath);
    assert.equal(res.status, 404, urlPath);
    assert.doesNotMatch(res.text, /TOP SECRET|leak|root:|privateKey/, urlPath);
  }
  const absolute = await request('GET', 'http://evil.example/index.html');
  assert.equal(absolute.status, 400);
});

test('downloads: listing with platforms', async (t) => {
  const { request } = await startSite(t);
  const res = await request('GET', '/api/v1/downloads');
  assert.equal(res.status, 200);
  const byName = Object.fromEntries(res.json.files.map((file) => [file.name, file]));
  assert.deepEqual(Object.keys(byName).sort(), [
    'Strekoza-1.0.0.AppImage',
    'Strekoza-Setup-1.0.0.exe',
    'strekoza-1.0.0.apk',
    'strekoza_1.0.0_amd64.deb',
    'Стрекоза (читай меня).txt',
  ]);
  assert.deepEqual(byName['strekoza-1.0.0.apk'], { name: 'strekoza-1.0.0.apk', size: 2048, platform: 'android', url: '/downloads/strekoza-1.0.0.apk' });
  assert.equal(byName['Strekoza-Setup-1.0.0.exe'].platform, 'windows');
  assert.equal(byName['Strekoza-Setup-1.0.0.exe'].size, 4096);
  assert.equal(byName['Strekoza-1.0.0.AppImage'].platform, 'linux');
  assert.equal(byName['strekoza_1.0.0_amd64.deb'].platform, 'linux');
  assert.equal(byName['Стрекоза (читай меня).txt'].platform, 'other');

  // Every listed URL really serves the file.
  for (const file of res.json.files) {
    const download = await request('GET', file.url);
    assert.equal(download.status, 200, file.url);
    assert.equal(download.buffer.length, file.size, file.url);
    assert.match(download.headers['content-disposition'], /^attachment; filename="/);
  }
});

test('downloads: empty or missing directory lists nothing', async (t) => {
  const { request } = await startApp(t);
  assert.deepEqual((await request('GET', '/api/v1/downloads')).json, { files: [] });
  assert.equal((await request('GET', '/downloads/anything.apk')).status, 404);
});

test('downloads: attachment headers, ranges and traversal', async (t) => {
  const { request } = await startSite(t);
  const apk = await request('GET', '/downloads/strekoza-1.0.0.apk');
  assert.equal(apk.headers['content-type'], 'application/vnd.android.package-archive');
  assert.equal(apk.headers['content-disposition'], `attachment; filename="strekoza-1.0.0.apk"; filename*=UTF-8''strekoza-1.0.0.apk`);
  assert.equal(apk.headers['accept-ranges'], 'bytes');
  assert.equal(apk.headers['x-content-type-options'], 'nosniff');

  const cyrillic = await request('GET', `/downloads/${encodeURIComponent('Стрекоза (читай меня).txt')}`);
  assert.equal(cyrillic.status, 200);
  assert.match(cyrillic.headers['content-disposition'], /filename\*=UTF-8''%D0%A1%D1%82%D1%80%D0%B5%D0%BA%D0%BE%D0%B7%D0%B0%20%28/);
  assert.doesNotMatch(cyrillic.headers['content-disposition'], /[^\x20-\x7e]/);

  const name = encodeURIComponent('Стрекоза (читай меня).txt');
  const ranges = { 'bytes=2-5': '2345', 'bytes=7-': '789', 'bytes=-3': '789', 'bytes=8-100': '89' };
  for (const [range, expected] of Object.entries(ranges)) {
    const res = await request('GET', `/downloads/${name}`, { headers: { Range: range } });
    assert.equal(res.status, 206, range);
    assert.equal(res.text, expected, range);
    assert.match(res.headers['content-range'], /^bytes \d+-\d+\/10$/);
  }
  const unsatisfiable = await request('GET', `/downloads/${name}`, { headers: { Range: 'bytes=10-' } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers['content-range'], 'bytes */10');
  const staleRange = await request('GET', `/downloads/${name}`, { headers: { Range: 'bytes=2-5', 'If-Range': 'W/"old"' } });
  assert.equal(staleRange.status, 200);
  assert.equal(staleRange.text, '0123456789');

  const attacks = [
    '/downloads/',
    '/downloads/.gitkeep',
    '/downloads/..%2fdata%2fstate.json',
    '/downloads/../data/state.json',
    '/downloads/%2e%2e%2foutside.txt',
    '/downloads/..%2foutside.txt',
    '/downloads/..%5coutside.txt',
    '/downloads/nested/inner.apk',
    '/downloads/nested%2finner.apk',
    '/downloads/nested',
    '/downloads/link.apk',
    '/downloads/%2fetc%2fpasswd',
    '/downloads/strekoza-1.0.0.apk%00',
  ];
  for (const urlPath of attacks) {
    const res = await request('GET', urlPath);
    assert.equal(res.status, 404, urlPath);
    assert.doesNotMatch(res.text, /TOP SECRET|privateKey/, urlPath);
  }
});
