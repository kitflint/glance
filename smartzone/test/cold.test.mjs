// GML-S16: Codex cache words, the leaving-soon offer in the status line and meter, the cold-resume hold (10.6) and
// decision C4. Temporary folders only; never the person's settings, a terminal or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { tempState } from './helpers.mjs';
import { handleHook } from '../hooks/handle.mjs';
import { ingest } from '../core/ingest.mjs';
import { writeJsonAtomic } from '../core/atomic.mjs';
import { codexCacheWord, leavingSoonNote, verifiedHandover } from '../core/cold.mjs';
import { meterText } from '../bin/smartzone.mjs';
import { loadProfiles } from '../core/profiles.mjs';
import { coldHold } from '../core/cold.mjs';
import { newRecord } from '../core/record.mjs';

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const base = Date.now();
const iso = (s) => new Date(base + s * 1000).toISOString();
const m7 = /^SmartZone: this session's cache has expired\. Sending now re-caches up to about 200K tokens, about \d+x a normal message\./;

function setup(t, { listed = true } = {}) {
  const { dir, env } = tempState(t);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'smartzone-cold-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeJsonAtomic(dir, 'user.json', { schema: 1, level: 'handover', holdColdResume: listed ? [root] : [] });
  return { dir, root, env: { ...env, CLAUDE_PID: '4242' } };
}
/** A status-line reading at time `at` (seconds from base) whose 5-minute cache expires 300 s later. */
function statusLine(s, at, tokens = 200000) {
  assert.equal(ingest('statusline', {
    session_id: A, cwd: s.root, transcript_path: join(s.root, 'none.jsonl'), model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 10, cache_creation_input_tokens: 250, cache_read_input_tokens: tokens - 252 } },
    prompt_cache: { warm: true, ttl: '5m', expires_at: Math.floor((base + at * 1000) / 1000) + 300, recache_tokens_if_cold: tokens },
    workspace: { current_dir: s.root, project_dir: s.root },
  }, { env: s.env, now: iso(at) }).ok, true);
}
const prompt = (s, at) => handleHook({ session_id: A, cwd: s.root, transcript_path: join(s.root, 'none.jsonl'), hook_event_name: 'UserPromptSubmit', prompt: 'hi' }, { env: s.env, now: iso(at), git: () => [] });

test('Codex gets words, never a minute clock: Likely warm, May be cold, Likely cold', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(codexCacheWord('2026-12-05T11:30:00Z', now), 'Likely warm');
  assert.equal(codexCacheWord('2026-12-05T10:00:00Z', now), 'May be cold');
  assert.equal(codexCacheWord('2026-12-05T07:00:00Z', now), 'Likely cold');
  assert.equal(codexCacheWord(undefined, now), 'Cache: not reported');
});

test('the leaving-soon offer appears in the status line and meter only for a large, Cooling session', (t) => {
  const s = setup(t);
  statusLine(s, 0);
  const record = JSON.parse(readFileSync(join(s.dir, 'sessions', `${A}.json`), 'utf8'));
  const user = { coolingMinutes: 10, largeSessionTokens: 100000 };
  const profiles = loadProfiles(s.dir);
  assert.match(leavingSoonNote(record, { profiles, user, now: base + 60000 }), /^ · Leaving soon: hand over now, about 1× now, up to about \d+× once cold$/);
  assert.equal(leavingSoonNote(record, { profiles, user, now: base + 400000 }), '', 'cold: no offer');
  assert.equal(leavingSoonNote({ ...record, tokens: { context: 50000 } }, { profiles, user, now: base + 60000 }), '', 'small: no offer');
  assert.match(meterText(s.env, base + 60000).text, /Leaving soon: hand over now/);
});

test('the cold hold: once per cold period, only in a listed project, never while warm or small', (t) => {
  const s = setup(t);
  statusLine(s, 0);
  assert.deepEqual(prompt(s, 60), {}, 'warm: passes');
  const held = prompt(s, 400);
  assert.equal(held.decision, 'block');
  assert.match(held.reason, m7);
  assert.match(held.reason, /Press Enter again to send anyway\.$/);
  assert.doesNotMatch(held.reason, /fresh start/, 'no verified handover, no fresh-start figure');
  assert.deepEqual(prompt(s, 420), {}, 'the second submit passes');
  assert.deepEqual(prompt(s, 2000), {}, 'never twice in one cold period');
  statusLine(s, 2100); // a new request, then a new cold period
  assert.equal(prompt(s, 2500).decision, 'block');

  const unlisted = setup(t, { listed: false });
  statusLine(unlisted, 0);
  assert.deepEqual(prompt(unlisted, 400), {}, 'project not listed');
  const small = setup(t);
  statusLine(small, 0, 50000);
  assert.deepEqual(prompt(small, 400), {}, 'small session');
});

