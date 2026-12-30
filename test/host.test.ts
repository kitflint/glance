import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { openBoard } from '../src/board.ts';
import { startHost } from '../src/host.ts';
import { SqliteStore } from '../src/store.ts';

type Host = Awaited<ReturnType<typeof startHost>>;
type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };
type Fixture = { root: string; open: () => Promise<Host> };
type Headers = Record<string, string>;
const fileDeadline = AbortSignal.timeout(120_000); // R078 review: 60 s ran out under load, as in mcp.test.ts

function exchange(origin: string, path: string, options: {
  method?: string; headers?: Headers; chunks?: string[]; body?: unknown;
} = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers = { ...options.headers };
    if (data !== undefined) {
      headers['Content-Type'] ??= 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(data));
    }
    const req = request(origin + path, {
      method: options.method ?? 'GET', headers, agent: false, signal: AbortSignal.timeout(6500),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.once('error', reject);
    for (const chunk of options.chunks ?? []) req.write(chunk);
    req.end(data);
  });
}

function json(response: Reply) {
  return JSON.parse(response.body.toString('utf8'));
}

function launchCode(host: Host): string {
  return new URLSearchParams(new URL(host.launchUrl).hash.slice(1)).get('launch')!;
}

async function session(host: Host): Promise<Headers> {
  const response = await exchange(host.origin, '/api/session', {
    method: 'POST', headers: { Origin: host.origin }, body: { launchCode: launchCode(host) },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers['set-cookie'], undefined);
  const { token } = json(response);
  assert(typeof token === 'string' && token.length >= 43, 'Session capability missing');
  return { Authorization: 'Bearer ' + token, Origin: host.origin };
}

function hostTest(name: string, exercise: (t: TestContext, fixture: Fixture) => Promise<void>) {
  test(name, { timeout: 12_000, signal: fileDeadline }, async (t) => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-host-'));
    let host: Host | undefined;
    let passed = false;
    let closed = false;
    try {
      await exercise(t, { root, open: async () => (host = await startHost(root)) });
      t.signal.throwIfAborted();
      passed = true;
    } finally {
      try {
        if (host) await host.stop();
        closed = true;
      } finally {
        if (passed && closed && !t.signal.aborted) rmSync(root, { recursive: true });
        else t.diagnostic('Retained host fixture: ' + root);
      }
    }
  });
}

function post(origin: string, route: string, headers: Headers, body: unknown) {
  return exchange(origin, route, { method: 'POST', headers, body });
}

hostTest('fixed public routes and exact Host, Origin, method and capability checks', async (t, fixture) => {
  const host = await fixture.open();
  const { origin } = host;
  const emptyRoot = readdirSync(fixture.root);
  const page = await exchange(origin, '/');
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.body.includes(launchCode(host)), false);
  assert.equal((await exchange(origin, '/app.js')).status, 200);
  assert.equal((await exchange(origin, '/style.css')).status, 200);
  assert.equal((await exchange(origin, '/', { headers: { 'X-Large': 'x'.repeat(16 * 1024) } })).status, 431);
  for (const route of ['/favicon.ico', '/%2e%2e/package.json', '/api/board?extra=1', '/api/board/']) {
    assert.equal((await exchange(origin, route)).status, 404, route);
  }
  assert.equal((await exchange(origin, '/', { headers: { Host: 'localhost:' + new URL(origin).port } })).status, 403);
  assert.equal((await exchange(origin, '/api/board')).status, 401);
  assert.equal((await exchange(origin, '/api/session')).status, 405);
  const code = launchCode(host);
  assert.equal((await post(origin, '/api/session', { Origin: 'http://example.invalid' }, { launchCode: code })).status, 403);
  assert.equal((await post(origin, '/api/session', { Origin: origin }, { launchCode: code, extra: true })).status, 400);
  assert.equal((await post(origin, '/api/session', { Origin: origin }, { launchCode: 'invalid' })).status, 401);
  const headers = await session(host);
  assert.equal((await post(origin, '/api/session', headers, { launchCode: code })).status, 401);
  assert.equal((await exchange(origin, '/api/board', { headers: { Authorization: headers.Authorization } })).status, 200);
  assert.equal((await exchange(origin, '/api/board', { headers: { ...headers, Origin: 'null' } })).status, 403);
  assert.equal((await exchange(origin, '/api/board', { headers: { ...headers, Authorization: 'Bearer invalid' } })).status, 401);
  assert.equal((await exchange(origin, '/api/board', { method: 'HEAD', headers })).status, 405);
  assert.equal((await exchange(origin, '/api/change', { method: 'OPTIONS', headers })).status, 405);
  assert.equal((await post(origin, '/api/initialize', { Authorization: headers.Authorization }, { kind: 'sample' })).status, 403);
  assert.equal((await post(origin, '/api/initialize', { ...headers, 'Content-Type': 'text/plain' }, { kind: 'sample' })).status, 415);
  assert.equal((await post(origin, '/api/initialize', headers, { kind: 'blank', name: 'x', root: 'invalid' })).status, 400);
  assert.equal((await post(origin, '/api/quit', headers, { extra: true })).status, 400);
  assert.deepEqual(json(await exchange(origin, '/api/board', { headers })), { ok: true, initialized: false });
  assert.deepEqual(readdirSync(fixture.root), emptyRoot);
});

