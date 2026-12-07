// `smartzone --ui` (GML-S04 criterion 4): the same Sessions strip on its own loopback page. It listens on 127.0.0.1
// only, checks the Host header and the caller's address, and opens with a one-use launch code in the URL fragment,
// exchanged for a session token, as Glance does. The only write is a handover request (contract section 12).
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { requestHandover, sessionsView } from './view.mjs';

const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const file = (name) => readFileSync(new URL(name, import.meta.url));
const assets = new Map([
  ['/', [file('./ui.html'), 'text/html; charset=utf-8']],
  ['/ui.js', [file('./ui.js'), 'text/javascript; charset=utf-8']],
  ['/ui.css', [file('./ui.css'), 'text/css; charset=utf-8']],
  ['/sessions-strip.js', [file('./strip.js'), 'text/javascript; charset=utf-8']],
  ['/sessions-strip.css', [file('./strip.css'), 'text/css; charset=utf-8']],
]);
const requestPath = /^\/api\/sessions\/([0-9a-f-]{8,64})\/request$/;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(bytes);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= limit) chunks.push(c); });
    req.on('end', () => { try { resolve(size <= limit ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined); } catch { resolve(undefined); } });
    req.on('error', () => resolve(undefined));
  });
}

/** Starts the page. Resolves to { origin, launchUrl, stop }. */
export function startUi({ env = process.env, port = 0 } = {}) {
  let code = randomBytes(24).toString('base64url');
  let token;
  const handle = async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== origin.slice(7)) return send(res, 403, { ok: false, message: 'Use the local address.' });
    const path = req.url ?? '';
    const asset = assets.get(path);
    if (asset) return req.method === 'GET' ? send(res, 200, asset[0], asset[1]) : send(res, 405, { ok: false, message: 'Method not allowed.' });
    if (req.method === 'POST' && req.headers.origin !== origin) return send(res, 403, { ok: false, message: 'This request must come from the page.' });
    if (path === '/api/session' && req.method === 'POST') {
      const body = await readBody(req);
      if (!code || !same(body?.launchCode, code)) return send(res, 401, { ok: false, message: 'This launch code is invalid or already used.' });
      code = undefined;
      token = randomBytes(32).toString('base64url');
      return send(res, 200, { ok: true, token });
    }
    if (!token || !same(req.headers.authorization, `Bearer ${token}`)) return send(res, 401, { ok: false, message: 'Open the page from the link SmartZone printed.' });
    if (path === '/api/sessions' && req.method === 'GET') return send(res, 200, sessionsView({ env }));
    const m = requestPath.exec(path);
    if (m && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || Object.keys(body).length !== 1 || body.kind !== 'handover') return send(res, 400, { ok: false, message: 'Send only {"kind":"handover"}.' });
      const r = requestHandover({ env, sessionId: m[1] });
      return send(res, r.ok ? 200 : r.status, r);
    }
    return send(res, 404, { ok: false, message: 'Not found.' });
  };
  // An error answers 500 instead of an unhandled rejection that would end the process (branch review C4).
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { ok: false, message: 'The AI sessions could not be read.' });
      else res.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      resolve({ origin, launchUrl: `${origin}/#launch=${code}`, stop: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
