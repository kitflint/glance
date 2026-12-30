// GML-S07: the watcher against a scripted fake driver (never a real terminal), the driver helpers, and the guard
// commands. Every 10.4 refusal has a named case, and the happy path types /clear exactly once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { tempState } from './helpers.mjs';
import { readJsonPrivate, writeJsonAtomic } from '../core/atomic.mjs';
import { newRecord } from '../core/record.mjs';
import { newGuard } from '../core/guard.mjs';
import { acquireLock, readGuard, requestLive } from '../core/guard-store.mjs';
import { guardNote } from '../core/format.mjs';
import { startWatcher, watchOnce, watchOnceLocked } from '../watcher/watch.mjs';
import { hcKeys, manualDriver, normaliseInspect, promptLineEmpty, tmuxDriver } from '../watcher/drivers.mjs';
import { doctorText, findSession, guardCommand, nowCommand, statusText } from '../watcher/commands.mjs';

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const hid = '0123456789abcdef0123456789abcdef';
const now = Date.parse('2026-12-05T08:00:00Z');

function world(t, { level = 'auto', allow = true, guard = {}, record = {} } = {}) {
  const { dir, env } = tempState(t);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'smartzone-watch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeJsonAtomic(dir, 'user.json', { schema: 1, level, autoProjects: allow ? [root] : [] });
  mkdirSync(join(dir, 'sessions'), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, 'guard'), { recursive: true, mode: 0o700 });
  const r = { ...newRecord({ sessionId: A, projectRoot: root, now: new Date(now).toISOString() }), ...record };
  r.process = { claudePid: 4242, claudeStartedAt: null, claudePidSeenAt: new Date(now - 60000).toISOString(), ...(record.process ?? {}) };
  r.terminal = record.terminal ?? { driver: 'fake', id: 't1' };
  writeJsonAtomic(join(dir, 'sessions'), `${A}.json`, r);
  writeJsonAtomic(join(dir, 'guard'), `${A}.json`, { ...newGuard(A), state: 'CLEAR_PENDING', handoverId: hid, requestedAt: now - 120000, verifiedAt: now - 60000, blocks: 1, ...guard });
  const typed = [];
  const screen = { inspect: { live: true, pid: 4242, cwd: root, activity: 'idle' }, empty: true, type: true };
  const fake = {
    name: 'fake',
    inspect: () => (screen.inspect ? { ...screen.inspect } : undefined),
    inputEmpty: () => screen.empty,
    typeLine: (id, text) => { typed.push([id, text]); return screen.type; },
  };
  const run = (extra = {}) => watchOnce({ folder: dir, drivers: { fake, manual: manualDriver }, now, platform: 'linux', startTimeOf: () => ({ key: 'st1', at: now - 120000 }), ...extra });
  return { dir, env, root, typed, screen, run };
}

test('all conditions hold: /clear is typed exactly once, after clearSentAt is written', (t) => {
  const w = world(t);
  assert.deepEqual(w.run(), [{ sessionId: A, decision: 'typed /clear' }]);
  assert.deepEqual(w.typed, [['t1', '/clear']]);
  const g = readGuard(w.dir, A);
  assert.equal(g.state, 'CLEAR_SENT'); assert.equal(g.clearSentAt, now);
  w.run();
  assert.equal(w.typed.length, 1, 'never typed twice for one handover');
});

test('each 10.4 refusal types nothing and names its reason', (t) => {
  const cases = [
    ['inherited terminal id: another process in the foreground', (w) => { w.screen.inspect.pid = 999; }, 'another process is in the foreground'],
    ['a child process such as an editor', (w) => { w.screen.inspect.pid = 4243; }, 'another process is in the foreground'],
    ['terminal in another folder', (w) => { w.screen.inspect.cwd = tmpdir(); }, 'terminal is in another folder'],
    ['terminal not live', (w) => { w.screen.inspect.live = false; }, 'terminal not live'],
    ['terminal working', (w) => { w.screen.inspect.activity = 'working'; }, 'terminal is not idle'],
    ['a draft in the input line', (w) => { w.screen.empty = false; }, 'a draft is in the input line'],
    ['input line unreadable', (w) => { w.screen.empty = undefined; }, 'input line unreadable'],
    ['driver refused or unreadable', (w) => { w.screen.inspect = undefined; }, 'driver refused or unreadable'],
  ];
  for (const [name, change, reason] of cases) {
    const w = world(t);
    change(w);
    const log = w.run();
    assert.equal(w.typed.length, 0, name);
    assert.equal(log[0].reason, reason, name);
    assert.equal(readGuard(w.dir, A).state, 'CLEAR_PENDING', `${name}: guard unchanged`);
  }
});

