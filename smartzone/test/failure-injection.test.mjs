// GML-S08 criteria 2 and 3: one named test for every row of part B5 of the SmartZone plan, and for each extra case in
// contract section 14. In every failing case the handover copy (if one was verified) still exists, the context is
// never cleared without a verified handover (the watcher types nothing), and the strip states the reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { A, B, C, idOf, idle, sim } from './kit/sim.mjs';
import { gitStatusLines, handleHook } from '../hooks/handle.mjs';
import { acquireLock } from '../core/guard-store.mjs';
import { readJsonPrivate, writeJsonAtomic } from '../core/atomic.mjs';
import { startWatcher } from '../watcher/watch.mjs';
import { guardCommand } from '../watcher/commands.mjs';

const noClear = (w) => assert.equal(w.typed.filter(([, x]) => x === '/clear').length, 0, 'the context is not cleared');

test('B5: Claude Code changes the status line or hook format: "No reading yet" and the guard does nothing', (t) => {
  const w = sim(t);
  assert.equal(w.statusLine(A, 0, 320000, { context_window: { renamed: true } }).ok, true);
  assert.equal(w.tile(A, 1).state, 'No reading yet');
  w.request(A, 1);
  assert.deepEqual(w.stop(A, 2), {}, 'no M1 without a known reading');
  assert.deepEqual(w.hook(A, 'SomeNewHook', { x: 1 }, 3), {}, 'an unknown hook kind is ignored');
  assert.deepEqual(w.watch(4), []);
  noClear(w);
});

test('B5: two sessions in one folder: with two candidates nothing is linked, and each stays manual', (t) => {
  const w = sim(t);
  const idA = w.verified(A, 0);
  const idC = w.verified(C, 0);
  w.hook(A, 'SessionEnd', { reason: 'clear' }, 40);
  w.hook(C, 'SessionEnd', { reason: 'clear' }, 41);
  assert.deepEqual(w.hook(B, 'SessionStart', { source: 'clear' }, 42), {}, 'two candidates: no M3');
  assert.equal(w.guard(A).state, 'CLEARED');
  assert.equal(w.guard(C).state, 'CLEARED');
  assert.ok(w.copyExists(idA) && w.copyExists(idC));
  const off = sim(t, { terminal: null });
  off.verified(A, 0);
  assert.equal(off.watch(35)[0].decision, 'manual', 'no terminal id: manual');
  noClear(off);
});

test('B5: worktrees and nested folders: the project folder from CLAUDE_PROJECT_DIR is stored, not the nested cwd', (t) => {
  const w = sim(t);
  const nested = join(w.root, 'packages', 'app');
  mkdirSync(nested, { recursive: true });
  w.hook(A, 'SessionStart', { source: 'startup', cwd: nested }, 0, { CLAUDE_PROJECT_DIR: w.root });
  assert.equal(w.record(A).projectRoot, w.root);
});

test('B5: a project without git: the git checks are skipped and the saved copy is the durable record', (t) => {
  const w = sim(t);
  assert.equal(existsSync(join(w.root, '.git')), false);
  const id = w.verified(A, 0);
  assert.equal(w.guard(A).state, 'CLEAR_PENDING');
  assert.ok(w.copyExists(id));
});

test('B5: the handover path differs per project: the project file sets it, and M1 names it', (t) => {
  const w = sim(t, { project: { schema: 1, handoverPath: 'outputs/claude/HANDOVER.md' } });
  w.statusLine(A, 0);
  w.request(A, 1);
  const m1 = w.stop(A, 2);
  assert.match(m1.reason, /write the handover file at outputs\/claude\/HANDOVER\.md/);
  w.writeHandover(idOf(m1), undefined, 'outputs/claude/HANDOVER.md');
  w.stop(A, 30, { stop_hook_active: true });
  assert.equal(w.guard(A).state, 'CLEAR_PENDING');
});

test('B5: a permission prompt on screen: the terminal is blocked, nothing is typed, the state waits', (t) => {
  const w = sim(t);
  const id = w.verified(A, 0);
  w.screen.inspect.activity = 'blocked';
  assert.equal(w.watch(35)[0].reason, 'terminal is not idle');
  noClear(w);
  assert.equal(w.guard(A).state, 'CLEAR_PENDING');
  assert.ok(w.copyExists(id));
});