hostTest('expiry closes the listener and revokes unconsumed launch codes', async (t, fixture) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = await fixture.open();
  const code = launchCode(host);
  assert.equal(host.launchExpired(), false);
  t.mock.timers.tick(120_000);
  await host.closedPromise;
  assert.equal(host.launchExpired(), true);
  await assert.rejects(post(host.origin, '/api/session', { Origin: host.origin }, { launchCode: code }), { code: 'ECONNREFUSED' });
});

// GML-U17: the terminal gives the reason for a stop, so only an unused launch link may count as expired.
hostTest('a requested stop is not an expired launch link', async (t, fixture) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = await fixture.open();
  await host.stop();
  t.mock.timers.tick(120_000);
  assert.equal(host.launchExpired(), false);
});

hostTest('a stop after the launch link was used is not an expired launch link', async (t, fixture) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = await fixture.open();
  const headers = await session(host);
  t.mock.timers.tick(120_000);
  assert.equal((await exchange(host.origin, '/api/board', { headers })).status, 200, 'still running after the two minutes');
  await host.stop();
  assert.equal(host.launchExpired(), false);
});

hostTest('a launch link used too late stops Glance as expired', async (t, fixture) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = await fixture.open();
  const late = performance.now() + 120_000;
  t.mock.method(performance, 'now', () => late);
  assert.equal((await post(host.origin, '/api/session', { Origin: host.origin }, { launchCode: launchCode(host) })).status, 401);
  await host.closedPromise;
  assert.equal(host.launchExpired(), true);
});

hostTest('streaming byte caps and request saturation release counters without mutation', async (t, fixture) => {
  const host = await fixture.open();
  const headers = await session(host);
  const size = await exchange(host.origin, '/api/change', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    chunks: [' '.repeat(65536), ' '.repeat(65536), ' '],
  });
  assert.equal(size.status, 413);
  assert.equal(size.headers.connection, 'close');
  const oversized = await exchange(host.origin, '/api/initialize', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': String(3 * 1024 * 1024 + 1) },
  });
  assert.equal(oversized.status, 413);

  const partials = await openPartialBatch(host.origin, headers, 8, t.signal);
  try {
    await Promise.all(partials.map((active) => active.ready));
    assert.equal((await exchange(host.origin, '/api/board', { headers })).status, 429);
  } finally {
    for (const active of partials) active.socket.destroy();
    await Promise.all(partials.map((active) => active.closed));
  }
  assert.deepEqual(json(await exchange(host.origin, '/api/board', { headers })), { ok: true, initialized: false });
});

