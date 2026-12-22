// Safe file serving for the static site and the downloads directory.

import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError, notFound } from './errors.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.apk': 'application/vnd.android.package-archive',
};
const LONG_LIVED = new Set(['.woff2', '.woff', '.ttf', '.otf']);

const DOWNLOAD_PLATFORMS = { '.apk': 'android', '.exe': 'windows', '.appimage': 'linux', '.deb': 'linux' };

// Maps a raw (still percent-encoded) URL path to a real path inside `root`.
// Returns null for anything that is missing or must not be served: traversal,
// dotfiles, NUL bytes, backslashes, symlinks pointing outside the root.
export async function resolveInside(root, rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.split('/').filter(Boolean);
  if (segments.some(isHidden)) return null;

  try {
    const realRoot = await fs.realpath(root);
    const real = await fs.realpath(path.join(realRoot, ...segments));
    const relative = path.relative(realRoot, real);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
    if (relative.split(path.sep).some(isHidden)) return null;
    return { path: real, segments, stat: await fs.stat(real) };
  } catch {
    return null;
  }
}

function isHidden(segment) {
  return segment.startsWith('.');
}

export async function serveStatic(req, res, webDir, rawPath) {
  let found = await resolveInside(webDir, rawPath);
  if (found?.stat.isDirectory()) {
    if (!rawPath.endsWith('/')) {
      // Rebuilt from decoded segments, so the target is always a local path.
      const location = `/${found.segments.map(encodeURIComponent).join('/')}/`;
      res.writeHead(308, { Location: location, 'Content-Length': 0 });
      res.end();
      return;
    }
    found = await resolveInside(webDir, `${rawPath}index.html`);
  }
  if (!found?.stat.isFile()) throw notFound();

  const extension = path.extname(found.path).toLowerCase();
  let cacheControl = 'public, max-age=3600';
  if (extension === '.html') cacheControl = 'no-cache';
  else if (LONG_LIVED.has(extension)) cacheControl = 'public, max-age=2592000';
  await sendFile(req, res, found, {
    'Content-Type': MIME_TYPES[extension] ?? 'application/octet-stream',
    'Cache-Control': cacheControl,
  });
}

export async function listDownloads(downloadsDir) {
  let entries;
  try {
    entries = await fs.readdir(downloadsDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || isHidden(entry.name)) continue;
    const { size } = await fs.stat(path.join(downloadsDir, entry.name));
    files.push({
      name: entry.name,
      size,
      platform: DOWNLOAD_PLATFORMS[path.extname(entry.name).toLowerCase()] ?? 'other',
      url: `/downloads/${encodeURIComponent(entry.name)}`,
    });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export async function serveDownload(req, res, downloadsDir, rawName) {
  const found = await resolveInside(downloadsDir, rawName);
  // Downloads are a flat directory: exactly one path segment, regular file.
  if (!found || found.segments.length !== 1 || !found.stat.isFile()) throw notFound();

  const name = found.segments[0];
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  await sendFile(req, res, found, {
    'Content-Type': MIME_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(name)}`,
    'Cache-Control': 'no-cache',
  });
}

function encodeRfc5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

// Streams a file with validators, conditional requests and single byte ranges
// (so interrupted downloads of large installers can resume).
async function sendFile(req, res, { path: filePath, stat }, headers) {
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const base = {
    ...headers,
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'Accept-Ranges': 'bytes',
  };

  if (isFresh(req, etag, stat)) {
    res.writeHead(304, base);
    res.end();
    return;
  }

  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const rangeHeader = req.headers.range;
  if (rangeHeader && (!req.headers['if-range'] || req.headers['if-range'] === etag)) {
    const range = parseRange(rangeHeader, stat.size);
    if (range === null) {
      throw new HttpError(416, 'range_not_satisfiable', 'Запрошенный диапазон недоступен.', {
        'Content-Range': `bytes */${stat.size}`,
      });
    }
    ({ start, end } = range);
    status = 206;
    base['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }

  res.writeHead(status, { ...base, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD' || stat.size === 0) {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(filePath, { start, end }), res);
  } catch {
    // The client went away or the file vanished mid-transfer; headers are
    // already sent, so the only honest signal left is to drop the connection.
    res.destroy();
  }
}

function isFresh(req, etag, stat) {
  const noneMatch = req.headers['if-none-match'];
  if (noneMatch) return noneMatch.split(',').some((tag) => tag.trim() === etag || tag.trim() === '*');
  const since = Date.parse(req.headers['if-modified-since'] ?? '');
  return Number.isFinite(since) && Math.floor(stat.mtimeMs / 1000) * 1000 <= since;
}

// Supports "bytes=a-b", "bytes=a-" and "bytes=-n". Returns null if unsatisfiable.
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    return suffix > 0 && size > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end && start < size ? { start, end } : null;
}