test('B5: the usage limit is reached: nothing is typed, and the strip says the guard is paused', (t) => {
  const w = sim(t);
  const id = w.verified(A, 0);
  w.statusLine(A, 31, 320000, { rate_limits: { seven_day: { used_percentage: 100, resets_at: Math.floor(w.at(9999) / 1000) } } });
  const log = w.watch(35);
  assert.equal(log[0].reason, 'usage limit reached');
  noClear(w);
  assert.ok(w.copyExists(id));
  const p = sim(t);
  p.verified(A, 0);
  guardCommand(p.dir, 'pause', A, {});
  assert.equal(p.tile(A, 40).guardText, 'guard paused');
});

test('GML-S11 m7: at a usage limit with a known reset the guard pauses itself until the reset, and a person\'s pause is kept', (t) => {
  const limited = (w, resetS) => ({ rate_limits: { seven_day: { used_percentage: 100, resets_at: Math.floor(w.at(resetS) / 1000) } } });
  // A session with no handover under way is paused, the strip says so, and the watcher ends the pause at the reset time.
  const w = sim(t);
  w.statusLine(A, 0);
  w.statusLine(A, 31, 320000, limited(w, 600));
  w.stop(A, 32); // the hook sends the pause
  w.watch(35);
  assert.equal(w.guard(A).state, 'PAUSED');
  assert.equal(w.guard(A).pauseReason, 'usage limit');
  assert.equal(w.tile(A, 40).guardText, 'guard paused');
  w.watch(601);
  assert.notEqual(w.guard(A).state, 'PAUSED', 'resumed after the reset');
  // The hook path: a session at its limit is not asked for a handover (no Stop block) while paused.
  const h = sim(t);
  h.statusLine(A, 0);
  h.request(A, 1);
  h.statusLine(A, 2, 320000, limited(h, 600));
  assert.notEqual(h.stop(A, 3).decision, 'block');
  assert.equal(h.guard(A).state, 'PAUSED');
  // No reset time: nothing is paused (the watcher still refuses to type, as in the test above).
  const n = sim(t);
  n.verified(A, 0);
  n.statusLine(A, 31, 320000, { rate_limits: { seven_day: { used_percentage: 100 } } });
  n.watch(35);
  assert.notEqual(n.guard(A).state, 'PAUSED');
  // Second review M2: a handover under way is not paused, so it still links across /clear and M3 is injected.
  const c = sim(t);
  c.verified(A, 0);
  c.statusLine(A, 31, 320000, limited(c, 600));
  c.watch(35);
  assert.equal(c.guard(A).state, 'CLEAR_PENDING', 'not paused');
  assert.equal(c.watch(36)[0]?.reason ?? 'usage limit reached', 'usage limit reached', 'and nothing is typed at the limit');
  c.hook(A, 'SessionEnd', { reason: 'clear' }, 40);
  assert.equal(c.guard(A).state, 'CLEARED');
  const m3 = c.hook(B, 'SessionStart', { source: 'clear' }, 41);
  assert.equal(c.guard(A).state, 'RESUMED', 'linked across /clear');
  assert.ok(JSON.stringify(m3).includes('additionalContext'), 'M3 injected');
  // Second review m3: the pause ends when the status line drops below 100%, and after the person's override the
  // watcher still types nothing at 100%.
  const o = sim(t);
  o.statusLine(A, 0);
  o.statusLine(A, 31, 320000, limited(o, 600));
  o.stop(A, 32);
  assert.equal(o.guard(A).state, 'PAUSED');
  o.statusLine(A, 40, 320000, { rate_limits: { seven_day: { used_percentage: 40, resets_at: Math.floor(o.at(600) / 1000) } } });
  o.watch(41);
  assert.equal(o.guard(A).state, 'ARMED', 'ended when the limit lifted');
  const v = sim(t);
  v.verified(A, 0);
  v.statusLine(A, 31, 320000, limited(v, 600));
  guardCommand(v.dir, 'resume', A, {});
  assert.equal(v.watch(35)[0].reason, 'usage limit reached');
  assert.equal(v.typed.length, 0);
  // m6: ingest stamps the pid again on SessionStart(resume), so a new process under the same pid can be proven.
  const r = sim(t);
  r.hook(A, 'SessionStart', { source: 'startup' }, 0);
  const first = readJsonPrivate(join(r.dir, 'sessions', `${A}.json`)).process.claudePidSeenAt;
  r.hook(A, 'Stop', { stop_hook_active: false }, 5);
  assert.equal(readJsonPrivate(join(r.dir, 'sessions', `${A}.json`)).process.claudePidSeenAt, first, 'not on other hooks');
  r.hook(A, 'SessionStart', { source: 'resume' }, 10);
  assert.notEqual(readJsonPrivate(join(r.dir, 'sessions', `${A}.json`)).process.claudePidSeenAt, first);
  // Second review M1: a person's pause during a usage-limit pause is theirs and outlasts the reset.
  const q = sim(t);
  q.statusLine(A, 0);
  q.statusLine(A, 31, 320000, limited(q, 600));
  q.stop(A, 32); // the hook sends the pause
  q.watch(35);
  guardCommand(q.dir, 'pause', A, {});
  q.watch(601);
  assert.equal(q.guard(A).state, 'PAUSED');
  assert.equal(q.guard(A).pauseReason, 'person');
  // A pause the person made is never given an end time by a usage limit.
  const p = sim(t);
  p.verified(A, 0);
  guardCommand(p.dir, 'pause', A, {});
  p.statusLine(A, 31, 320000, limited(p, 600));
  p.watch(35);
  p.watch(601);
  assert.equal(p.guard(A).state, 'PAUSED');
  assert.equal(p.guard(A).pauseReason, 'person');
});

