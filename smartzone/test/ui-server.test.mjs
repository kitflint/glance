// GML-S04 criterion 4: `smartzone --ui` serves the same strip on 127.0.0.1, with a one-use launch code, a session token,
// Host and Origin checks, and the handover request as its only write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { tempState } from './helpers.mjs';
import { ingest } from '../core/ingest.mjs';
import { writeJsonAtomic } from '../core/atomic.mjs';
import { startUi } from '../ui/server.mjs';

const id = 'aaaaaaaa-0000-4000-8000-00000000000a';

async function call(url, { method = 'GET', headers = {}, body } = {}) {
  const r = await fetch(url, { method, headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}

test('the --ui page: one-use launch code, token, origin check and the request write', async (t) => {
  const { dir, env } = tempState(t);
  writeJsonAtomic(dir, 'user.json', { schema: 1, level: 'handover' });
  const project = mkdtempSync(join(tmpdir(), 'smartzone-ui-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  assert.equal(ingest('statusline', {
    session_id: id, cwd: project, model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 1, cache_creation_input_tokens: 250, cache_read_input_tokens: 319748 } },
    prompt_cache: { warm: true, ttl: '1h', expires_at: Math.floor(Date.now() / 1000) + 360, recache_tokens_if_cold: 320000 },
    workspace: { current_dir: project, project_dir: project },
  }, { env }).ok, true);
  const ui = await startUi({ env });
  t.after(() => ui.stop());
  const { origin } = ui;
  const code = new URL(ui.launchUrl).hash.slice('#launch='.length);
  const page = await call(origin + '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /sessions-strip\.css/);
  assert.equal((await call(origin + '/api/sessions')).status, 401);
  assert.equal((await call(origin + '/api/session', { method: 'POST', body: { launchCode: code } })).status, 403, 'no origin');
  const s = await call(origin + '/api/session', { method: 'POST', headers: { Origin: origin }, body: { launchCode: code } });
  assert.equal(s.status, 200);
  assert.equal((await call(origin + '/api/session', { method: 'POST', headers: { Origin: origin }, body: { launchCode: code } })).status, 401, 'used once');
  const auth = { Authorization: 'Bearer ' + s.body.token };
  const view = await call(origin + '/api/sessions', { headers: auth });
  assert.equal(view.body.sessions[0].popup.kind, 'leaving');
  assert.equal(JSON.stringify(view.body).includes(project), false);
  const path = `${origin}/api/sessions/${id}/request`;
  assert.equal((await call(path, { method: 'POST', headers: { ...auth, Origin: origin }, body: { kind: 'clear' } })).status, 400);
  assert.equal(existsSync(join(dir, 'requests')), false);
  const ok = await call(path, { method: 'POST', headers: { ...auth, Origin: origin }, body: { kind: 'handover' } });
  assert.equal(ok.status, 200);
  assert.equal(existsSync(join(dir, 'requests', `${id}.json`)), true);
});
