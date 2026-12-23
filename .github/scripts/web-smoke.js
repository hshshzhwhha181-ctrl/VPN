'use strict';

// Starts the real server without a tunnel (WG_BACKEND=mock) and opens its four
// pages in Chromium. A page fails on an error or warning in the console, a
// violation of the Content-Security-Policy, a failed request, or a request to
// any other host.
//
//   npm ci && npx playwright install --with-deps chromium && node web-smoke.js
//
// SMOKE_PORT picks another port than 18400.

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const SERVER = path.resolve(__dirname, '..', '..', 'server');
const PORT = process.env.SMOKE_PORT || '18400';
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ADMIN_TOKEN = 'smoke-test-admin-token';
// Without a GPU the browser copies each WebGL picture through the processor and warns
// about its own speed. No page calls readPixels, so this one line says nothing of them.
const NO_GPU = /^\[\.WebGL-\w+\]GL Driver Message \(OpenGL, Performance, [^)]*\): GPU stall due to ReadPixels/;
// The pages, each with proof that its scripts really work.
const PAGES = {
  // The chip appears when /api/v1/info has answered; the frame holds the app screen.
  '/': async (page) => {
    await page.waitForSelector('#server-chip', { state: 'visible' });
    await page.frameLocator('#demo').locator('body[data-status]').waitFor();
  },
  '/app/': (page) => page.waitForSelector('body[data-status]'),
  '/setup/': async (page) => {
    await page.click('#create');
    await page.waitForFunction(() => /^H4 = /m.test(document.querySelector('#config-text').textContent));
  },
  '/admin/': async (page) => {
    await page.fill('#token', ADMIN_TOKEN);
    await page.click('#login-submit');
    await page.waitForSelector('#console', { state: 'visible' });
  },
};

async function startServer(dataDir) {
  const server = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER,
    env: {
      PATH: process.env.PATH, PORT, HOST: '127.0.0.1', WG_BACKEND: 'mock', DATA_DIR: dataDir, DOWNLOADS_DIR: dataDir,
      PUBLIC_ENDPOINT: 'vpn.example.com:51820', ADMIN_TOKEN,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let log = '';
  server.stdout.on('data', (chunk) => { log += chunk; });
  for (let attempt = 0; attempt < 50 && server.exitCode === null; attempt += 1) {
    if (await fetch(`${ORIGIN}/healthz`).then((res) => res.ok, () => false)) return server;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  server.kill();
  throw new Error(`the server did not start:\n${log}`);
}

/** Opens one page; returns what went wrong on it. */
async function check(browser, route, use) {
  const problems = [];
  const context = await browser.newContext({ locale: 'ru-RU' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  // Covers the frames too: the landing page embeds the app screen.
  await page.exposeFunction('reportViolation', (text) => problems.push(`CSP: ${text}`));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      window.reportViolation(`${event.violatedDirective} blocked ${event.blockedURI || 'inline code'}`);
    });
  });
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type()) && !NO_GPU.test(message.text())) problems.push(`console ${message.type()}: ${message.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`exception: ${err.message}`));
  page.on('requestfailed', (request) => problems.push(`request failed: ${request.url()} (${request.failure()?.errorText})`));
  page.on('response', (response) => {
    if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
  });
  page.on('request', (request) => {
    if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== ORIGIN) problems.push(`request to another host: ${request.url()}`);
  });

  try {
    const response = await page.goto(ORIGIN + route, { waitUntil: 'networkidle' });
    if (!/script-src 'self';/.test(response.headers()['content-security-policy'] ?? '')) problems.push('no strict Content-Security-Policy');
    await use(page);
  } catch (err) {
    problems.push(err.message.split('\n')[0]);
  }
  await context.close();
  return problems;
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strekoza-smoke-'));
  let server;
  let browser;
  let failed = false;
  try {
    server = await startServer(dataDir);
    browser = await chromium.launch();
    for (const [route, use] of Object.entries(PAGES)) {
      const problems = await check(browser, route, use);
      failed ||= problems.length > 0;
      console.log(`${problems.length > 0 ? 'FAIL' : 'ok  '}  ${route}`);
      for (const problem of problems) console.log(`      ${problem}`);
    }
  } finally {
    await browser?.close();
    // It saves its state once more on the way out.
    if (server?.kill()) await once(server, 'exit');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(err);
  process.exit(1);
});