test('second review m5 and m7: a record naming another session, and a terminal id with a leading dash', (t) => {
  // m5: a record whose sessionId differs from its file name is not used: no typing, and the watcher does not throw.
  const w = sim(t);
  w.verified(A, 0);
  const record = readJsonPrivate(join(w.dir, 'sessions', `${A}.json`));
  writeJsonAtomic(join(w.dir, 'sessions'), `${A}.json`, { ...record, sessionId: 'x/y' });
  assert.doesNotThrow(() => w.watch(35));
  assert.equal(w.typed.length, 0);
  // m7: ingest no longer stores an id the watcher would refuse.
  const d = sim(t, { terminal: '-t' });
  d.statusLine(A, 0);
  d.hook(A, 'SessionStart', { source: 'startup' }, 1);
  assert.equal(readJsonPrivate(join(d.dir, 'sessions', `${A}.json`)).terminal.id, null);
});

test('GML-S11 m9: a tampered driver name or terminal id in a record is a refusal, never a crash', (t) => {
  for (const [field, value] of [['driver', 'constructor'], ['driver', '__proto__'], ['driver', 'toString'], ['id', '-t'], ['id', 'a b']]) {
    const w = sim(t);
    w.verified(A, 0);
    const path = join(w.dir, 'sessions', `${A}.json`);
    const record = readJsonPrivate(path);
    record.terminal[field] = value;
    writeJsonAtomic(join(w.dir, 'sessions'), `${A}.json`, record);
    const log = w.watch(35);
    assert.equal(log[0].decision, 'manual', `${field} ${value}`);
    noClear(w);
  }
});

test('B5: an API error at the end of a turn: StopFailure is recorded, and the request is repeated at the next normal Stop', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  assert.deepEqual(w.hook(A, 'StopFailure', { error: 'overloaded' }, 2), {});
  assert.equal(w.stop(A, 10).decision, 'block');
});

test('B5: background tasks or subagents still running: the request waits for the next Stop', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  assert.deepEqual(w.stop(A, 2, { background_tasks: [{ id: 'b1', status: 'running' }] }), {});
  assert.deepEqual(w.stop(A, 3, { session_crons: [{ id: 'c1' }] }), {});
  assert.equal(w.stop(A, 4).decision, 'block');
});