function ownedSocket(origin: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = connect({ host: '127.0.0.1', port: Number(new URL(origin).port) });
  socket.on('error', () => {});
  const cancel = () => { socket.destroy(new Error('Socket fixture was cancelled')); };
  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => {
      signal.removeEventListener('abort', cancel);
      resolve();
    });
  });
  const connected = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Socket did not connect')); }, 2500);
    socket.once('connect', () => { clearTimeout(timer); resolve(); });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  signal.addEventListener('abort', cancel, { once: true });
  socket.resume();
  return { socket, closed, connected };
}

function waitForText(socket: Socket, text: string) {
  return new Promise<void>((resolve, reject) => {
    let data = '';
    const timer = setTimeout(() => finish(new Error('Expected HTTP status line was not observed')), 2500);
    function read(chunk: Buffer) {
      data += chunk.toString('ascii');
      if (data.includes(text)) finish();
    }
    function finish(error?: Error) {
      clearTimeout(timer);
      socket.removeListener('data', read);
      socket.removeListener('error', finish);
      if (error) reject(error); else resolve();
    }
    socket.on('data', read);
    socket.once('error', finish);
  });
}

async function openPartialBatch(origin: string, headers: Headers, count: number, signal: AbortSignal) {
  const owned = Array.from({ length: count }, () => ownedSocket(origin, signal));
  try {
    await Promise.all(owned.map((item) => item.connected));
    const host = new URL(origin).host;
    return owned.map((item) => {
      const ready = waitForText(item.socket, 'HTTP/1.1 100 Continue');
      item.socket.write(
        'POST /api/change HTTP/1.1\r\nHost: ' + host + '\r\nOrigin: ' + origin +
        '\r\nAuthorization: ' + headers.Authorization + '\r\nContent-Type: application/json' +
        '\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n{',
      );
      return { ...item, ready };
    });
  } catch (error) {
    for (const item of owned) item.socket.destroy();
    await Promise.all(owned.map((item) => item.closed));
    throw error;
  }
}

hostTest('partial headers count toward the socket cap and release on close', async (t, fixture) => {
  const host = await fixture.open();
  const sockets = Array.from({ length: 16 }, () => ownedSocket(host.origin, t.signal));
  try {
    await Promise.all(sockets.map((item) => item.connected));
    for (const item of sockets) item.socket.write('GET / HTTP/1.1\r\nHost: ');
    const overflow = ownedSocket(host.origin, t.signal);
    try {
      await overflow.connected;
      // Closed by the cap at once, not by the 5 s idle timeout that would also close it (R078 review).
      const started = performance.now();
      await overflow.closed;
      t.signal.throwIfAborted();
      assert.ok(performance.now() - started < 2500, `closed after ${Math.round(performance.now() - started)} ms`);
    } finally {
      overflow.socket.destroy();
    }
    for (const item of sockets.slice(0, 2)) item.socket.end();
    await Promise.all(sockets.slice(0, 2).map((item) => item.closed));
    t.signal.throwIfAborted();
    assert.equal((await exchange(host.origin, '/')).status, 200);
  } finally {
    for (const item of sockets) item.socket.destroy();
    await Promise.all(sockets.map((item) => item.closed));
  }
});

// R146 item 12: the three refusals below had no test that asked for their code.
hostTest('an unsupported Expect header gets 417 EXPECTATION_REFUSED without a change', async (t, fixture) => {
  const host = await fixture.open();
  const emptyRoot = readdirSync(fixture.root);
  const page = await exchange(host.origin, '/', { headers: { Expect: 'x-unsupported' } });
  assert.equal(page.status, 417);
  assert.equal(json(page).error.code, 'EXPECTATION_REFUSED');
  const headers = await session(host);
  const write = await post(host.origin, '/api/initialize', { ...headers, Expect: 'x-unsupported' }, { kind: 'sample' });
  assert.equal(write.status, 417);
  assert.equal(json(write).error.code, 'EXPECTATION_REFUSED');
  assert.deepEqual(json(await exchange(host.origin, '/api/board', { headers })), { ok: true, initialized: false });
  assert.deepEqual(readdirSync(fixture.root), emptyRoot);
});

