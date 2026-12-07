// GML-S04: the Sessions strip routes on the Glance host. They use the same loopback, session-authorised API and
// origin checks as the board; the handover request is the strip's only write; no session data enters the board.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { startHost } from '../src/host.ts';
// The SmartZone core is plain JavaScript with no declarations; the test loads it by URL.
const { ingest } = await import(new URL('../smartzone/core/ingest.mjs', import.meta.url).href);
const { writeJsonAtomic } = await import(new URL('../smartzone/core/atomic.mjs', import.meta.url).href);

const sessionId = 'aaaaaaaa-0000-4000-8000-00000000000a';

function call(origin: string, path: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}):
  Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers: Record<string, string> = { ...options.headers };
    if (data !== undefined) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(Buffer.byteLength(data)); }
    const req = request(origin + path, { method: options.method ?? 'GET', headers, agent: false, signal: AbortSignal.timeout(6500) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.once('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* an asset */ }
        resolve({ status: res.statusCode!, body });
      });
    });
    req.once('error', reject);
    req.end(data);
  });
}

async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'glance-sessions-board-')));
  const state = realpathSync.native(mkdtempSync(join(tmpdir(), 'glance-sessions-state-')));
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'glance-sessions-project-')));
  let stop: () => Promise<unknown> | unknown = () => {};
  // Stop the host (which holds the board's database open) before removing the folders.
  t.after(async () => { await stop(); for (const p of [root, state, project]) rmSync(p, { recursive: true, force: true }); });
  const env = { ...process.env, SMARTZONE_STATE_DIR: state };
  writeJsonAtomic(state, 'user.json', { schema: 1, level: 'handover' });
  const result = ingest('statusline', {
    session_id: sessionId, cwd: project, model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 1, cache_creation_input_tokens: 250, cache_read_input_tokens: 319748 } },
    prompt_cache: { warm: true, ttl: '1h', expires_at: Math.floor(Date.now() / 1000) + 3000, recache_tokens_if_cold: 320000 },
    workspace: { current_dir: project, project_dir: project },
  }, { env }) as { ok: boolean };
  assert.equal(result.ok, true);
  const host = await startHost(root, { githubConfig: null, smartzoneEnv: env });
  stop = () => host.stop();
  const code = new URLSearchParams(new URL(host.launchUrl).hash.slice(1)).get('launch')!;
  const session = await call(host.origin, '/api/session', { method: 'POST', headers: { Origin: host.origin }, body: { launchCode: code } });
  const auth = { Authorization: 'Bearer ' + session.body.token };
  return { host, auth, state, project };
}

test('GET /api/sessions needs the session token, and returns tiles without paths', async (t) => {
  const { host, auth, project } = await fixture(t);
  assert.equal((await call(host.origin, '/api/sessions')).status, 401);
  const r = await call(host.origin, '/api/sessions', { headers: auth });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sessions.length, 1);
  assert.equal(r.body.sessions[0].state, 'Hand over');
  assert.equal(JSON.stringify(r.body).includes(project), false);
  assert.equal(JSON.stringify(r.body).includes(project.replace(/\\/g, '\\\\')), false);
  const strip = await call(host.origin, '/sessions-strip.js');
  assert.equal(strip.status, 200);
  assert.match(String(strip.body), /export function mountStrip/);
});

test('POST /api/sessions/<id>/request checks the origin, the body and the session, then writes only the request', async (t) => {
  const { host, auth, state } = await fixture(t);
  const path = `/api/sessions/${sessionId}/request`;
  assert.equal((await call(host.origin, path, { method: 'POST', headers: auth, body: { kind: 'handover' } })).status, 403, 'no origin');
  const headers = { ...auth, Origin: host.origin };
  assert.equal((await call(host.origin, path, { method: 'POST', headers, body: { kind: 'clear' } })).status, 400);
  assert.equal((await call(host.origin, path, { method: 'POST', headers, body: { kind: 'handover', extra: 1 } })).status, 400);
  assert.equal((await call(host.origin, '/api/sessions/../request', { method: 'POST', headers, body: { kind: 'handover' } })).status, 404);
  assert.equal((await call(host.origin, '/api/sessions/bbbbbbbb-0000-4000-8000-00000000000b/request', { method: 'POST', headers, body: { kind: 'handover' } })).status, 404);
  assert.equal((await call(host.origin, path, { method: 'GET', headers })).status, 405);
  assert.equal(existsSync(join(state, 'requests')), false);
  const ok = await call(host.origin, path, { method: 'POST', headers, body: { kind: 'handover' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(existsSync(join(state, 'requests', `${sessionId}.json`)), true);
});

test('a state folder that is not private is refused, and the board never holds session data', async (t) => {
  const { host, auth, state } = await fixture(t);
  const board = await call(host.origin, '/api/board', { headers: auth });
  assert.equal(JSON.stringify(board.body).includes(sessionId), false);
  if (process.platform !== 'win32') {
    const { chmodSync } = await import('node:fs');
    chmodSync(state, 0o755);
    const r = await call(host.origin, '/api/sessions', { headers: auth });
    assert.deepEqual(r.body, { ok: false, message: 'State folder is not private' });
    chmodSync(state, 0o700);
  }
});

test('GML-U10: a session in one of the board\'s folders is marked thisBoard, and no folder path is sent', async (t) => {
  const { host, auth, project } = await fixture(t);
  const headers = { ...auth, Origin: host.origin };
  const init = await call(host.origin, '/api/initialize', { method: 'POST', headers, body: { kind: 'blank', name: 'Linked' } });
  assert.equal(init.status, 200, JSON.stringify(init.body));
  const before = await call(host.origin, '/api/sessions', { headers: auth });
  assert.equal(before.body.sessions[0].thisBoard, false);
  const changed = await call(host.origin, '/api/change', { method: 'POST', headers, body: {
    boardId: init.body.snapshot.boardId, expectedVersion: init.body.version, operation: { type: 'project.edit', fields: { folders: [project] } },
  } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const after = await call(host.origin, '/api/sessions', { headers: auth });
  assert.equal(after.body.sessions[0].thisBoard, true);
  const text = JSON.stringify(after.body);
  assert.equal(text.includes(project) || text.includes(project.replace(/\\/g, '\\\\')), false);
});

test('branch review H5: an unreadable sessions folder gets its own message, not the board one', async (t) => {
  const { host, auth, state } = await fixture(t);
  rmSync(join(state, 'sessions'), { recursive: true, force: true });
  writeFileSync(join(state, 'sessions'), 'not a folder', { mode: 0o600 });
  const r = await call(host.origin, '/api/sessions', { headers: auth });
  assert.equal(r.status, 500);
  assert.equal(r.body.error.code, 'SESSIONS_UNAVAILABLE');
  assert.equal(r.body.error.message, 'The AI sessions could not be read.');
  assert.equal((await call(host.origin, '/api/board', { headers: auth })).status, 200, 'the board still works');
});

test('R078 review: a handover request that cannot be saved gets its own message, not the uncertain board write one', async (t) => {
  const { host, auth, state } = await fixture(t);
  writeFileSync(join(state, 'requests'), 'not a folder', { mode: 0o600 });
  const r = await call(host.origin, `/api/sessions/${sessionId}/request`, { method: 'POST', headers: { ...auth, Origin: host.origin }, body: { kind: 'handover' } });
  assert.equal(r.status, 500);
  assert.equal(r.body.error.code, 'SESSIONS_UNAVAILABLE');
  assert.equal(r.body.error.message, 'The handover request could not be saved.');
  assert.equal((await call(host.origin, '/api/board', { headers: auth })).status, 200, 'the board still works');
});
