'use strict';

// Minimal stand-in for the Strekoza server API, for tests and manual smoke runs:
//   node test/helpers/fake-server.js [port]

const http = require('node:http');
const { enrollmentBody, infoBody } = require('./fixtures');

/**
 * Start a server whose behaviour is the replaceable `handler(request) ->
 * { status, headers, body }` (body: object -> JSON, string -> sent as is,
 * null -> never answer). Requests are recorded in `requests`. Every answer is
 * held back for `delayMs`, which is how a test makes one server "slower".
 */
function startFakeServer(port, { name = 'Стрекоза', location = 'Амстердам', delayMs = 0, servers = [] } = {}) {
  const fake = {
    requests: [],
    delayMs,
    handler: (request) => {
      if (request.method === 'GET' && request.url === '/healthz') return { status: 200, body: { ok: true } };
      if (request.method === 'GET' && request.url === '/api/v1/info') return { status: 200, body: infoBody({ name, location, servers }) };
      if (request.method === 'POST' && request.url === '/api/v1/enroll') {
        return { status: 200, body: enrollmentBody({ server: { name, location, endpoint: `127.0.0.1:${port}` } }) };
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'not found' } } };
    },
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      fake.requests.push(request);
      const reply = fake.handler(request);
      if (reply.body === null) return; // leave the client hanging
      const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
      setTimeout(() => {
        res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', ...reply.headers });
        res.end(text);
      }, fake.delayMs);
    });
  });

  fake.url = `http://127.0.0.1:${port}`;
  fake.close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(fake));
  });
}

module.exports = { startFakeServer };

if (require.main === module) {
  // node test/helpers/fake-server.js [port] [delay ms] [name]
  const port = Number(process.argv[2] || 18240);
  const options = { delayMs: Number(process.argv[3] || 0), name: process.argv[4] || 'Стрекоза' };
  startFakeServer(port, options).then((fake) => console.log(`fake Strekoza server on ${fake.url}`));
}