test('B5: the person is typing: a draft holds the send', (t) => {
  const w = sim(t);
  const id = w.verified(A, 0);
  w.screen.empty = false;
  assert.equal(w.watch(35)[0].reason, 'a draft is in the input line');
  noClear(w);
  w.screen.empty = true;
  assert.equal(w.watch(36)[0].decision, 'typed /clear', 'typed once the draft is gone');
  assert.ok(w.copyExists(id));
});

test('B5: the person types /clear before the handover is verified: M4 for the new session, and the strip says why it failed', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  w.stop(A, 2);
  w.hook(A, 'SessionEnd', { reason: 'clear' }, 10);
  const m4 = w.hook(B, 'SessionStart', { source: 'clear' }, 11);
  assert.match(m4.hookSpecificOutput.additionalContext, /cleared before a handover was verified\. The last handover file is HANDOVER\.md, and the old conversation can be reopened with: claude --resume aaaaaaaa-/);
  assert.equal(w.guard(A).state, 'FAILED');
  assert.equal(w.guard(A).failedReason, 'cleared before a handover was verified');
  assert.equal(w.tile(A, 12).guardText, 'handover failed: cleared before a handover was verified');
  noClear(w);
});

test('B5: an automatic compaction comes first: PostCompact re-arms the guard and there is no reading until the next reply', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  w.stop(A, 1, { background_tasks: [{ id: 'b1' }] }); // requested, waiting for an idle Stop
  assert.equal(w.guard(A).state, 'REQUESTED');
  assert.deepEqual(w.hook(A, 'PreCompact', { trigger: 'auto' }, 2), {}, 'M6 stays off until a live session confirms PreCompact output');
  w.hook(A, 'PostCompact', { trigger: 'auto' }, 3);
  assert.equal(w.guard(A).state, 'ARMED');
  assert.equal(w.tile(A, 4).state, 'No reading yet');
  assert.deepEqual(w.stop(A, 5), {}, 'no M1 without a reading');
  noClear(w);
});

test('B5: Claude crashes or the PC restarts mid-handover: before VERIFIED it asks again, after VERIFIED the copy waits', (t) => {
  const before = sim(t);
  before.statusLine(A, 0);
  before.request(A, 1);
  before.stop(A, 2);
  before.hook(A, 'SessionStart', { source: 'resume' }, 100);
  assert.equal(before.guard(A).state, 'ARMED', 'asked again next time');
  noClear(before);
  const after = sim(t);
  const id = after.verified(A, 0);
  after.hook(A, 'SessionStart', { source: 'resume' }, 100);
  assert.equal(after.guard(A).state, 'CLEAR_PENDING');
  assert.ok(after.copyExists(id));
});

test('B5: the watcher is not running: the strip shows the manual instruction; a late watcher refuses a stale verification', (t) => {
  const w = sim(t, { level: 'handover' });
  const id = w.verified(A, 0);
  assert.equal(w.tile(A, 40).guardText, 'handover saved: type /clear');
  const late = sim(t);
  late.verified(A, 0);
  assert.equal(late.watch(30 + 16 * 60)[0].reason, 'guard did not allow it');
  noClear(late);
  assert.ok(w.copyExists(id));
});

test('B5: the clear is typed but no new session appears: FAILED after 60 seconds, nothing more typed, the strip says so', (t) => {
  const w = sim(t);
  const id = w.verified(A, 0);
  w.watch(35);
  w.watch(35 + 61);
  assert.equal(w.guard(A).failedReason, 'clear not confirmed');
  assert.equal(w.typed.length, 1);
  assert.equal(w.tile(A, 100).guardText, 'handover failed: clear not confirmed');
  assert.ok(w.copyExists(id));
});

test('B5: duplicate triggers: while another hook holds the session lock, a second call changes nothing', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  w.hook(A, 'SessionStart', { source: 'startup' }, 1); // the guard exists
  mkdirSync(join(w.dir, 'guard'), { recursive: true });
  const release = acquireLock(join(w.dir, 'guard'), `${A}.lock`);
  assert.ok(release);
  assert.deepEqual(w.stop(A, 2), {}, 'the second call sees the lock and exits');
  release();
  assert.equal(w.stop(A, 3).decision, 'block');
});

