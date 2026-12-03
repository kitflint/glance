// Replays every stripped GML-S01 fixture, in time order, through the core (S03 criterion 5, contract section 14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ingest } from '../core/ingest.mjs';
import { present } from '../core/format.mjs';
import { loadProfiles } from '../core/profiles.mjs';
import { fixtures, nowOf, tempState } from './helpers.mjs';

// The five /context points measured in GML-S01 (work/s01-lab/points.jsonl), by status-line fixture.
const points = {
  '2026-12-02T05-40-00-823Z-statusline.json': 52367,
  '2026-12-02T05-44-58-094Z-statusline.json': 108571,
  '2026-12-02T05-46-30-135Z-statusline.json': null, // right after /compact: the status line reads all zeros
  '2026-12-02T05-46-59-514Z-statusline.json': 52602,
  '2026-12-02T05-47-59-271Z-statusline.json': 47554,
};

function replay(t) {
  const { dir, env } = tempState(t);
  const seen = [];
  for (const f of fixtures()) seen.push({ f, result: ingest(f.kind, f.input, { env, now: f.receivedAt }) });
  return { dir, env, seen };
}

test('every fixture is accepted, and the five /context points match', (t) => {
  const { seen } = replay(t);
  assert.equal(seen.length, 174);
  for (const { f, result } of seen) assert.equal(result.ok, true, `${f.name}: ${JSON.stringify(result)}`);
  for (const [name, expected] of Object.entries(points)) {
    const { result } = seen.find((s) => s.f.name === name);
    if (expected === null) {
      assert.equal(result.record.tokens, null, 'no reading right after /compact, never 0 and never the old 108,571');
      assert.equal(result.record.state, 'No reading yet');
    } else {
      assert.equal(result.record.tokens.context, expected, name);
      assert.equal(result.record.state, 'Efficient');
    }
  }
});

test('from PostCompact until the next reply there is no reading, and the cache shows Cold with the reason', (t) => {
  const { seen } = replay(t);
  const i = seen.findIndex((s) => s.f.kind === 'PostCompact');
  const next = seen.findIndex((s, n) => n > i && s.f.kind === 'statusline' && s.result.record.tokens);
  assert.ok(next > i + 1);
  for (const s of seen.slice(i, next).filter((s) => !s.result.skipped && s.result.record.sessionId === seen[i].result.record.sessionId)) {
    assert.equal(s.result.record.tokens, null, s.f.name);
    assert.equal(s.result.record.cache.coldReason, 'the context was compacted');
  }
  assert.equal(seen[next].result.record.cache.coldReason, null);
});

test('SessionEnd sets ended, and the session after /clear starts with no reading and nothing carried over', (t) => {
  const { seen } = replay(t);
  const end = seen.find((s) => s.f.kind === 'SessionEnd' && s.f.input.reason === 'clear');
  assert.deepEqual(end.result.record.ended, { at: end.f.receivedAt, reason: 'clear' });
  const start = seen.find((s) => s.f.kind === 'SessionStart' && s.f.input.source === 'clear');
  assert.notEqual(start.result.record.sessionId, end.result.record.sessionId);
  assert.equal(start.result.record.tokens, null);
  assert.equal(start.result.record.cache.lastRequestAt, null);
  assert.equal(start.result.record.state, 'No reading yet');
});

test('a resume that Claude Code says is likely expired shows Cold', (t) => {
  const { seen } = replay(t);
  const resume = seen.find((s) => s.f.kind === 'SessionStart' && s.f.input.prompt_cache_likely_expired === true);
  assert.equal(resume.result.record.cache.coldReason, 'Claude Code says the cache has likely expired');
  const shown = present(resume.result.record, { now: nowOf(resume.f), profiles: loadProfiles() });
  assert.match(shown.text, /Cold/);
});

test('helper events never change the main session, including an empty agent_type', (t) => {
  const { seen } = replay(t);
  const helpers = seen.filter((s) => ['SubagentStart', 'SubagentStop'].includes(s.f.kind) || s.f.input.agent_id);
  assert.ok(helpers.length >= 18);
  assert.ok(helpers.some((s) => s.f.input.agent_type === ''));
  for (const s of helpers) assert.equal(s.result.skipped, 'helper', s.f.name);
});

test('a Stop payload without background_tasks is accepted', (t) => {
  const { env } = tempState(t);
  const stop = fixtures().find((f) => f.kind === 'Stop');
  const { background_tasks, ...input } = stop.input;
  assert.equal(ingest('Stop', input, { env, now: stop.receivedAt }).ok, true);
});

test('no record holds a prompt, reply, tool, summary or path text from the original fixtures', (t) => {
  const { dir } = replay(t);
  const text = readdirSync(join(dir, 'sessions')).map((n) => readFileSync(join(dir, 'sessions', n), 'utf8')).join('\n');
  for (const word of ['hello from the S01 lab', 'analysis', 'tool_input', 'tool_response', 'last_assistant_message', 'compact_summary', 'prompt"', 'Users\\\\USER']) {
    assert.equal(text.includes(word), false, word);
  }
});
