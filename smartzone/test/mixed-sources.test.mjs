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

// R170 A12: an older Claude Code sends status lines without a context_window object. Such a line must not clear a
// reading that came from the session log, or the meter flickers between every status line and every hook.
const replyWithModel = (ms, read) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), message: { model: 'claude-haiku-5-5', usage: {
  input_tokens: 10, cache_creation_input_tokens: 790, cache_read_input_tokens: read, cache_creation: { ephemeral_1h_input_tokens: 790 } } } }) + '\n';
const noWindow = (log, dir) => ({ session_id: sid, cwd: dir, transcript_path: log, version: '2.0.1', model: { id: 'claude-haiku-5-5' } }); // Haiku 5.5: the one model whose profile has a window

test('A12 a status line without context_window keeps the reading a hook took from the session log', (t) => {
  const { dir, env } = tempState(t);
  const log = join(dir, 'session.jsonl');
  writeFileSync(log, replyWithModel(t0 + 20000, 117200));
  const first = ingest('Stop', { session_id: sid, transcript_path: log, cwd: dir }, { env, now: iso(t0 + 21000) }).record;
  assert.equal(first.reading.known, true);
  assert.equal(first.reading.source, 'log');
  assert.equal(first.tokens.context, 118000);
  const r = ingest('statusline', noWindow(log, dir), { env, now: iso(t0 + 22000) }).record;
  assert.deepEqual(r.tokens, first.tokens);
  assert.equal(r.reading.known, true);
  assert.equal(r.reading.source, 'log');
});

test('A12 status lines without context_window and hooks in turn never make the reading unknown', (t) => {
  const { dir, env } = tempState(t);
  const log = join(dir, 'session.jsonl');
  writeFileSync(log, replyWithModel(t0 + 20000, 117200));
  const steps = [
    ['Stop', { session_id: sid, transcript_path: log, cwd: dir }],
    ['statusline', noWindow(log, dir)],
    ['statusline', noWindow(log, dir)],
    ['Stop', { session_id: sid, transcript_path: log, cwd: dir }],
  ];
  steps.forEach(([kind, input], n) => {
    const r = ingest(kind, input, { env, now: iso(t0 + 21000 + n * 1000) }).record;
    assert.equal(r.reading.known, true, `after step ${n + 1} (${kind})`);
    assert.equal(r.tokens?.context, 118000, `after step ${n + 1} (${kind})`);
  });
});

test('A12 with no transcript path a status line without context_window says unknown status-line format (pin)', (t) => {
  const { dir, env } = tempState(t);
  const r = ingest('statusline', { session_id: sid, cwd: dir, version: '2.0.1', model: { id: 'claude-opus-5-5' } }, { env, now: iso(t0 + 22000) }).record;
  assert.equal(r.tokens, null);
  assert.equal(r.reading.known, false);
  assert.equal(r.reading.reason, 'unknown status-line format');
});

test('A12 a status-line reading followed by a line without context_window, with no newer or no readable log, is cleared as today (pin)', (t) => {
  for (const variant of ['older log', 'unreadable log']) {
    const { dir, env } = tempState(t);
    const log = join(dir, 'session.jsonl');
    if (variant === 'older log') writeFileSync(log, replyWithModel(t0 - 600000, 90000)); // ten minutes before the status line's request
    const transcript = variant === 'older log' ? log : join(dir, 'missing.jsonl');
    const known = ingest('statusline', {
      session_id: sid, cwd: dir, transcript_path: transcript, version: '2.1.334', model: { id: 'claude-opus-5-5' },
      context_window: { context_window_size: 1000000, current_usage: { input_tokens: 10, cache_creation_input_tokens: 790, cache_read_input_tokens: 117200 } },
      prompt_cache: { ttl: '1h', expires_at: (t0 + 3600000) / 1000, warm: true },
    }, { env, now: iso(t0 + 25000) }).record;
    assert.equal(known.reading.known, true, variant);
    assert.equal(known.reading.source, 'statusline', variant);
    const r = ingest('statusline', noWindow(transcript, dir), { env, now: iso(t0 + 26000) }).record;
    assert.equal(r.tokens, null, variant);
    assert.equal(r.reading.known, false, variant);
    assert.equal(r.reading.source, 'statusline', variant);
    assert.equal(r.reading.reason, 'unknown status-line format', variant);
  }
});

