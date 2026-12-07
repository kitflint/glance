// Session-log reading (contract 3.1.1 and 6.4). The logs here are synthetic: GML-S01 kept no session logs, because
// they hold prompt and reply text. Their shape follows the Claude Code 2.1.334 lines seen in GML-S01.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readLog } from '../core/log-reader.mjs';
import { tempState } from './helpers.mjs';

const reply = (at, { input = 2, write = 1000, read = 50000, sidechain = false, h1 = write, m5 = 0 } = {}) => JSON.stringify({
  type: 'assistant', isSidechain: sidechain, timestamp: at,
  message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'SYNTHETIC REPLY TEXT' }],
    usage: { input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 99,
      cache_creation: { ephemeral_1h_input_tokens: h1, ephemeral_5m_input_tokens: m5 } } },
});
const user = (at) => JSON.stringify({ type: 'user', timestamp: at, message: { content: 'SYNTHETIC PROMPT' } });
const boundary = (at) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: at });

function log(t, lines) {
  const { dir } = tempState(t);
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}

test('T is input + cache-write + cache-read of the last main-chain reply; output is not added', (t) => {
  const r = readLog(log(t, [user('2026-12-02T05:00:00Z'), reply('2026-12-02T05:00:05Z', { input: 10, write: 790, read: 117200 })]));
  assert.equal(r.known, true);
  assert.deepEqual(r.tokens, { context: 118000, cacheRead: 117200, cacheWrite: 790, input: 10 });
  assert.equal(r.ttl, '1h');
  assert.equal(r.at, '2026-12-02T05:00:05.000Z');
  assert.equal(JSON.stringify(r).includes('SYNTHETIC'), false);
});

test('a sidechain reply after the main reply is skipped', (t) => {
  const r = readLog(log(t, [reply('2026-12-02T05:00:05Z', { read: 60000 }), reply('2026-12-02T05:00:09Z', { read: 9000, sidechain: true })]));
  assert.equal(r.tokens.cacheRead, 60000);
});

test('a compact boundary after the last reply means no reading', (t) => {
  const r = readLog(log(t, [reply('2026-12-02T05:00:05Z'), boundary('2026-12-02T05:01:00Z')]));
  assert.equal(r.known, false);
  assert.equal(r.reason, 'compacted');
});

test('a reply after the boundary is the reading again', (t) => {
  const r = readLog(log(t, [reply('2026-12-02T05:00:05Z'), boundary('2026-12-02T05:01:00Z'), reply('2026-12-02T05:02:00Z', { read: 40000, write: 12000 })]));
  assert.equal(r.tokens.context, 52002);
});

test('the 5-minute lifetime is read from ephemeral_5m', (t) => {
  const r = readLog(log(t, [reply('2026-12-02T05:00:05Z', { h1: 0, m5: 1000 })]));
  assert.equal(r.ttl, '5m');
});

test('an unparseable line is skipped, and a non-numeric usage is unknown, never zero', (t) => {
  assert.equal(readLog(log(t, [reply('2026-12-02T05:00:05Z'), '{"type":"assistant", broken'])).known, true);
  const bad = JSON.stringify({ type: 'assistant', timestamp: '2026-12-02T05:00:05Z', message: { usage: { input_tokens: null, cache_creation_input_tokens: 1, cache_read_input_tokens: 2 } } });
  const r = readLog(log(t, [bad]));
  assert.equal(r.known, false);
  assert.equal(r.tokens, undefined);
});

test('only the last 4 MB are read, and a partial first line is dropped', (t) => {
  const filler = user('2026-12-02T04:00:00Z').replace('SYNTHETIC PROMPT', 'x'.repeat(5000));
  const early = reply('2026-12-02T04:00:01Z', { read: 11111 });
  const lines = [early, ...Array(1000).fill(filler)]; // about 5 MB, so the early reply is outside the tail
  const r = readLog(log(t, lines));
  assert.equal(r.known, false, 'the early reply is beyond 4 MB');
  const r2 = readLog(log(t, [...lines, reply('2026-12-02T05:00:00Z', { read: 22222 })]));
  assert.equal(r2.tokens.cacheRead, 22222);
});

test('a missing log gives undefined, so the caller keeps its current reading', () => {
  assert.equal(readLog('/no/such/log.jsonl'), undefined);
});

test('R078 review: a zero-usage synthetic line (an API error or interrupt) is skipped, never read as 0K', (t) => {
  const synthetic = JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: '2026-12-02T05:00:09Z',
    message: { model: '<synthetic>', usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } });
  const zero = reply('2026-12-02T05:00:10Z', { input: 0, write: 0, read: 0 });
  const r = readLog(log(t, [reply('2026-12-02T05:00:05Z', { read: 60000 }), synthetic, zero]));
  assert.equal(r.known, true);
  assert.equal(r.tokens.cacheRead, 60000, 'the last real reading');
});

test('R078 review: a compact boundary with a broken timestamp means no reading, and does not throw', (t) => {
  const broken = JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: 'not a date' });
  const r = readLog(log(t, [reply('2026-12-02T05:00:05Z'), broken]));
  assert.equal(r.known, false);
  assert.equal(r.reason, 'compacted');
  assert.equal(r.at, undefined);
});