test('refusals from the session and settings: no ids, changed start time, usage limit, pause, stale verification', (t) => {
  const noId = world(t, { record: { terminal: { driver: null, id: null } } });
  assert.equal(noId.run()[0].decision, 'manual'); assert.equal(noId.typed.length, 0);
  const restarted = world(t);
  mkdirSync(join(restarted.dir, 'starts'), { mode: 0o700 });
  writeJsonAtomic(join(restarted.dir, 'starts'), `${A}.json`, { schema: 1, pid: 4242, key: 'st0', startedAt: new Date(now - 300000).toISOString(), seenAt: new Date(now - 60000).toISOString() });
  assert.equal(restarted.run()[0].reason, 'a different process now has this pid');
  const limit = world(t, { record: { planLimits: { sevenDayPct: 100 } } });
  assert.equal(limit.run()[0].reason, 'usage limit reached');
  const paused = world(t, { guard: { state: 'PAUSED', pausedFrom: 'CLEAR_PENDING', pauseReason: 'person' } });
  assert.deepEqual(paused.run(), []); assert.equal(paused.typed.length, 0);
  const stale = world(t, { guard: { verifiedAt: now - 16 * 60000 } });
  assert.equal(stale.run()[0].reason, 'guard did not allow it'); assert.equal(stale.typed.length, 0);
  const turned = world(t, { guard: { lastTurnAt: now - 30000 } });
  assert.equal(turned.run()[0].reason, 'guard did not allow it');
});

test('auto is needed: an ask-only project, Handover level and Windows before the F1 fix stay manual', (t) => {
  const notAllowed = world(t, { allow: false });
  assert.deepEqual(notAllowed.run(), [{ sessionId: A, decision: 'manual', reason: 'mode ask' }]);
  const handover = world(t, { level: 'handover' });
  assert.equal(handover.run()[0].decision, 'manual');
  const windows = world(t);
  assert.equal(windows.run({ platform: 'win32' })[0].decision, 'manual');
  assert.equal(windows.typed.length, 0);
  const projectAsk = world(t);
  mkdirSync(join(projectAsk.root, '.kitflint'));
  writeFileSync(join(projectAsk.root, '.kitflint', 'smartzone.json'), JSON.stringify({ schema: 1, mode: 'ask' }));
  assert.equal(projectAsk.run()[0].decision, 'manual');
});

test('a driver that refuses to type leaves CLEAR_SENT, and row 13 then fails it without typing again', (t) => {
  const w = world(t);
  w.screen.type = false;
  assert.deepEqual(w.run(), [{ sessionId: A, decision: 'refused /clear', reason: 'driver refused; falling back to manual' }]);
  w.run({ now: now + 61000 });
  assert.equal(readGuard(w.dir, A).failedReason, 'clear not confirmed');
  assert.equal(w.typed.length, 1);
});

test('a dry run types nothing and changes nothing', (t) => {
  const w = world(t);
  assert.deepEqual(w.run({ dryRun: true }), [{ sessionId: A, decision: 'would type /clear' }]);
  assert.equal(w.typed.length, 0);
  assert.equal(readGuard(w.dir, A).state, 'CLEAR_PENDING');
});

test('GML-S11 m3: the start time is proven at first sight, kept outside the record, and a reused pid is refused', (t) => {
  // A process that started after a hook first saw the pid is not the session's Claude Code: refused, nothing recorded.
  const reused = world(t);
  assert.equal(reused.run({ startTimeOf: () => ({ key: 'st9', at: now - 30000 }) })[0].reason, 'a different process now has this pid');
  assert.equal(existsSync(join(reused.dir, 'starts', `${A}.json`)), false);
  assert.equal(reused.typed.length, 0);
  // A record with no time for when the pid was seen cannot prove the process: refused.
  const unprovable = world(t, { record: { process: { claudePid: 4242, claudePidSeenAt: null } } });
  assert.equal(unprovable.run()[0].reason, 'process start time not provable');
  // A provable first sight is recorded in starts/, by the watcher only; the record keeps no start time.
  const w = world(t, { guard: { state: 'RESUMED', clearedAt: now - 60000, newSessionId: A, clearSentAt: now - 70000 } });
  w.run();
  assert.equal(readJsonPrivate(join(w.dir, 'starts', `${A}.json`)).key, 'st1');
  assert.equal(readJsonPrivate(join(w.dir, 'sessions', `${A}.json`)).process.claudeStartedAt, null);
  // A hook rewriting the record does not lose it; a later pass with another key is refused.
  const record = readJsonPrivate(join(w.dir, 'sessions', `${A}.json`));
  writeJsonAtomic(join(w.dir, 'sessions'), `${A}.json`, { ...record, updatedAt: new Date(now + 1000).toISOString() });
  writeJsonAtomic(join(w.dir, 'guard'), `${A}.json`, { ...newGuard(A), state: 'CLEAR_PENDING', handoverId: hid, requestedAt: now - 120000, verifiedAt: now - 60000, blocks: 1 });
  assert.equal(w.run({ startTimeOf: () => ({ key: 'st2', at: now - 120000 }) })[0].reason, 'a different process now has this pid');
  // A dry run records nothing.
  const dry = world(t);
  dry.run({ dryRun: true });
  assert.equal(existsSync(join(dry.dir, 'starts')), false);
});