test('a verified handover adds the fresh-start saving to M7', (t) => {
  const s = setup(t);
  statusLine(s, 0);
  mkdirSync(join(s.dir, 'guard'), { mode: 0o700 });
  writeJsonAtomic(join(s.dir, 'guard'), `${A}.json`, { schema: 1, rev: 1, sessionId: A, state: 'VERIFIED', verifiedAt: base + 100000, lastTurnAt: base + 50000, handoverId: 'f'.repeat(32) });
  assert.equal(verifiedHandover({ state: 'VERIFIED', verifiedAt: 2, lastTurnAt: 1 }), true);
  const held = prompt(s, 400);
  assert.match(held.reason, /A fresh start from the handover at HANDOVER\.md is about \d+x cheaper\. Press Enter again to send anyway\.$/);
});

test('decision C4: nothing sends a message to keep a cache warm', () => {
  const sources = ['../watcher/watch.mjs', '../watcher/drivers.mjs', '../hooks/handle.mjs', '../core/cold.mjs'].map((p) => readFileSync(new URL(p, import.meta.url), 'utf8'));
  for (const text of sources) assert.doesNotMatch(text, /keep[- ]?(the )?cache[- ]?warm\b(?![^\n]*(never|C4))/i);
  const typed = readFileSync(new URL('../watcher/watch.mjs', import.meta.url), 'utf8').match(/type(Clear|M8|M9)/g) ?? [];
  assert.ok(typed.every((x) => ['typeClear', 'typeM8', 'typeM9'].includes(x)));
});

test('GML-S09: a cold 190K session on Opus 5.6 is held with M7; on a model without a profile it is not', (t) => {
  const s = setup(t);
  const at = (minutes) => new Date(base - minutes * 60000).toISOString();
  // Shaped like the trial's session of 25 December: the status line was seen, and the 1-hour cache ran out.
  const recordFor = (model) => ({
    ...newRecord({ sessionId: A, projectRoot: s.root, transcriptPath: join(s.root, 'none.jsonl'), now: at(130) }), toolVersion: '2.1.354', model, state: 'Getting expensive',
    reading: { known: true, source: 'statusline', reason: null, at: at(130) },
    tokens: { context: 190024, cacheRead: 183682, cacheWrite: 6340, input: 2 },
    limits: { modelWindow: 1000000, autoCompactWindow: 400000, compactBuffer: 33000, compactAt: 367000 },
    cache: { kind: 'exact', ttlSeconds: 3600, lastRequestAt: at(130), expiresAt: at(70), warmReported: false, recacheTokensIfCold: 190024, coldReason: null, exactFrom: 'statusline' },
    events: { lastPromptAt: at(131), lastStopAt: at(129), compactedAt: null, fastMode: false, statusLineAt: at(129) },
  });
  const user = { holdColdResume: [s.root], coolingMinutes: 10, largeSessionTokens: 100000 };
  const ask = (model) => coldHold({ record: recordFor(model), user, mode: 'ask', guard: undefined, profiles: loadProfiles(s.dir), path: 'HANDOVER.md', now: base });
  const words = "SmartZone: this session's cache has expired. Sending now re-caches up to about 190K tokens, about 40x a normal message. Press Enter again to send anyway.";
  assert.deepEqual(ask('claude-opus-5-6'), { hold: true, period: at(70), message: words });
  assert.deepEqual(ask('claude-opus-5-7'), { hold: false, why: 'costs unknown' });
  // The same two records through the hook itself.
  mkdirSync(join(s.dir, 'sessions'), { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(s.dir, 'sessions'), `${A}.json`, recordFor('claude-opus-5-7'));
  assert.deepEqual(prompt(s, 0), {}, 'no profile: the message goes through');
  writeJsonAtomic(join(s.dir, 'sessions'), `${A}.json`, recordFor('claude-opus-5-6'));
  const held = prompt(s, 1);
  assert.equal(held.decision, 'block');
  assert.equal(held.reason, words);
});
