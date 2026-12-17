// GML-S13: the Codex reader. The cleaned GML-S01 sample (six token_count events from the owner's test machine, account fields removed)
// is replayed as a rollout. The session_meta, turn_context and message lines around it are SYNTHETIC, written here to
// check that the reader takes only numbers and names. Temporary folders only; the real ~/.codex is never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { tempState } from './helpers.mjs';
import { readCodex, findRollouts, readingFromLines, codexSessionsFolder } from '../core/codex-reader.mjs';
import { cacheState, cacheLine } from '../core/cache.mjs';
import { sessionsView } from '../ui/view.mjs';

const id = '0199c0de-0000-7000-8000-00000000c0de';
const sample = JSON.parse(readFileSync(new URL('./fixtures/codex/token-count-sample.json', import.meta.url), 'utf8')).records;
const secret = 'PROMPT-TEXT-MUST-NOT-LEAK';

function setup(t) {
  const { dir, env } = tempState(t);
  const home = mkdtempSync(join(tmpdir(), 'smartzone-codex-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const day = join(home, 'sessions', '2026', '11', '25');
  mkdirSync(day, { recursive: true });
  const project = mkdtempSync(join(tmpdir(), 'codex-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  return { dir, env: { ...env, CODEX_HOME: home }, home, day, project };
}
const line = (o) => JSON.stringify(o) + '\n';
function rollout(s, { sessionId = id, records = sample, name } = {}) {
  const path = join(s.day, name ?? `rollout-2026-11-25T22-00-00-${id}.jsonl`);
  writeFileSync(path, line({ timestamp: '2026-11-25T22:00:00.000Z', type: 'session_meta', payload: { id: sessionId, cwd: s.project, cli_version: '0.63.0', instructions: secret } })
    + line({ timestamp: '2026-11-25T22:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.1-codex', cwd: s.project } })
    + line({ timestamp: '2026-11-25T22:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: secret }] } })
    + line({ timestamp: '2026-11-25T22:00:03.000Z', type: 'event_msg', payload: { type: 'token_count', info: null } })
    + records.map(line).join(''));
  return path;
}
const now = Date.parse('2026-11-25T22:30:00Z');
const recordOf = (s) => JSON.parse(readFileSync(join(s.dir, 'sessions', `${id}.json`), 'utf8'));

test('the GML-S01 Codex sample gives T, the window and the model, and no text', (t) => {
  const s = setup(t);
  const path = rollout(s);
  utimesSync(path, now / 1000, now / 1000);
  const r = readCodex({ env: s.env, now });
  assert.deepEqual(r, { ok: true, read: [id] });
  const rec = recordOf(s);
  assert.equal(rec.tool, 'codex');
  assert.equal(rec.model, 'gpt-5.1-codex');
  assert.equal(rec.toolVersion, '0.63.0');
  const last = sample.at(-1).payload.info;
  assert.equal(rec.tokens.context, last.last_token_usage.input_tokens);
  assert.equal(rec.tokens.cacheRead, last.last_token_usage.cached_input_tokens);
  assert.equal(rec.limits.modelWindow, 258400);
  assert.equal(rec.limits.compactAt, 258400);
  assert.equal(rec.cache.kind, 'estimate');
  assert.equal(rec.cache.lastRequestAt, new Date(sample.at(-1).timestamp).toISOString());
  assert.equal(rec.lines.handoverAt.value, Math.floor(0.6 * 258400)); // the 60% rule of thumb on Codex's window
  assert.equal(rec.state, rec.tokens.context >= rec.lines.handoverAt.value ? 'Hand over' : 'Efficient');
  assert.match(rec.reading.reason, /compaction point is not measured/);
  assert.equal(JSON.stringify(rec).includes(secret), false, 'no prompt or instruction text');
  assert.equal(readFileSync(join(s.dir, 'codex-offsets.json'), 'utf8').includes(secret), false);
});

test('the cache line for Codex is a word, never a minute clock', () => {
  const at = '2026-11-25T22:05:20.481Z';
  const t0 = Date.parse(at);
  const word = (ms) => cacheLine(cacheState({ kind: 'estimate', lastRequestAt: at }, t0 + ms));
  assert.equal(word(30 * 60000), 'Likely warm');
  assert.equal(word(2 * 3600000), 'May be cold');
  assert.equal(word(5 * 3600000), 'Likely cold');
  assert.equal(cacheLine(cacheState({ kind: 'estimate', lastRequestAt: null }, t0)), 'Cache: not reported');
});

test('later reads resume from the offset, and a file with no change is not reopened', (t) => {
  const s = setup(t);
  const path = rollout(s, { records: sample.slice(0, 3) });
  utimesSync(path, now / 1000, now / 1000);
  readCodex({ env: s.env, now });
  assert.equal(recordOf(s).tokens.context, sample[2].payload.info.last_token_usage.input_tokens);
  const offsets = JSON.parse(readFileSync(join(s.dir, 'codex-offsets.json'), 'utf8')).files;
  appendFileSync(path, sample.slice(3).map(line).join('') + '{"partial":');
  utimesSync(path, now / 1000, now / 1000);
  readCodex({ env: s.env, now });
  assert.equal(recordOf(s).tokens.context, sample[5].payload.info.last_token_usage.input_tokens);
  const after = JSON.parse(readFileSync(join(s.dir, 'codex-offsets.json'), 'utf8')).files[path];
  assert.ok(after.offset > offsets[path].offset && after.offset < after.size, 'the partial line waits for its end');
  assert.deepEqual(readCodex({ env: s.env, now }).read, [], 'unchanged: not reopened');
});

test('an unknown token_count shape or a mismatched session id is "No reading yet"', (t) => {
  const s = setup(t);
  const bad = structuredClone(sample);
  delete bad.at(-1).payload.info.last_token_usage.cached_input_tokens;
  utimesSync(rollout(s, { records: bad }), now / 1000, now / 1000);
  readCodex({ env: s.env, now });
  assert.equal(recordOf(s).state, 'No reading yet');
  assert.equal(recordOf(s).reading.reason, 'unknown Codex log format');
  assert.equal(recordOf(s).tokens, null, 'never the older figure');

  const m = setup(t);
  utimesSync(rollout(m, { sessionId: '0199c0de-0000-7000-8000-0000000000ff' }), now / 1000, now / 1000);
  readCodex({ env: m.env, now });
  assert.equal(recordOf(m).reading.reason, 'the session id in the log does not match its file name');
  assert.equal(recordOf(m).state, 'No reading yet');
  assert.equal(readingFromLines(['not json', line({ type: 'event_msg', payload: { type: 'agent_message', message: secret } })]).known, false);
});

test('compressed archives and rollouts older than 24 hours are skipped', (t) => {
  const s = setup(t);
  const zst = join(s.day, `rollout-2026-11-25T22-00-00-${id}.jsonl.zst`);
  writeFileSync(zst, 'x');
  const old = rollout(s);
  utimesSync(old, (now - 25 * 3600000) / 1000, (now - 25 * 3600000) / 1000);
  assert.deepEqual(findRollouts(join(s.home, 'sessions'), now), []);
  assert.equal(codexSessionsFolder({ CODEX_HOME: s.home }), join(s.home, 'sessions'));
});

test('the strip shows a Codex tile with its own tool name, a word for the cache and no handover button', (t) => {
  const s = setup(t);
  utimesSync(rollout(s), now / 1000, now / 1000);
  readCodex({ env: s.env, now });
  const tile = sessionsView({ env: s.env, now }).sessions[0];
  assert.equal(tile.tool, 'Codex');
  assert.equal(tile.model, 'gpt-5.1-codex');
  assert.equal(tile.cache.line, 'Likely warm');
  assert.equal(tile.cache.minutesLeft, null);
  assert.equal(tile.canAsk, false);
  assert.equal(tile.popup, null);
});

test('branch review core 6: offsets for 90 rollouts are saved (more than a session record holds)', (t) => {
  const s = setup(t);
  for (let i = 0; i < 90; i++) {
    const sid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const path = rollout(s, { sessionId: sid, name: `rollout-2026-11-25T22-00-00-${sid}.jsonl` });
    utimesSync(path, now / 1000, now / 1000);
  }
  assert.equal(readCodex({ env: s.env, now }).ok, true);
  const offsets = JSON.parse(readFileSync(join(s.dir, 'codex-offsets.json'), 'utf8')).files;
  assert.equal(Object.keys(offsets).length, 90);
  assert.ok(readFileSync(join(s.dir, 'codex-offsets.json')).length > 16 * 1024, 'over the record limit');
});

// Fable c46 decision 2 (c45 finding 2): a Codex model change forgets the stored window, the A10 rule for Codex records.
function modelChange(t, more) {
  const s = setup(t);
  const path = rollout(s); // model gpt-5.1-codex, a known reading with window 258400
  utimesSync(path, now / 1000, now / 1000);
  readCodex({ env: s.env, now });
  assert.equal(recordOf(s).limits.modelWindow, 258400);
  appendFileSync(path, more.map(line).join(''));
  utimesSync(path, now / 1000, now / 1000);
  readCodex({ env: s.env, now });
  return recordOf(s);
}
const turn = (model) => ({ timestamp: '2026-11-25T22:20:00.000Z', type: 'turn_context', payload: { model, cwd: 'x' } });

test('Codex model change without a token count forgets the first model window', (t) => {
  const rec = modelChange(t, [turn('gpt-5.2-codex')]);
  const last = sample.at(-1).payload.info.last_token_usage;
  assert.equal(rec.model, 'gpt-5.2-codex');
  assert.equal(rec.limits, null);
  assert.equal(rec.lines, null);
  assert.equal(rec.state, 'No reading yet');
  assert.deepEqual(rec.reading, { known: false, source: 'codex-log', reason: 'model window unknown', at: new Date(sample.at(-1).timestamp).toISOString() });
  assert.deepEqual(rec.tokens, { context: last.input_tokens, cacheRead: last.cached_input_tokens, cacheWrite: null, input: Math.max(0, last.input_tokens - last.cached_input_tokens) });
});

test('Codex model change: the same model again without a token count keeps its window (pin)', (t) => {
  const rec = modelChange(t, [turn('gpt-5.1-codex')]);
  assert.equal(rec.model, 'gpt-5.1-codex');
  assert.equal(rec.limits.modelWindow, 258400);
  assert.equal(rec.reading.known, true);
});

test('Codex model change with a token count uses the reported window (pin)', (t) => {
  const event = structuredClone(sample.at(-1));
  event.timestamp = '2026-11-25T22:21:00.000Z';
  event.payload.info.model_context_window = 400000;
  const rec = modelChange(t, [turn('gpt-5.2-codex'), event]);
  assert.equal(rec.model, 'gpt-5.2-codex');
  assert.equal(rec.limits.modelWindow, 400000);
  assert.equal(rec.reading.known, true);
});
