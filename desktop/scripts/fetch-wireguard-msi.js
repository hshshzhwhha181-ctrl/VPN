'use strict';

// Downloads the official WireGuard for Windows MSI that the installer bundles
// (resources/vendor/, git-ignored). The version and its SHA-256 are pinned
// here; anything else is rejected. To upgrade: change both constants after
// checking the new file's signature (signer: WireGuard LLC).

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');

const VERSION = '1.1.1';
const SHA256 = '7bfed60ad61b785c914b38b61555a975488e1d3ec472dbfb2fcdf498fca75242';
const FILE_NAME = `wireguard-amd64-${VERSION}.msi`;
const URL = `https://download.wireguard.com/windows-client/${FILE_NAME}`;
const MAX_BYTES = 32 * 1024 * 1024;

const vendorDir = path.resolve(__dirname, '..', 'resources', 'vendor');
const target = path.join(vendorDir, FILE_NAME);

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function download(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`unexpected HTTP status ${res.statusCode}`));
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
  if (actual !== SHA256) throw new Error(`SHA-256 mismatch for ${FILE_NAME}: expected ${SHA256}, got ${actual}`);
  fs.mkdirSync(vendorDir, { recursive: true });
  // Only one pinned MSI may sit in the directory that gets packaged.
  for (const entry of fs.readdirSync(vendorDir)) {
    if (entry.endsWith('.msi')) fs.rmSync(path.join(vendorDir, entry));
  }
  fs.writeFileSync(target, data);
  console.log(`Saved ${target} (${data.length} bytes, SHA-256 verified).`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
