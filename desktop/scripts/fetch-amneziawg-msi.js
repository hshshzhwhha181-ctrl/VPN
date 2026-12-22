'use strict';

// Downloads the AmneziaWG for Windows MSI that the installer bundles
// (resources/vendor/, git-ignored). The version, its size and its SHA-256 are
// pinned here; anything else is rejected.
//
// The hash is the integrity check that counts. The MSI is also Authenticode
// signed (signer "Privacy Technologies OU"), but that certificate expired on
// 2026-08-30 and the signature is valid only through its timestamp, and a
// later release may be signed by a renewed certificate with another subject.
// To upgrade: change VERSION, SIZE and SHA256 together, after checking the new
// file's signature on Windows, and update $MsiSha256 in
// resources/windows/strekoza-setup.ps1 (a unit test keeps the two in step).

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

const VERSION = '3.1.0';
const SIZE = 3641344;
const SHA256 = 'a1b48ea8699cd347832a3691d832004574ef8ad65bcf887611ac8acb99b7de8b';
const FILE_NAME = `amneziawg-amd64-${VERSION}.msi`;
const URL = `https://github.com/amnezia-vpn/amneziawg-windows-client/releases/download/${VERSION}/${FILE_NAME}`;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const vendorDir = path.resolve(__dirname, '..', 'resources', 'vendor');
const target = path.join(vendorDir, FILE_NAME);

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** GET with a size cap. GitHub release downloads answer with a redirect to their storage host. */
function download(url, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      const { statusCode, headers } = res;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        res.resume();
        const next = new globalThis.URL(headers.location, url);
        if (next.protocol !== 'https:' || redirectsLeft === 0) reject(new Error('unexpected redirect'));
        else resolve(download(next.href, redirectsLeft - 1));
        return;
      }
      if (statusCode !== 200) {
        res.resume();
        reject(new Error(`unexpected HTTP status ${statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) res.destroy(new Error('download is larger than expected'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function main() {
  if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === SHA256) {
    console.log(`${FILE_NAME} is already present and verified.`);
    return;
  }
  console.log(`Downloading ${URL}`);
  const data = await download(URL);
  const actual = sha256(data);
  if (data.length !== SIZE || actual !== SHA256) {
    throw new Error(`${FILE_NAME} is not the pinned file: expected ${SIZE} bytes, SHA-256 ${SHA256}; got ${data.length} bytes, ${actual}`);
  }
  fs.mkdirSync(vendorDir, { recursive: true });
  // Only one pinned MSI may sit in the directory that gets packaged.
  for (const entry of fs.readdirSync(vendorDir)) {
    if (entry.endsWith('.msi')) fs.rmSync(path.join(vendorDir, entry));
  }
  fs.writeFileSync(target, data);
  console.log(`Saved ${target} (${data.length} bytes, SHA-256 verified).`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { VERSION, SIZE, SHA256, FILE_NAME };