test('second review m6: a session resumed under the same pid is proven again from the new stamp', (t) => {
  const old = { schema: 1, pid: 4242, key: 'st0', startedAt: new Date(now - 900000).toISOString(), seenAt: new Date(now - 800000).toISOString() };
  // A newer stamp (a SessionStart under the same pid) and a process that started before it: proven again, and typed.
  const w = world(t);
  mkdirSync(join(w.dir, 'starts'), { mode: 0o700 });
  writeJsonAtomic(join(w.dir, 'starts'), `${A}.json`, old);
  assert.deepEqual(w.run(), [{ sessionId: A, decision: 'typed /clear' }]);
  const now1 = readJsonPrivate(join(w.dir, 'starts', `${A}.json`));
  assert.equal(now1.key, 'st1'); assert.equal(now1.seenAt, new Date(now - 60000).toISOString());
  // A newer stamp but a process that started after it: a reused pid, refused, and the file is kept.
  const late = world(t);
  mkdirSync(join(late.dir, 'starts'), { mode: 0o700 });
  writeJsonAtomic(join(late.dir, 'starts'), `${A}.json`, old);
  assert.equal(late.run({ startTimeOf: () => ({ key: 'st9', at: now - 30000 }) })[0].reason, 'a different process now has this pid');
  assert.equal(readJsonPrivate(join(late.dir, 'starts', `${A}.json`)).key, 'st0');
  // No new stamp since the proof: a new key is refused, as before.
  const same = world(t);
  mkdirSync(join(same.dir, 'starts'), { mode: 0o700 });
  writeJsonAtomic(join(same.dir, 'starts'), `${A}.json`, { ...old, seenAt: new Date(now - 60000).toISOString() });
  assert.equal(same.run()[0].reason, 'a different process now has this pid');
});

test('GML-S11 m3: watch --once does nothing while another watcher holds the lock', (t) => {
  const w = world(t);
  const release = acquireLock(w.dir, 'watcher.lock');
  t.after(() => release?.());
  assert.equal(watchOnceLocked({ folder: w.dir, drivers: {}, now, platform: 'linux', startTimeOf: () => ({ key: 'st1', at: now - 120000 }) }), undefined);
  assert.equal(w.typed.length, 0);
  release(); 
  assert.ok(Array.isArray(watchOnceLocked({ folder: w.dir, drivers: {}, now, platform: 'linux', startTimeOf: () => ({ key: 'st1', at: now - 120000 }) })));
});

test('second review m8: watchOnceLocked releases the lock when the pass throws', (t) => {
  const w = world(t);
  const throwing = { fake: { name: 'fake', inspect: () => { throw new Error('driver failed'); } }, manual: manualDriver };
  assert.throws(() => watchOnceLocked({ folder: w.dir, drivers: throwing, now, platform: 'linux', startTimeOf: () => ({ key: 'st1', at: now - 120000 }) }), /driver failed/);
  const again = acquireLock(w.dir, 'watcher.lock');
  assert.equal(typeof again, 'function', 'the lock was released');
  again();
});

test('branch review C6: watch --dry-run agrees with a real pass on the guard checks, and writes nothing', (t) => {
  const ready = world(t);
  assert.deepEqual(ready.run({ dryRun: true }), [{ sessionId: A, decision: 'would type /clear' }]);
  for (const guard of [{ verifiedAt: now - 16 * 60000 }, { lastTurnAt: now - 30000 }, { clearTypedFor: hid }]) {
    const w = world(t, { guard });
    assert.deepEqual(w.run({ dryRun: true }), [{ sessionId: A, decision: 'would not type', reason: 'guard did not allow it' }], JSON.stringify(guard));
    assert.equal(readGuard(w.dir, A).state, 'CLEAR_PENDING', 'nothing written');
    assert.equal(w.typed.length, 0);
  }
});

test('M8 is typed once into the new session after a 3-minute stall', (t) => {
  const w = world(t, { guard: { state: 'RESUMED', clearedAt: now - 181000, newSessionId: B, clearSentAt: now - 190000 } });
  const r = { ...newRecord({ sessionId: B, projectRoot: w.root, now: new Date(now).toISOString() }), process: { claudePid: 4242, claudeStartedAt: null, claudePidSeenAt: new Date(now - 60000).toISOString() }, terminal: { driver: 'fake', id: 't1' } };
  writeJsonAtomic(join(w.dir, 'sessions'), `${B}.json`, r);
  assert.deepEqual(w.run(), [{ sessionId: A, decision: 'typed M8' }]);
  assert.deepEqual(w.typed, [['t1', 'Continue from the handover.']]);
  w.run({ now: now + 10000 });
  assert.equal(w.typed.length, 1);
});

test('a second watcher exits while the first holds watcher.lock', (t) => {
  const w = world(t);
  const stop = startWatcher(w.dir, { drivers: {} }, { intervalMs: 60000 });
  assert.ok(stop);
  assert.equal(startWatcher(w.dir, { drivers: {} }), undefined);
  stop();
  const again = acquireLock(w.dir, 'watcher.lock');
  assert.ok(again, 'released on stop'); again();
});