// R170 A10: a status line that changes the model forgets the stored window, so the new model's own window is used.
// Opus 5.5 is reported with 600,000 here; Haiku 5.5's profile window is 1,000,000 (the one profile with a window).
const usage = { input_tokens: 10, cache_creation_input_tokens: 790, cache_read_input_tokens: 117200 };
const modelLine = (dir, model, size) => ({
  session_id: sid, cwd: dir, version: '2.1.334', model: { id: model },
  context_window: size === undefined ? { current_usage: usage } : { context_window_size: size, current_usage: usage },
  prompt_cache: { ttl: '1h', expires_at: (t0 + 3600000) / 1000, warm: true },
});

test("A10 a model change without a reported window uses the new model's profile window", (t) => {
  const { dir, env } = tempState(t);
  assert.equal(ingest('statusline', modelLine(dir, 'claude-opus-5-5', 600000), { env, now: iso(t0 + 25000) }).record.limits.modelWindow, 600000);
  const r = ingest('statusline', modelLine(dir, 'claude-haiku-5-5'), { env, now: iso(t0 + 26000) }).record;
  assert.equal(r.model, 'claude-haiku-5-5');
  assert.equal(r.reading.known, true);
  assert.equal(r.limits.modelWindow, 1000000);
});

test('A10 the same model again without a reported window keeps its reported window (pin)', (t) => {
  const { dir, env } = tempState(t);
  ingest('statusline', modelLine(dir, 'claude-opus-5-5', 600000), { env, now: iso(t0 + 25000) });
  const r = ingest('statusline', modelLine(dir, 'claude-opus-5-5'), { env, now: iso(t0 + 26000) }).record;
  assert.equal(r.limits.modelWindow, 600000);
});

test("A10 a model change with a reported window uses the reported window (pin)", (t) => {
  const { dir, env } = tempState(t);
  ingest('statusline', modelLine(dir, 'claude-opus-5-5', 600000), { env, now: iso(t0 + 25000) });
  const r = ingest('statusline', modelLine(dir, 'claude-haiku-5-5', 800000), { env, now: iso(t0 + 26000) }).record;
  assert.equal(r.limits.modelWindow, 800000);
});

test('A10 a model change to a model the profiles do not know, with no reported window, has no window (pin)', (t) => {
  const { dir, env } = tempState(t);
  ingest('statusline', modelLine(dir, 'claude-opus-5-5', 600000), { env, now: iso(t0 + 25000) });
  const r = ingest('statusline', modelLine(dir, 'claude-zeta-9-9'), { env, now: iso(t0 + 26000) }).record;
  assert.equal(r.model, 'claude-zeta-9-9');
  assert.equal(r.limits, null);
  assert.equal(r.lines, null);
  assert.equal(r.state, 'No reading yet');
  assert.equal(r.reading.known, false);
  assert.equal(r.reading.reason, 'model window unknown');
  assert.equal(r.tokens.context, 118000);
});

// R170 B17 (Fable c46 decision 8): at ingest TMUX_PANE is the tmux terminal only when it is a pane id, % and digits.
const hookWith = (t, extraEnv) => {
  const { dir, env } = tempState(t);
  return ingest('SessionStart', { session_id: sid, cwd: dir, source: 'startup' }, { env: { ...env, ...extraEnv }, now: iso(t0) }).record;
};

test('B17 a TMUX_PANE that is not %N (main:1) is not recorded as the tmux terminal', (t) => {
  const r = hookWith(t, { TMUX_PANE: 'main:1' });
  assert.notEqual(r.terminal.driver, 'tmux');
  assert.deepEqual(r.terminal, { driver: null, id: null });
});

test('B17 a TMUX_PANE of %3 is recorded as the tmux terminal (pin)', (t) => {
  assert.deepEqual(hookWith(t, { TMUX_PANE: '%3' }).terminal, { driver: 'tmux', id: '%3' });
});

test('B17 HC_TERMINAL_ID pane-7 beside a TMUX_PANE of main:1 is recorded as hc (pin)', (t) => {
  assert.deepEqual(hookWith(t, { HC_TERMINAL_ID: 'pane-7', TMUX_PANE: 'main:1' }).terminal, { driver: 'hc', id: 'pane-7' });
});