hostTest('an unfinished request past the request time limit gets 408 REQUEST_TIMEOUT without a change', async (t, fixture) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = await fixture.open();
  const emptyRoot = readdirSync(fixture.root);
  const headers = await session(host);
  const [partial] = await openPartialBatch(host.origin, headers, 1, t.signal);
  try {
    await partial.ready; // the host has dispatched the request and started its 5000 ms request timer
    let data = '';
    const answered = new Promise<void>((resolve) => {
      partial.socket.on('data', (chunk: Buffer) => {
        data += chunk.toString('utf8');
        if (data.includes('REQUEST_TIMEOUT')) resolve();
      });
      partial.socket.once('close', () => resolve());
    });
    t.mock.timers.tick(5000);
    await answered;
    t.signal.throwIfAborted();
    assert.match(data, /^HTTP\/1\.1 408 /);
    assert.equal(JSON.parse(data.slice(data.indexOf('\r\n\r\n') + 4)).error.code, 'REQUEST_TIMEOUT');
  } finally {
    partial.socket.destroy();
    await partial.closed;
  }
  assert.deepEqual(json(await exchange(host.origin, '/api/board', { headers })), { ok: true, initialized: false });
  assert.deepEqual(readdirSync(fixture.root), emptyRoot);
});

hostTest('a launch code offered after its expiry but before the listener closes gets 401 LAUNCH_REFUSED', async (t, fixture) => {
  const host = await fixture.open();
  const emptyRoot = readdirSync(fixture.root);
  const code = launchCode(host);
  // The host compares performance.now() with its expiry; moving that clock leaves the expiry timer (and so the
  // listener) untouched, which reaches the state between expiry and the listener's close.
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + 120_000);
  const refused = await post(host.origin, '/api/session', { Origin: host.origin }, { launchCode: code });
  assert.equal(refused.status, 401);
  assert.equal(json(refused).error.code, 'LAUNCH_REFUSED');
  await host.closedPromise;
  await assert.rejects(post(host.origin, '/api/session', { Origin: host.origin }, { launchCode: code }), { code: 'ECONNREFUSED' });
  assert.deepEqual(readdirSync(fixture.root), emptyRoot);
});

// R146 item 6: a refused start says why; the board files stay byte for byte as they were.
function boardBytes(root: string) {
  return Object.fromEntries(readdirSync(root).sort().map((name) => [name, readFileSync(join(root, name))]));
}

function seedBoard(root: string) {
  const writer = openBoard(root);
  try { assert(!('error' in writer.initialize({ kind: 'blank', name: 'Start-up fixture' }))); }
  finally { assert.deepEqual(writer.close(), { closed: true }); }
}

hostTest('start-up on a busy board is refused with the busy message and changes no board file', async (t, fixture) => {
  seedBoard(fixture.root);
  const before = boardBytes(fixture.root);
  // As readonly.test.ts: SQLite reports the board busy (SQLITE_BUSY) on the first read.
  t.mock.method(SqliteStore.prototype, 'capture', () => {
    throw Object.assign(new Error('Synthetic SQLite fault'), { errcode: 5 });
  });
  await assert.rejects(fixture.open(), { message: 'The selected board is busy. Try again when the other program has finished.' });
  assert.deepEqual(boardBytes(fixture.root), before);
});

hostTest('start-up on an unsupported board version is refused with the version message and changes no board file', async (t, fixture) => {
  seedBoard(fixture.root);
  const db = new DatabaseSync(join(fixture.root, 'glance.sqlite'));
  try { db.exec('PRAGMA user_version=2'); } finally { db.close(); }
  const before = boardBytes(fixture.root);
  await assert.rejects(fixture.open(), { message: 'This Glance cannot open the selected board\'s version.' });
  assert.deepEqual(boardBytes(fixture.root), before);
});