test('B5: the handover is wrong or thin: one M2, then FAILED with the reason shown, the old transcript path still recorded', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  const id = idOf(w.stop(A, 2));
  w.writeHandover(id, `handover-id: ${id}\nthin\n`);
  assert.match(w.stop(A, 30, { stop_hook_active: true }).reason, /did not pass one check/);
  w.stop(A, 40, { stop_hook_active: true });
  assert.equal(w.tile(A, 41).guardText, 'handover failed: handover not verified');
  assert.equal(w.record(A).transcriptPath, join(w.root, `${A}.jsonl`));
  assert.deepEqual(w.watch(45), []);
  noClear(w);
});

test('B5: the hook is slow: a git command that fails or times out leaves the guard working', (t) => {
  const w = sim(t);
  mkdirSync(join(w.root, '.git'));
  w.statusLine(A, 0);
  w.request(A, 1);
  const id = idOf(w.stop(A, 2));
  w.writeHandover(id);
  // gitStatusLines gives up after 1 s and returns undefined: the copy is still saved and the tree recorded as unknown.
  const out = handleHook({ session_id: A, cwd: w.root, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, { env: w.hookEnv, now: new Date(w.at(30)).toISOString(), git: () => undefined });
  assert.deepEqual(out, { systemMessage: 'SmartZone: handover saved: type /clear' });
  assert.equal(w.guard(A).state, 'CLEAR_PENDING');
  assert.ok(w.copyExists(id));
});

const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;

test('R076 core 7a: the hook git status runs no command from the project git config', { skip: hasGit ? false : 'git is not installed' }, (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'smartzone-git-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  // The person's own global and system git config are kept out of the test.
  const empty = join(repo, '..', `${repo.split(/[\\/]/).pop()}-gitconfig`);
  writeFileSync(empty, '');
  t.after(() => rmSync(empty, { force: true }));
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => spawnSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true, env: gitEnv });
  assert.equal(git('init', '-q').status, 0);
  writeFileSync(join(repo, 'a.txt'), 'a');
  assert.equal(git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', 'a.txt').status, 0);
  // A command git would run as the fsmonitor hook: it leaves a marker file in the repo.
  assert.equal(git('config', 'core.fsmonitor', 'echo ran > fsmonitor-ran #').status, 0);
  // Positive control (R078 review): plain git status does run it here, so its absence below means something.
  git('status', '--porcelain');
  assert.equal(existsSync(join(repo, 'fsmonitor-ran')), true, 'plain git status ran the fsmonitor command');
  rmSync(join(repo, 'fsmonitor-ran'));
  const lines = gitStatusLines(repo, { timeoutMs: 10000 }); // 1 s is the hook's limit; a loaded machine can pass it
  assert.equal(existsSync(join(repo, 'fsmonitor-ran')), false, 'the fsmonitor command did not run');
  assert.ok(Array.isArray(lines), 'git status ran');
});

test('B5: Windows text encoding: the hook reads UTF-8 bytes, whatever the console code page', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  const bin = fileURLToPath(new URL('../bin/hook.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [bin], { input: Buffer.from(JSON.stringify({ session_id: A, cwd: w.root, hook_event_name: 'UserPromptSubmit', prompt: '한국어 プロンプト ✓' }), 'utf8'), windowsHide: true, env: { ...process.env, ...w.hookEnv } });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.equal(r.stdout.toString('utf8'), '', 'nothing to say: nothing printed');
  assert.equal(JSON.stringify(w.record(A)).includes('한국어'), false, 'prompt text never reaches the record');
});

test('B5: the Stop-hook loop: at most two blocks per handover, and stop_hook_active is honoured', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  const id = idOf(w.stop(A, 2));
  w.writeHandover(id, `handover-id: ${id}\n`);
  let blocks = 1;
  for (let s = 10; s < 60; s += 10) if (w.stop(A, s, { stop_hook_active: true }).decision === 'block') blocks += 1;
  assert.equal(blocks, 2);
  assert.equal(w.guard(A).state, 'FAILED');
});