test('driver helpers: hc keys, defensive parsing and the empty-prompt check', () => {
  assert.deepEqual(hcKeys('/clear'), ['/', 'c', 'l', 'e', 'a', 'r', 'enter']);
  assert.deepEqual(hcKeys('a b'), ['a', 'space', 'b', 'enter']);
  assert.deepEqual(normaliseInspect({ pid: 12, cwd: '/p', state: 'Idle' }), { live: true, pid: 12, cwd: '/p', activity: 'idle' });
  assert.deepEqual(normaliseInspect({ foreground: { pid: 7, cwd: '/q' }, status: 'done' }), { live: true, pid: 7, cwd: '/q', activity: 'done' });
  assert.equal(normaliseInspect({ name: 'x' }), undefined, 'unknown format: unreadable, so a refusal');
  assert.equal(normaliseInspect({ pid: 1, cwd: '/p', state: 'idle', dead: true }).live, false);
  assert.equal(promptLineEmpty('Claude\n\n> \n'), true);
  assert.equal(promptLineEmpty('│ > │'), true);
  assert.equal(promptLineEmpty('> half a sentence'), false);
  assert.equal(promptLineEmpty(''), undefined);
  assert.equal(manualDriver.typeLine('t1', '/clear'), false);
});

// R170 A13 (Fable c49 decision 3): `run` is a recording stand-in, so no tmux is started and these run on Windows too.
function recordingTmux(answer) {
  const calls = [];
  const run = (program, args) => { calls.push([program, args]); return answer; };
  return { calls, driver: tmuxDriver('tmux-not-here-a13', { run }) };
}

test('A13 a: the tmux driver types the text and its Enter in one tmux call', () => {
  const { calls, driver } = recordingTmux('');
  assert.equal(driver.typeLine('%3', '/clear'), true);
  assert.deepEqual(calls, [['tmux-not-here-a13', ['send-keys', '-t', '%3', '-l', '/clear', ';', 'send-keys', '-t', '%3', 'Enter']]]);
});

test('A13 b: the tmux driver refuses a text tmux would read differently', () => {
  const { calls, driver } = recordingTmux('');
  for (const text of ['', 'x;', '-x', 7]) assert.equal(driver.typeLine('%3', text), false, JSON.stringify(text));
  assert.deepEqual(calls, []);
});

test('A13 c: a failed tmux call is a refusal', () => {
  const { calls, driver } = recordingTmux(undefined);
  assert.equal(driver.typeLine('%3', '/clear'), false);
  assert.equal(calls.length, 1);
});