hostTest('start-up on a missing board folder is refused with the missing-folder message and creates nothing', async (t, fixture) => {
  const started = startHost(join(fixture.root, 'missing'));
  started.then((host) => host.stop(), () => {});
  await assert.rejects(started, { message: 'The selected board folder does not exist. Make the folder first, then start Glance again.' });
  assert.deepEqual(readdirSync(fixture.root), []);
});

hostTest('start-up on a selected path that is a file keeps the folder message and changes no byte', async (t, fixture) => {
  const file = join(fixture.root, 'not-a-folder');
  writeFileSync(file, 'synthetic file, not a board folder\n');
  const before = readFileSync(file);
  const started = startHost(file);
  started.then((host) => host.stop(), () => {});
  await assert.rejects(started, { message: 'The selected board directory is unavailable or unwritable.' });
  assert.deepEqual(readdirSync(fixture.root), ['not-a-folder']);
  assert.deepEqual(readFileSync(file), before);
});

hostTest('Quit with a partial change drains or closes the exact sockets without a commit', async (t, fixture) => {
  const host = await fixture.open();
  const headers = await session(host);
  const created = await post(host.origin, '/api/initialize', headers, { kind: 'blank', name: 'Quit fixture' });
  assert.equal(created.status, 200);
  const before = json(created);
  const change = JSON.stringify({
    boardId: before.snapshot.boardId, expectedVersion: before.version,
    operation: { type: 'project.edit', fields: { goal: 'Late write' } },
  });
  const partial = ownedSocket(host.origin, t.signal);
  try {
    await partial.connected;
    const waiting = waitForText(partial.socket, 'HTTP/1.1 100 Continue');
    partial.socket.write(
      'POST /api/change HTTP/1.1\r\nHost: ' + new URL(host.origin).host + '\r\nOrigin: ' + host.origin +
      '\r\nAuthorization: ' + headers.Authorization + '\r\nContent-Type: application/json' +
      '\r\nContent-Length: ' + Buffer.byteLength(change) + '\r\nExpect: 100-continue\r\n\r\n' + change[0],
    );
    await waiting;
    const reply = await post(host.origin, '/api/quit', headers, {});
    assert.equal(reply.status, 202);
    assert.equal(json(reply).state, 'stopping');
    if (!partial.socket.destroyed) partial.socket.end(change.slice(1));
    await host.closedPromise;
    await partial.closed;
    t.signal.throwIfAborted();
    await assert.rejects(exchange(host.origin, '/'));
    const board = openBoard(fixture.root);
    try {
      const after = board.read();
      assert(!('error' in after) && after.initialized);
      assert.equal(after.version, before.version);
      assert.equal(after.snapshot.project.goal, '');
    } finally {
      assert.deepEqual(board.close(), { closed: true });
    }
  } finally {
    partial.socket.destroy();
    await partial.closed;
  }
});