test('B5: interactive work the person steers (ask): the line never blocks a Stop on its own; the strip offers instead', (t) => {
  const w = sim(t, { level: 'handover' });
  w.statusLine(A, 0);
  assert.deepEqual(w.stop(A, 2), {});
  assert.equal(w.tile(A, 3).state, 'Hand over');
  assert.equal(w.tile(A, 3).canAsk, true);
  assert.deepEqual(w.watch(4), []);
});

test('B5: headless runs (claude -p): the meter works and the guard is off', (t) => {
  const w = sim(t);
  w.hook(A, 'SessionStart', { source: 'startup' }, 0);
  w.request(A, 1);
  assert.deepEqual(w.stop(A, 2), {}, 'no status line: headless, the guard is off');
  assert.equal(existsSync(join(w.dir, 'guard', `${A}.json`)), false);
});

// Contract section 14, failure injection beyond B5.
test('extra: an inherited HC_TERMINAL_ID: another process in the foreground, nothing typed', (t) => {
  const w = sim(t);
  w.verified(A, 0);
  w.screen.inspect.pid = 999;
  assert.equal(w.watch(35)[0].reason, 'another process is in the foreground');
  noClear(w);
});

test('extra: a child process (an editor or a ! shell) in the foreground: nothing typed', (t) => {
  const w = sim(t);
  w.verified(A, 0);
  w.screen.inspect.pid = 4243;
  assert.equal(w.watch(35)[0].reason, 'another process is in the foreground');
  noClear(w);
});

test('extra: a driver that refuses: CLEAR_SENT, then FAILED without typing again', (t) => {
  const w = sim(t);
  const id = w.verified(A, 0);
  w.screen.type = false;
  assert.equal(w.watch(35)[0].decision, 'refused /clear');
  w.watch(35 + 61);
  assert.equal(w.guard(A).failedReason, 'clear not confirmed');
  assert.equal(w.typed.length, 1);
  assert.ok(w.copyExists(id));
});

test('extra: two watchers: the second exits', (t) => {
  const w = sim(t);
  const stop = startWatcher(w.dir, { drivers: {} }, { intervalMs: 60000 });
  assert.ok(stop);
  assert.equal(startWatcher(w.dir, { drivers: {} }), undefined);
  stop();
});

test('extra: a watcher restart after CLEAR_SENT never types /clear again', (t) => {
  const w = sim(t);
  w.verified(A, 0);
  w.watch(35);
  w.watch(40);
  w.watch(45);
  assert.equal(w.typed.length, 1);
});

test('extra: work continuing after verification withdraws the claim and re-arms; nothing is typed', (t) => {
  const w = sim(t);
  const id = w.verified(A, 0);
  w.hook(A, 'UserPromptSubmit', { prompt: 'one more thing' }, 32);
  assert.equal(w.guard(A).state, 'ARMED');
  assert.equal(existsSync(join(w.dir, 'claims', `${id}.pending`)), false);
  assert.deepEqual(w.watch(35), []);
  noClear(w);
  assert.ok(w.copyExists(id), 'the copy is kept');
});

test('extra: a status line at zero after compaction is "No reading yet", never 0', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.hook(A, 'PostCompact', { trigger: 'auto' }, 1);
  w.statusLine(A, 2, 252, { context_window: { context_window_size: 1000000, current_usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
  const tile = w.tile(A, 3);
  assert.equal(tile.state, 'No reading yet');
  assert.equal(tile.fill, null);
});

test('extra: a SubagentStop with an empty agent_type never counts as the main session stopping', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  assert.deepEqual(w.hook(A, 'SubagentStop', { agent_type: '', ...idle }, 2), {});
  assert.equal(w.stop(A, 3).decision, 'block', 'the request is still waiting for the real Stop');
});

test('extra: a Stop payload without background_tasks: no block, asked again at the next Stop', (t) => {
  const w = sim(t);
  w.statusLine(A, 0);
  w.request(A, 1);
  assert.deepEqual(w.hook(A, 'Stop', { stop_hook_active: false, session_crons: [] }, 2), {});
  assert.equal(w.stop(A, 3).decision, 'block');
});