test('commands: status, pause and resume, skip, now, dry runs and session names', (t) => {
  const w = world(t, { level: 'handover' });
  assert.match(statusText(w.dir), new RegExp(`^${A.slice(0, 8)}  smartzone-watch-\\w+  CLEAR_PENDING  handover ${hid.slice(0, 8)}$`));
  assert.equal(findSession(w.dir, 'aaaa').ok, false, 'a prefix needs 8 characters');
  assert.equal(findSession(w.dir, A.slice(0, 8)).sessionId, A);
  assert.match(guardCommand(w.dir, 'pause', A.slice(0, 8), { dryRun: true }).message, /^Dry run/);
  assert.equal(readGuard(w.dir, A).state, 'CLEAR_PENDING');
  assert.match(guardCommand(w.dir, 'pause', A.slice(0, 8)).message, /CLEAR_PENDING -> PAUSED$/);
  assert.match(statusText(w.dir), /PAUSED \(was CLEAR_PENDING\)/);
  assert.match(guardCommand(w.dir, 'resume', A.slice(0, 8)).message, /PAUSED -> CLEAR_PENDING$/);
  writeJsonAtomic(join(w.dir, 'guard'), 'not-a-session.json', {}); // ignored by every command: not a session id
  mkdirSync(join(w.dir, 'claims'), { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(w.dir, 'claims'), `${hid}.pending`, { sessionId: A });
  assert.match(guardCommand(w.dir, 'skip', A.slice(0, 8)).message, /CLEAR_PENDING -> ARMED$/);
  assert.equal(existsSync(join(w.dir, 'claims', `${hid}.pending`)), false, 'skip withdraws the claim');
  assert.match(nowCommand(w.dir, A.slice(0, 8), { dryRun: true }).message, /^Dry run/);
  assert.equal(requestLive(w.dir, A, Date.now()), false);
  nowCommand(w.dir, A.slice(0, 8));
  assert.equal(requestLive(w.dir, A, Date.now()), true);
  const read = world(t, { level: 'read' });
  assert.match(guardCommand(read.dir, 'pause', A.slice(0, 8)).message, /guard is off/);
});

test('doctor reports in plain words, and the status line shows the manual instruction', (t) => {
  const w = world(t, { level: 'handover' });
  mkdirSync(join(w.root, '.kitflint'));
  writeFileSync(join(w.root, '.kitflint', 'smartzone.json'), JSON.stringify({ schema: 1, mode: 'auto', colour: 'red' }));
  const text = doctorText(w.env, { platform: 'linux' });
  assert.match(text, /^State folder: private\.\nLevel: handover\./);
  assert.match(text, /no status line has run yet/);
  assert.match(text, /unknown field "colour"/);
  assert.match(text, /mode "auto" is ignored in a project file/);
  assert.match(doctorText({ ...w.env, SMARTZONE_STATE_DIR: join(w.root, 'missing') }), /^State folder is not private/);
  const g = { ...newGuard(A), state: 'CLEAR_PENDING' };
  assert.equal(guardNote(g, 'handover'), ' · handover saved: type /clear');
  assert.equal(guardNote(g, 'auto'), ' · handover saved: type /clear', 'Auto says it too (branch review C1)');
  assert.equal(guardNote({ ...g, state: 'FAILED', failedReason: 'clear not confirmed' }), ' · handover failed: clear not confirmed');
  assert.equal(guardNote({ ...g, state: 'FAILED', failedReason: 'anything else' }), '');
  assert.equal(guardNote(undefined), '');
  // GML-S09 repair d: the guard-off words come before every other note, at level handover or auto only.
  const lost = ' · guard off: the handover file does not start with "handover-id:"';
  for (const level of ['handover', 'auto']) {
    assert.equal(guardNote(g, level, { firstLine: true, reason: 'x' }), lost);
    assert.equal(guardNote(undefined, level, { firstLine: true, reason: 'x' }), lost);
    assert.equal(guardNote(g, level, { firstLine: false, reason: 'C:\\secret' }), ' · guard off: handover path refused', 'no path in it');
  }
  assert.equal(guardNote(g, 'read', { firstLine: true, reason: 'x' }), ' · handover saved: type /clear');
  writeFileSync(join(w.root, 'HANDOVER.md'), '# My own notes\n');
  assert.match(doctorText(w.env, { platform: 'linux' }), /: the guard is off for this project because the handover path was refused \(the handover path holds another file\)\./);
});

test('doctor prints a plain Claude Code version as it is and an unusual one as unrecognised (R170 A16)', (t) => {
  const w = world(t, { level: 'handover', record: { toolVersion: '9.9.9-test' } });
  const odd = { ...newRecord({ sessionId: B, projectRoot: w.root, now: new Date(now).toISOString() }), toolVersion: '1.0\u001b[31mred\nfake line' };
  writeJsonAtomic(join(w.dir, 'sessions'), `${B}.json`, odd);
  const text = doctorText(w.env, { platform: 'linux' });
  assert.ok(text.split('\n').some((line) => line.startsWith('Claude Code 9.9.9-test: compaction point last checked on')), text);
  assert.ok(text.includes('Claude Code (an unrecognised version)'), text);
  assert.equal(text.includes('\u001b'), false);
  assert.equal(text.includes('fake line'), false);
});

test("GML-S09: doctor's compaction-point line uses Claude Code's records only, never Codex's version", (t) => {
  const line = /compaction point last checked on/;
  const w = world(t, { level: 'handover', record: { toolVersion: '2.1.354' } });
  const codex = { ...newRecord({ sessionId: B, projectRoot: w.root, now: new Date(now).toISOString() }), tool: 'codex', toolVersion: '0.153.0' };
  writeJsonAtomic(join(w.dir, 'sessions'), `${B}.json`, codex);
  const both = doctorText(w.env, { platform: 'linux' }).split('\n');
  assert.deepEqual(both.filter((l) => line.test(l)), ['Claude Code 2.1.354: compaction point last checked on 2.1.334, 2.1.358.']);
  assert.equal(both.some((l) => l.includes('0.153.0')), false);

  const only = world(t, { level: 'handover', record: { tool: 'codex', toolVersion: '0.153.0' } });
  assert.doesNotMatch(doctorText(only.env, { platform: 'linux' }), line, 'only Codex records: no line');
  const tested = world(t, { level: 'handover', record: { toolVersion: '2.1.334' } });
  assert.doesNotMatch(doctorText(tested.env, { platform: 'linux' }), line, 'a tested version: no line');
});

test('the Linux start time comes from /proc and stays the same for one process', { skip: process.platform !== 'linux' }, async () => {
  const { osStartTime } = await import('../watcher/watch.mjs');
  const first = osStartTime(process.pid, 'linux');
  assert.match(first.key, /^proc:\d+$/);
  assert.deepEqual(osStartTime(process.pid, 'linux'), first);
  assert.ok(first.at <= Date.now() && first.at > Date.now() - 24 * 3600000, 'a real time: this process started within the last day');
  assert.equal(osStartTime(2 ** 30, 'linux'), undefined);
});

test('R078 review: pausing the new session after a clear stops the resume line M8 too', (t) => {
  const w = world(t, { guard: { state: 'RESUMED', clearedAt: now - 181000, newSessionId: B, clearSentAt: now - 190000 } });
  const r = { ...newRecord({ sessionId: B, projectRoot: w.root, now: new Date(now).toISOString() }), process: { claudePid: 4242, claudeStartedAt: null, claudePidSeenAt: new Date(now - 60000).toISOString() }, terminal: { driver: 'fake', id: 't1' } };
  writeJsonAtomic(join(w.dir, 'sessions'), `${B}.json`, r);
  // The person pauses by project name, which finds the live new session B, not the ended old one.
  writeJsonAtomic(join(w.dir, 'guard'), `${B}.json`, { ...newGuard(B), state: 'PAUSED', pausedFrom: 'ARMED' });
  assert.deepEqual(w.run(), [{ sessionId: A, decision: 'refused M8', reason: 'paused' }]);
  assert.equal(w.typed.length, 0, 'nothing typed');
});

test('R078 review: a guard command that changes nothing says so and fails', (t) => {
  const w = world(t, { guard: { state: 'ARMED', handoverId: undefined } });
  const r = guardCommand(w.dir, 'resume', A, { now });
  assert.equal(r.ok, false);
  assert.match(r.message, /nothing to do/i);
  assert.equal(guardCommand(w.dir, 'pause', A, { now }).ok, true, 'a real change still works');
});

test('R078 review: a full five-hour usage limit also stops typing', (t) => {
  const limit = world(t, { record: { planLimits: { fiveHourPct: 100 } } });
  assert.equal(limit.run()[0].reason, 'usage limit reached');
  assert.equal(limit.typed.length, 0);
});

test('R078 review: M8 goes to the new session own process and pane, never to the old one', (t) => {
  const w = world(t, { guard: { state: 'RESUMED', clearedAt: now - 181000, newSessionId: B, clearSentAt: now - 190000 } });
  const r = { ...newRecord({ sessionId: B, projectRoot: w.root, now: new Date(now).toISOString() }), process: { claudePid: 5151, claudeStartedAt: null, claudePidSeenAt: new Date(now - 60000).toISOString() }, terminal: { driver: 'fake', id: 't2' } };
  writeJsonAtomic(join(w.dir, 'sessions'), `${B}.json`, r);
  w.screen.inspect = { ...w.screen.inspect, pid: 4242 }; // the old session's process is in front
  // The driver check fails, so the mode is ask and the table offers no M8 at all.
  assert.equal(w.run().some((e) => e.decision === 'typed M8'), false);
  assert.deepEqual(w.typed, []);
  w.screen.inspect = { ...w.screen.inspect, pid: 5151 };
  assert.deepEqual(w.run(), [{ sessionId: A, decision: 'typed M8' }]);
  assert.deepEqual(w.typed, [['t2', 'Continue from the handover.']]);
});

test('R078 review: the guard says CLEAR_SENT for this handover before /clear is typed', (t) => {
  const w = world(t);
  const seen = [];
  const fake = {
    name: 'fake',
    inspect: () => ({ ...w.screen.inspect }),
    inputEmpty: () => true,
    typeLine: (id, text) => { const g = readGuard(w.dir, A); seen.push([text, g.state, g.clearTypedFor]); return true; },
  };
  assert.deepEqual(w.run({ drivers: { fake, manual: manualDriver } }), [{ sessionId: A, decision: 'typed /clear' }]);
  assert.deepEqual(seen, [['/clear', 'CLEAR_SENT', hid]]);
});

// A RESUMED guard for A whose new session B is in the same pane (as the M8 tests above), stalled for over 3 minutes.
function resumedWorld(t, recordB = {}, recordA = {}) {
  const w = world(t, { guard: { state: 'RESUMED', clearedAt: now - 181000, newSessionId: B, clearSentAt: now - 190000 }, record: recordA });
  const r = { ...newRecord({ sessionId: B, projectRoot: w.root, now: new Date(now).toISOString() }), process: { claudePid: 4242, claudeStartedAt: null, claudePidSeenAt: new Date(now - 60000).toISOString() }, terminal: { driver: 'fake', id: 't1' }, ...recordB };
  writeJsonAtomic(join(w.dir, 'sessions'), `${B}.json`, r);
  return w;
}

test('R170 B13: an unreadable process start time is a refusal, and nothing is typed or recorded', (t) => {
  for (const [name, started] of [['no start time', undefined], ['a key with no time', { key: 'x' }], ['a time that is not a number', { at: NaN, key: 'x' }]]) {
    const w = world(t);
    const log = w.run({ startTimeOf: () => started });
    assert.deepEqual(log, [{ sessionId: A, decision: 'manual', reason: 'process start time unreadable' }], name);
    assert.equal(w.typed.length, 0, name);
    assert.equal(existsSync(join(w.dir, 'starts', `${A}.json`)), false, `${name}: no start file`);
    assert.equal(readGuard(w.dir, A).state, 'CLEAR_PENDING', `${name}: guard unchanged`);
  }
});

test('R170 B14: with no start file, a process that started up to 2 s after its pid was seen is accepted, 1 ms more is not', (t) => {
  const seen = now - 60000; // world()'s process.claudePidSeenAt
  const edge = world(t);
  assert.deepEqual(edge.run({ startTimeOf: () => ({ key: 'st-edge', at: seen + 2000 }) }), [{ sessionId: A, decision: 'typed /clear' }]);
  assert.deepEqual(edge.typed, [['t1', '/clear']]);
  const kept = readJsonPrivate(join(edge.dir, 'starts', `${A}.json`));
  assert.equal(kept.key, 'st-edge'); assert.equal(kept.startedAt, new Date(seen + 2000).toISOString()); assert.equal(kept.seenAt, new Date(seen).toISOString());
  const over = world(t);
  assert.deepEqual(over.run({ startTimeOf: () => ({ key: 'st-over', at: seen + 2001 }) }), [{ sessionId: A, decision: 'manual', reason: 'a different process now has this pid' }]);
  assert.equal(over.typed.length, 0);
  assert.equal(existsSync(join(over.dir, 'starts', `${A}.json`)), false, 'no start file');
});

test('R170 B9: M8 after a resume waits for an empty input line, an idle terminal and no usage limit', (t) => {
  const cases = [
    ['a draft in the input line', (w) => { w.screen.empty = false; }, {}, 'a draft is in the input line'],
    ['a busy terminal', (w) => { w.screen.inspect.activity = 'working'; }, {}, 'terminal is not idle'],
    ['the new session at its five-hour limit', () => {}, { planLimits: { fiveHourPct: 100 } }, 'usage limit reached'],
    ['the new session at its seven-day limit', () => {}, { planLimits: { sevenDayPct: 100 } }, 'usage limit reached'],
  ];
  for (const [name, change, recordB, reason] of cases) {
    const w = resumedWorld(t, recordB);
    change(w);
    assert.deepEqual(w.run(), [{ sessionId: A, decision: 'refused M8', reason }], name);
    assert.equal(w.typed.length, 0, `${name}: nothing typed`);
  }
  // The same world with nothing in the way types M8, so each case above was refused for its own reason.
  const ready = resumedWorld(t);
  assert.deepEqual(ready.run(), [{ sessionId: A, decision: 'typed M8' }]);
});

// R173 row-24 finding: a brand-new session may have no plan readings yet; the old session's record then still knows the
// account is at its usage limit.
const noReadings = { planLimits: { sevenDayPct: null, sevenDayResetsAt: null, fiveHourPct: null, fiveHourResetsAt: null } };

test('R173: M8 is refused when only the old session shows the usage limit and the new one has no reading yet', (t) => {
  for (const [name, recordB] of [['new record with no planLimits', { planLimits: undefined }], ['new record with empty readings', noReadings]]) {
    for (const window of ['fiveHourPct', 'sevenDayPct']) {
      const w = resumedWorld(t, recordB, { planLimits: { [window]: 100 } });
      assert.deepEqual(w.run(), [{ sessionId: A, decision: 'refused M8', reason: 'usage limit reached' }], `${name}, old ${window} 100`);
      assert.equal(w.typed.length, 0, `${name}, old ${window} 100: nothing typed`);
      assert.equal(readGuard(w.dir, A).state, 'RESUMED', `${name}, old ${window} 100: the guard stays RESUMED (row 24 does not move it)`);
    }
  }
});

test("R173: a new session's own reading below 100 decides, so M8 is typed although the old session was at its limit", (t) => {
  for (const [window, own] of [['fiveHourPct', { fiveHourPct: 40 }], ['sevenDayPct', { sevenDayPct: 40 }]]) {
    const w = resumedWorld(t, { planLimits: { ...noReadings.planLimits, ...own } }, { planLimits: { [window]: 100 } });
    assert.deepEqual(w.run(), [{ sessionId: A, decision: 'typed M8' }], `own reading 40, old ${window} 100`);
    assert.deepEqual(w.typed, [['t1', 'Continue from the handover.']]);
  }
});

test('R173: with no limit on the old record and no reading on the new one, M8 is typed as before', (t) => {
  for (const [name, recordA] of [['old record below 100', { planLimits: { fiveHourPct: 99, sevenDayPct: 99 } }], ['old record with no readings', noReadings]]) {
    const w = resumedWorld(t, noReadings, recordA);
    assert.deepEqual(w.run(), [{ sessionId: A, decision: 'typed M8' }], name);
    assert.deepEqual(w.typed, [['t1', 'Continue from the handover.']], name);
  }
});

test('R173: the refusal also holds when the old record carries a reset time in the future', (t) => {
  // Real records carry a reset time; then the watcher's own usage-limit event fires too and must not pause the guard.
  for (const [window, resetsAt] of [['fiveHourPct', 'fiveHourResetsAt'], ['sevenDayPct', 'sevenDayResetsAt']]) {
    const w = resumedWorld(t, noReadings, { planLimits: { [window]: 100, [resetsAt]: new Date(now + 3600000).toISOString() } });
    assert.deepEqual(w.run(), [{ sessionId: A, decision: 'refused M8', reason: 'usage limit reached' }], `old ${window} 100, resets in an hour`);
    assert.equal(w.typed.length, 0, `old ${window} 100, resets in an hour: nothing typed`);
    assert.equal(readGuard(w.dir, A).state, 'RESUMED', `old ${window} 100, resets in an hour: the guard stays RESUMED`);
  }
});

// Deliberate (Fable c37 decision 5): like readyToType, the check ignores reset times, and the person can type the line.
test('R173: a reading whose reset time has passed still refuses (the cautious side)', (t) => {
  for (const [window, resetsAt] of [['fiveHourPct', 'fiveHourResetsAt'], ['sevenDayPct', 'sevenDayResetsAt']]) {
    const w = resumedWorld(t, noReadings, { planLimits: { [window]: 100, [resetsAt]: new Date(now - 60000).toISOString() } });
    assert.deepEqual(w.run(), [{ sessionId: A, decision: 'refused M8', reason: 'usage limit reached' }], `old ${window} 100, reset passed`);
    assert.equal(w.typed.length, 0, `old ${window} 100, reset passed: nothing typed`);
    assert.equal(readGuard(w.dir, A).state, 'RESUMED', `old ${window} 100, reset passed: the guard stays RESUMED`);
  }
});

test('R170 B11: a pause of the new session that lands during the pass stops M8', (t) => {
  const w = resumedWorld(t);
  const fake = {
    name: 'fake',
    // The person pauses B while the driver is being read, after the pass began.
    inspect: () => { writeJsonAtomic(join(w.dir, 'guard'), `${B}.json`, { ...newGuard(B), state: 'PAUSED', pausedFrom: 'ARMED' }); return { ...w.screen.inspect }; },
    inputEmpty: () => true,
    typeLine: (id, text) => { w.typed.push([id, text]); return true; },
  };
  assert.deepEqual(w.run({ drivers: { fake, manual: manualDriver } }), [{ sessionId: A, decision: 'refused M8', reason: 'paused' }]);
  assert.equal(w.typed.length, 0);
});

test('R170 B12: the driver is asked about the session own terminal id, and an id it does not know is refused', (t) => {
  const make = (w, known, asked) => ({
    name: 'fake',
    inspect: (id) => { asked.push(['inspect', id]); return id === known ? { ...w.screen.inspect } : undefined; },
    inputEmpty: (id) => { asked.push(['inputEmpty', id]); return id === known ? true : undefined; },
    typeLine: (id, text) => { w.typed.push([id, text]); return id === known; },
  });
  const right = world(t, { record: { terminal: { driver: 'fake', id: 't7' } } });
  const askedRight = [];
  assert.deepEqual(right.run({ drivers: { fake: make(right, 't7', askedRight), manual: manualDriver } }), [{ sessionId: A, decision: 'typed /clear' }]);
  assert.deepEqual(askedRight, [['inspect', 't7'], ['inputEmpty', 't7']]);
  assert.deepEqual(right.typed, [['t7', '/clear']]);
  const wrong = world(t, { record: { terminal: { driver: 'fake', id: 't8' } } });
  const askedWrong = [];
  assert.deepEqual(wrong.run({ drivers: { fake: make(wrong, 't7', askedWrong), manual: manualDriver } }), [{ sessionId: A, decision: 'manual', reason: 'driver refused or unreadable' }]);
  assert.deepEqual(askedWrong, [['inspect', 't8']]);
  assert.equal(wrong.typed.length, 0);
});

// R170 B17 (Fable c46 decision 8): tmux reads any -t text that is not %N as a session or window name.
function tmuxStandIn(w) {
  const calls = { inspect: 0, inputEmpty: 0, typeLine: 0 };
  const driver = {
    name: 'tmux',
    inspect: () => { calls.inspect += 1; return { ...w.screen.inspect }; },
    inputEmpty: () => { calls.inputEmpty += 1; return true; },
    typeLine: (id, text) => { calls.typeLine += 1; w.typed.push([id, text]); return true; },
  };
  return { calls, drivers: { tmux: driver, manual: manualDriver } };
}

test('B17 a tmux terminal id that is not %N (main:1.0) is refused before any driver call', (t) => {
  const w = world(t, { record: { terminal: { driver: 'tmux', id: 'main:1.0' } } });
  const s = tmuxStandIn(w);
  assert.deepEqual(w.run({ drivers: s.drivers }), [{ sessionId: A, decision: 'manual', reason: 'terminal id not usable' }]);
  assert.deepEqual(s.calls, { inspect: 0, inputEmpty: 0, typeLine: 0 });
  assert.equal(w.typed.length, 0);
  assert.equal(readGuard(w.dir, A).state, 'CLEAR_PENDING');
});

test('B17 tmux terminal ids work and %12x are refused the same way', (t) => {
  for (const id of ['work', '%12x']) {
    const w = world(t, { record: { terminal: { driver: 'tmux', id } } });
    const s = tmuxStandIn(w);
    assert.deepEqual(w.run({ drivers: s.drivers }), [{ sessionId: A, decision: 'manual', reason: 'terminal id not usable' }], id);
    assert.deepEqual(s.calls, { inspect: 0, inputEmpty: 0, typeLine: 0 }, id);
    assert.equal(w.typed.length, 0, id);
  }
});

test('B17 a tmux pane id %12 is verified as today and the driver is called (pin)', (t) => {
  const w = world(t, { record: { terminal: { driver: 'tmux', id: '%12' } } });
  const s = tmuxStandIn(w);
  assert.deepEqual(w.run({ drivers: s.drivers }), [{ sessionId: A, decision: 'typed /clear' }]);
  assert.deepEqual(s.calls, { inspect: 1, inputEmpty: 1, typeLine: 1 });
  assert.deepEqual(w.typed, [['%12', '/clear']]);
});
