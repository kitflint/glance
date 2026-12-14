// GML-S15: the weekly report on SYNTHETIC Claude Code logs in a temporary folder; the real ~/.claude is never read.
// The cold-restart figure is checked by hand against the Opus 5.5 profile (5-minute write 1.25, read 0.05).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { loadProfiles, modelProfile } from '../core/profiles.mjs';
import { stepMultiplier } from '../core/cost.mjs';
import { claudeLogsFolder, reportJson, reportText, weeklyReport } from '../core/report.mjs';

const profiles = loadProfiles(mkdtempSync(join(tmpdir(), 'smartzone-report-state-')));
const now = Date.parse('2026-12-05T12:00:00Z');
const project = process.platform === 'win32' ? 'D:\\Synthetic\\secret-client-app' : '/synthetic/secret-client-app';

function logs(t) {
  const root = mkdtempSync(join(tmpdir(), 'smartzone-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
/** One assistant line. `at` in minutes before `now`. */
const reply = (id, at, { read = 0, write = 0, input = 2, ttl = '5m', model = 'claude-opus-5-5', side = false } = {}) => JSON.stringify({
  type: 'assistant', isSidechain: side, cwd: project, timestamp: new Date(now - at * 60000).toISOString(),
  message: { id, model, role: 'assistant', content: [{ type: 'text', text: 'REPLY-TEXT' }], usage: {
    input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write,
    cache_creation: { ephemeral_5m_input_tokens: ttl === '5m' ? write : 0, ephemeral_1h_input_tokens: ttl === '1h' ? write : 0 },
  } },
});
function session(root, name, lines, ageDays = 0) {
  const dir = join(root, 'D--Synthetic-secret-client-app');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, lines.join('\n') + '\n');
  const t = (now - ageDays * 86400000) / 1000;
  utimesSync(path, t, t);
}

test('a cold restart after a gap is counted and costed against the same message warm; the first request is not', async (t) => {
  const root = logs(t);
  session(root, 'a', [
    reply('m1', 120, { write: 150000 }),                  // the session's first request: a fresh start
    reply('m2', 118, { read: 150000, write: 2000 }),      // warm
    reply('m2', 118, { read: 150000, write: 2000 }),      // the same message written twice: counted once
    reply('m3', 60, { read: 9998, write: 190000 }),       // 58 minutes later, 5-minute cache: a cold restart
    reply('x1', 59, { read: 1, write: 300000, side: true }), // a sidechain: skipped
  ]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.sessions, 1);
  assert.equal(r.total.requests, 3);
  assert.equal(r.total.cold, 1);
  // actual = 1.25·190000 + 0.05·9998 + 2 = 238001.9; warm = 0.05·200000 = 10000; extra = 22.80019 normal messages
  assert.ok(Math.abs(r.total.coldExtra - 22.80019) < 1e-6, String(r.total.coldExtra));
  assert.match(reportText(r), /Cold restarts: 1, costing about 23 normal messages extra/);
  assert.match(reportText(r), /average cold restart cost 24× a normal message/);
});

test('re-reading above the handover line is counted in normal messages at the line', async (t) => {
  const root = logs(t);
  session(root, 'b', [reply('m1', 30, { write: 250000 }), reply('m2', 29, { read: 299998, write: 0 })]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.above, 2, 'both replies are above the 240K line (60% of the assumed 400K window)');
  assert.ok(Math.abs(r.total.aboveExtra - ((250002 - 240000) / 240000 + 60000 / 240000)) < 1e-9);
  assert.equal(r.total.assumedWindow, true);
  assert.match(reportText(r), /assumes the 400K auto-compact window/);
});

test('shareable output has no project names or paths; the local text names the folder only', async (t) => {
  const root = logs(t);
  session(root, 'c', [reply('m1', 30, { write: 1000 }), reply('m2', 10, { read: 100, write: 900 })]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  for (const out of [reportText(r, { share: true }), JSON.stringify(reportJson(r))]) {
    assert.equal(out.includes('secret-client-app'), false);
    assert.equal(out.includes('Synthetic'), false);
    assert.equal(out.includes('REPLY-TEXT'), false);
  }
  assert.match(reportText(r), /^ {2}secret-client-app: 1 session, 1 cold/m);
  assert.equal(reportText(r).includes('Synthetic'), false, 'never the path, only the folder name');
});

test('unknown models are counted but not costed; old logs and empty weeks', async (t) => {
  const root = logs(t);
  session(root, 'd', [reply('m1', 90, { write: 5000, model: 'claude-future-9' }), reply('m2', 10, { read: 10, write: 5000, model: 'claude-future-9' })]);
  session(root, 'old', [reply('o1', 60 * 24 * 10, { write: 5000 })], 10);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.sessions, 1, 'the 10-day-old log is outside the week');
  assert.equal(r.total.cold, 1);
  assert.equal(r.total.coldExtra, 0);
  assert.match(reportText(r), /counted, but not costed/);
  const empty = await weeklyReport({ logsFolder: join(root, 'none'), profiles, now });
  assert.match(reportText(empty), /No session logs in that time\./);
  assert.equal(claudeLogsFolder({ CLAUDE_CONFIG_DIR: root }), join(root, 'projects'));
});

test('R078 review: a zero-usage or synthetic line is not a request, so it can neither make NaN nor hide a cold restart', async (t) => {
  const root = logs(t);
  session(root, 'z', [
    reply('m1', 200, { write: 150000 }),
    reply('z1', 120, { input: 0 }),                        // all-zero usage after an interrupt, real model
    reply('s1', 119, { input: 0, model: '<synthetic>' }),  // an API-error line
    reply('m2', 118.9, { read: 9998, write: 190000 }),     // the real retry: cold after the 82-minute gap
  ]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.requests, 2);
  assert.equal(r.total.cold, 1);
  assert.ok(Number.isFinite(r.total.coldExtra) && r.total.coldExtra > 0, String(r.total.coldExtra));
  assert.doesNotMatch(reportText(r), /NaN|no profile/);
});

test('R170 B3: the average cold restart counts only the restarts that could be priced', async (t) => {
  const root = logs(t);
  session(root, 'p', [
    reply('m1', 200, { write: 150000 }),                                      // the session's first request
    reply('m2', 140, { read: 9998, write: 190000 }),                          // 60 minutes later: cold, priced (as m3 in the first test)
    reply('m3', 80, { read: 10, write: 5000, model: 'claude-future-9' }),     // 60 minutes later: cold, no profile, not priced
  ]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.cold, 2);
  assert.ok(Math.abs(r.total.coldExtra - 22.80019) < 1e-6, String(r.total.coldExtra));
  assert.match(reportText(r), /Cold restarts: 2,/);
  assert.match(reportText(r), /average cold restart cost 24× a normal message/);
});

// GML-S15 (Fable return): the four counting faults left open by review round 7, each with a test that fails on the old code.
const usageLine = (id, at, usage, cwd = project) => JSON.stringify({
  type: 'assistant', isSidechain: false, cwd, timestamp: new Date(now - at * 60000).toISOString(),
  message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'REPLY-TEXT' }], usage },
});
function sessionIn(root, dirName, name, lines) {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.jsonl`), lines.join('\n') + '\n');
}

test('GML-S15: a resumed session copies its history into the new log; each reply is counted once, and the copy still marks the gap', async (t) => {
  const root = logs(t);
  const history = [reply('m1', 120, { write: 150000 }), reply('m2', 118, { read: 150000, write: 2000 })];
  session(root, 'a', history);
  session(root, 'b', [...history, reply('m3', 60, { read: 9998, write: 190000 })]); // resumed 58 minutes later: cold
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.requests, 3, 'm1 and m2 are not counted again');
  assert.equal(r.total.sessions, 2);
  assert.equal(r.total.cold, 1, 'the resume after the gap is still a cold restart');
  assert.ok(Math.abs(r.total.coldExtra - 22.80019) < 1e-6, String(r.total.coldExtra));
});

test('GML-S15: a request that writes to both cache lifetimes prices each part at its own rate', async (t) => {
  const root = logs(t);
  session(root, 'm', [
    reply('m1', 120, { write: 150000 }),
    usageLine('m2', 60, { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 300000,
      cache_creation: { ephemeral_5m_input_tokens: 295000, ephemeral_1h_input_tokens: 5000 } }),
  ]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  const model = modelProfile(profiles, 'claude-opus-5-5');
  const m = stepMultiplier(model.steps, 300002);
  const actual = (model.write['5m'] * 295000 + model.write['1h'] * 5000 + 2) * m;
  const warm = model.read * 300002 * m;
  assert.equal(r.total.cold, 1);
  assert.ok(Math.abs(r.total.coldExtra - (actual - warm) / warm) < 1e-9, `${r.total.coldExtra} vs ${(actual - warm) / warm}`);
});

test('GML-S15: a cold restart on the first request inside the window is counted against the last request before it', async (t) => {
  const root = logs(t);
  session(root, 'w', [
    reply('m0', 8 * 24 * 60, { write: 150000 }),          // 8 days ago: outside the 7-day window
    reply('m1', 6 * 24 * 60, { read: 9998, write: 190000 }), // 6 days ago: a cold restart after two idle days
  ]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.requests, 1, 'the request before the window is not counted');
  assert.equal(r.total.cold, 1);
});

test('GML-S15: two projects with the same folder name are kept apart', async (t) => {
  const root = logs(t);
  const a = process.platform === 'win32' ? 'C:\\Work\\app' : '/work/app';
  const b = process.platform === 'win32' ? 'D:\\Other\\app' : '/other/app';
  sessionIn(root, 'C--Work-app', 's1', [usageLine('m1', 30, { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000 }, a)]);
  sessionIn(root, 'D--Other-app', 's2', [usageLine('m2', 20, { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000 }, b)]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.deepEqual(r.projects.map((p) => p.name).sort(), ['app', 'app (2)']);
  assert.deepEqual(r.projects.map((p) => p.sessions), [1, 1]);
  assert.doesNotMatch(reportText(r), /Work|Other/, 'still the folder name only');
});

test('R170 B6: a log line dated more than 5 minutes after the report is left out and reported; 2 minutes ahead is counted', async (t) => {
  const root = logs(t);
  session(root, 'f', [
    reply('m1', 30, { write: 1000 }),
    reply('m2', -2, { read: 1000, write: 10 }),   // 2 minutes in the future: a small clock difference, counted
    reply('m3', -60, { read: 1010, write: 10 }),  // 1 hour in the future: left out
  ]);
  const r = await weeklyReport({ logsFolder: root, profiles, now });
  assert.equal(r.total.requests, 2, 'm1 and m2 are counted, m3 is not');
  assert.equal(r.futureLeftOut, 1);
  assert.match(reportText(r), /^1 log line dated in the future was left out\.$/m);
  const clean = logs(t);
  session(clean, 'g', [reply('m1', 30, { write: 1000 })]);
  assert.doesNotMatch(reportText(await weeklyReport({ logsFolder: clean, profiles, now })), /dated in the future/);
});