hostTest('recovery-only HTTP retrieval reuses the cold cached predecessor after detecting close', async (t, fixture) => {
  const original = openBoard(fixture.root);
  let priorVersion = '';
  try {
    const initial = original.initialize({ kind: 'sample' });
    assert(!('error' in initial));
    priorVersion = initial.version;
    const next = original.change({
      boardId: initial.snapshot.boardId, expectedVersion: initial.version,
      operation: { type: 'project.edit', fields: { goal: 'Latest before corruption' } },
    });
    assert(!('error' in next));
  } finally {
    assert.deepEqual(original.close(), { closed: true });
  }
  const file = join(fixture.root, 'glance.sqlite');
  const db = new DatabaseSync(file);
  try { db.exec("UPDATE state SET sha256='wrong' WHERE slot=1"); } finally { db.close(); }
  const before = readFileSync(file);
  const close = t.mock.method(SqliteStore.prototype, 'close');
  const host = await fixture.open();
  assert.equal(close.mock.callCount(), 1);
  const opens = t.mock.method(SqliteStore.prototype, 'openExisting');
  const reads = t.mock.method(SqliteStore.prototype, 'capture');
  const held = join(fixture.root, 'preserved.sqlite');
  renameSync(file, held);
  assert.equal((await exchange(host.origin, '/api/recovery')).status, 401);
  const headers = await session(host);
  const board = await exchange(host.origin, '/api/board', { headers });
  assert.equal(board.status, 503);
  assert.equal(json(board).error.code, 'RECOVERY_REQUIRED');
  assert.equal(json(board).recoveryAvailable, true);
  const first = await exchange(host.origin, '/api/recovery', { headers });
  const second = await exchange(host.origin, '/api/recovery', { headers });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(first.body, second.body);
  assert.equal(json(first).sourceVersion, priorVersion);
  for (const [route, input] of [
    ['/api/initialize', { kind: 'sample' }], ['/api/change', {}], ['/api/export', { expectedVersion: priorVersion }],
  ] as const) {
    assert.equal((await post(host.origin, route, headers, input)).status, 503);
  }
  assert.equal(opens.mock.callCount(), 0);
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(readFileSync(held), before);
  assert.equal((await post(host.origin, '/api/quit', headers, {})).status, 202);
  await host.closedPromise;
});

hostTest('untrusted structure allows an authenticated unavailable-recovery session', async (t, fixture) => {
  const path = join(fixture.root, 'glance.sqlite');
  const original = Buffer.alloc(4096, 0x9e);
  writeFileSync(path, original, { flag: 'wx' });
  const host = await fixture.open();
  const headers = await session(host);
  const board = await exchange(host.origin, '/api/board', { headers });
  assert.equal(board.status, 503);
  assert.equal(json(board).recoveryAvailable, false);
  assert.deepEqual(json(await exchange(host.origin, '/api/recovery', { headers })), { ok: true, available: false });
  await host.stop();
  assert.deepEqual(readFileSync(path), original);
});

hostTest('R157 i: start-up on an empty board file left by a first setup gives the not-set-up board, then setup succeeds', async (t, fixture) => {
  const path = join(fixture.root, 'glance.sqlite');
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const host = await fixture.open();
  const headers = await session(host);
  const board = await exchange(host.origin, '/api/board', { headers });
  assert.equal(board.status, 200);
  assert.deepEqual(json(board), { ok: true, initialized: false });
  assert.deepEqual(readdirSync(fixture.root), ['glance.sqlite']);
  assert.equal(readFileSync(path).length, 0);
  const created = await post(host.origin, '/api/initialize', headers, { kind: 'blank', name: 'After a cut-short setup' });
  assert.equal(created.status, 200, created.body.toString('utf8'));
  const after = json(await exchange(host.origin, '/api/board', { headers }));
  assert.equal(after.ok, true);
  assert.equal(after.initialized, true);
  assert.equal(after.snapshot.project.name, 'After a cut-short setup');
});

hostTest('R218 follow-up 1: a board file cut to 0 bytes while the host has it open answers 503 RECOVERY_REQUIRED', async (t, fixture) => {
  const host = await fixture.open();
  const headers = await session(host);
  const created = await post(host.origin, '/api/initialize', headers, { kind: 'blank', name: 'Open board' });
  assert.equal(created.status, 200, created.body.toString('utf8'));
  assert.equal((await exchange(host.origin, '/api/board', { headers })).status, 200);
  truncateSync(join(fixture.root, 'glance.sqlite'), 0);
  const board = await exchange(host.origin, '/api/board', { headers });
  assert.equal(board.status, 503, board.body.toString('utf8'));
  assert.equal(json(board).error.code, 'RECOVERY_REQUIRED');
  await host.stop();
  assert.deepEqual(readdirSync(fixture.root), ['glance.sqlite']);
});
