// The status line and the session log describe the same requests at slightly different times. The status line's
// expiry is Claude Code's exact figure and must survive a hook that reads the log for the same request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ingest } from '../core/ingest.mjs';
import { tempState } from './helpers.mjs';

const sid = '5a3c9e1d-7b2f-4c8a-9d6e-0f1b2c3d4e5f';
const t0 = Date.parse('2026-12-02T05:44:20Z');
const iso = (ms) => new Date(ms).toISOString();
const reply = (ms, read) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), message: { usage: {
  input_tokens: 10, cache_creation_input_tokens: 790, cache_read_input_tokens: read, cache_creation: { ephemeral_1h_input_tokens: 790 } } } }) + '\n';

function setup(t) {
  const { dir, env } = tempState(t);
  const log = join(dir, 'session.jsonl');
  writeFileSync(log, reply(t0 + 20000, 117200)); // the reply line, 20 s after the request
  const line = (over = {}) => ({
    session_id: sid, cwd: dir, transcript_path: log, version: '2.1.334', model: { id: 'claude-opus-5-5' },
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 10, cache_creation_input_tokens: 790, cache_read_input_tokens: 117200 } },
    prompt_cache: { ttl: '1h', expires_at: (t0 + 3600000) / 1000, warm: true }, ...over,
  });
  return { env, log, line };
}

test("a Stop that reads the log for the same request keeps the status line's exact expiry", (t) => {
  const { env, line } = setup(t);
  ingest('statusline', line(), { env, now: iso(t0 + 25000) });
  const r = ingest('Stop', { session_id: sid }, { env, now: iso(t0 + 26000) }).record;
  assert.equal(r.cache.expiresAt, iso(t0 + 3600000));
  assert.equal(r.cache.exactFrom, 'statusline');
  assert.equal(ingest('statusline', line(), { env, now: iso(t0 + 30000) }).record.cache.expiresAt, iso(t0 + 3600000));
});

test('a log reading of the same request does not clear a Cold reason from a model change', (t) => {
  const { env, line } = setup(t);
  ingest('statusline', line(), { env, now: iso(t0 + 25000) });
  ingest('statusline', line({ model: { id: 'claude-fable-5-2' } }), { env, now: iso(t0 + 28000) });
  const r = ingest('Stop', { session_id: sid }, { env, now: iso(t0 + 29000) }).record;
  assert.equal(r.cache.coldReason, 'the model changed');
});

test('a clearly newer reply in the log is a new request: new tokens and an expiry from the log', (t) => {
  const { env, log, line } = setup(t);
  ingest('statusline', line(), { env, now: iso(t0 + 25000) });
  appendFileSync(log, reply(t0 + 300000, 130000));
  const r = ingest('Stop', { session_id: sid }, { env, now: iso(t0 + 301000) }).record;
  assert.equal(r.tokens.context, 130800);
  assert.equal(r.cache.lastRequestAt, iso(t0 + 300000));
  assert.equal(r.cache.expiresAt, iso(t0 + 300000 + 3600000));
  assert.equal(r.cache.exactFrom, 'log');
});

test('a status line that follows a log-only reading of the same request takes over the expiry', (t) => {
  const { env, log, line } = setup(t);
  ingest('Stop', { session_id: sid, transcript_path: log, cwd: env.SMARTZONE_STATE_DIR }, { env, now: iso(t0 + 21000) });
  const first = ingest('statusline', line(), { env, now: iso(t0 + 22000) }).record;
  assert.equal(first.cache.expiresAt, iso(t0 + 3600000));
  assert.equal(first.cache.exactFrom, 'statusline');
  assert.equal(first.tokens.context, 118000);
});
