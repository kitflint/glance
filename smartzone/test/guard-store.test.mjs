// GML-S05: locked compare-and-set writes with a crash and restart at each state, the lock takeover, the atomic claim
// with two processes, and the 10.5 handover verification. Temporary folders only; no terminal and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tempState } from './helpers.mjs';
import { newGuard, states } from '../core/guard.mjs';
import { acquireLock, applyEvent, claim, readGuard, withdrawClaim, withdrawOldClaims, writeClaim } from '../core/guard-store.mjs';
import { writeJsonAtomic } from '../core/atomic.mjs';
import { projectPathAllowed, resolveHandoverPath, verifyHandover } from '../core/verify.mjs';

const sid = 'aaaaaaaa-1111-2222-3333-444444444444';
const sid2 = 'bbbbbbbb-1111-2222-3333-444444444444';
const hid = '0123456789abcdef0123456789abcdef';
const t0 = Date.parse('2026-12-05T06:00:00Z');
const s = (n) => t0 + n * 1000;
const auto = { mode: 'auto', tokens: 320000, handoverAt: 300000, overdueAt: 337000, newId: () => hid, verification: { ok: true } };
const idle = { backgroundTasks: [], sessionCrons: [] };
const v = { handoverId: hid, requestedAt: s(0), verifiedAt: s(10), blocks: 1 };

/** For each state: a guard in that state, an event that moves it, and the state it moves to. */
const cases = {
  ARMED: [{}, { type: 'Stop', at: s(20), ...idle }, 'REQUESTED'],
  REQUESTED: [{ handoverId: hid, requestedAt: s(0), blocks: 1 }, { type: 'Stop', at: s(20), stopHookActive: true, ...idle }, 'CLEAR_PENDING'],
  VERIFIED: [v, { type: 'UserPromptSubmit', at: s(20) }, 'ARMED'],
  CLEAR_PENDING: [v, { type: 'watcher', at: s(20), conditionsHold: true }, 'CLEAR_SENT'],
  CLEAR_SENT: [{ ...v, clearSentAt: s(15) }, { type: 'SessionEnd', at: s(20), reason: 'clear' }, 'CLEARED'],
  CLEARED: [{ ...v, clearedAt: s(15) }, { type: 'linkedStart', at: s(20), newSessionId: sid2, claimOk: true }, 'RESUMED'],
  RESUMED: [{ ...v, clearedAt: s(15), newSessionId: sid2 }, { type: 'Stop', at: s(20), sessionId: sid2, ...idle }, 'DONE'],
  PAUSED: [{ pausedFrom: 'ARMED', pauseReason: 'person' }, { type: 'resume', at: s(20) }, 'ARMED'],
  FAILED: [{ failedReason: 'clear not confirmed' }, { type: 'resume', at: s(20) }, 'ARMED'],
  ENDED_PENDING: [{ ...v, endedAt: s(15) }, { type: 'tick', at: s(15 + 86400) }, 'FAILED'],
  DONE: [{ ...v, newSessionId: sid2 }, { type: 'SessionStart', at: s(20), source: 'resume' }, 'ARMED'], // row 19 re-arm (8 December)
};

test('a crash before the rename leaves the old state at every state, and the event is handled again', (t) => {
  assert.deepEqual(Object.keys(cases).sort(), [...states].sort(), 'every state has a case');
  for (const [state, [extra, event, to]] of Object.entries(cases)) {
    const { dir } = tempState(t);
    mkdirSync(join(dir, 'guard'), { mode: 0o700 });
    const start = { ...newGuard(sid), state, ...extra };
    writeJsonAtomic(join(dir, 'guard'), `${sid}.json`, start);
    const crash = { beforeRename: () => { throw new Error('crash'); } };
    {
      assert.throws(() => applyEvent(dir, sid, event, auto, { hooks: crash }), /crash/, state);
      assert.deepEqual(readGuard(dir, sid), start, `${state}: old state kept after the crash`);
      assert.equal(existsSync(join(dir, 'journal')) && readFileSync(join(dir, 'journal', '2026-12-05.jsonl'), 'utf8').length > 0, false);
      assert.equal(existsSync(join(dir, 'guard', `${sid}.lock`)), false, `${state}: no lock left behind by a thrown write`);
    }
    const r = applyEvent(dir, sid, event, auto);
    assert.equal(r.ok, true);
    assert.equal(readGuard(dir, sid).state, to, `${state} -> ${to}`);
    {
      assert.equal(readGuard(dir, sid).rev, 1);
      const lines = readFileSync(join(dir, 'journal', `${new Date(event.at).toISOString().slice(0, 10)}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.at(-1).to, to);
      assert.deepEqual(Object.keys(lines[0]).sort(), ['at', 'from', 'handoverId', 'to', 'trigger'], 'the journal holds no text');
    }
    // A crash after the write: the restarted session's SessionStart(resume) is handled by rows 19 and 20.
    const after = applyEvent(dir, sid, { type: 'SessionStart', at: s(30), source: 'resume' }, auto);
    assert.equal(after.ok, true);
    assert.ok(states.includes(readGuard(dir, sid).state));
  }
});

test('GML-S11 m9: a journal file that is a link is never written through; the event still applies', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, (t) => {
  const { dir } = tempState(t);
  const [state, [extra, event, to]] = Object.entries(cases).find(([s]) => s !== 'DONE');
  mkdirSync(join(dir, 'guard'), { mode: 0o700 });
  mkdirSync(join(dir, 'journal'), { mode: 0o700 });
  writeJsonAtomic(join(dir, 'guard'), `${sid}.json`, { ...newGuard(sid), state, ...extra });
  const outside = join(mkdtempSync(join(tmpdir(), 'smartzone-outside-')), 'target.txt');
  t.after(() => rmSync(join(outside, '..'), { recursive: true, force: true }));
  writeFileSync(outside, 'untouched');
  symlinkSync(outside, join(dir, 'journal', `${new Date(event.at).toISOString().slice(0, 10)}.jsonl`));
  const r = applyEvent(dir, sid, event, auto);
  assert.equal(r.ok, true);
  assert.equal(readGuard(dir, sid).state, to);
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
});

test('a lock held by a live owner is respected; a lock whose owner is gone is taken over', (t) => {
  const { dir } = tempState(t);
  const release = acquireLock(dir, 'x.lock');
  assert.ok(release);
  assert.equal(acquireLock(dir, 'x.lock'), undefined, 'live owner');
  assert.equal(applyEvent(dir, sid, { type: 'pause', at: s(1) }, auto).ok, true, 'other sessions are not blocked');
  release();
  writeFileSync(join(dir, 'y.lock'), JSON.stringify({ pid: 424242, startedAt: null }), { mode: 0o600 });
  const taken = acquireLock(dir, 'y.lock', { isGone: (pid) => pid === 424242 });
  assert.ok(taken, 'stale lock taken over');
  assert.equal(JSON.parse(readFileSync(join(dir, 'y.lock'), 'utf8')).pid, process.pid);
  taken();
  mkdirSync(join(dir, 'guard'), { recursive: true, mode: 0o700 });
  const held = acquireLock(join(dir, 'guard'), `${sid}.lock`);
  assert.deepEqual(applyEvent(dir, sid, { type: 'pause', at: s(2) }, auto), { ok: false, reason: 'locked' });
  held();
});

test('two processes claim one pending handover at the same time: exactly one wins', async (t) => {
  const { dir } = tempState(t);
  writeClaim(dir, hid, { sessionId: sid });
  const url = pathToFileURL(join(import.meta.dirname, '..', 'core', 'guard-store.mjs')).href;
  const code = `import { claim } from ${JSON.stringify(url)}; const go = ${Date.now() + 6000}; while (Date.now() < go); console.log(claim(${JSON.stringify(dir)}, ${JSON.stringify(hid)}));`;
  const one = () => new Promise((done) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { windowsHide: true });
    let out = ''; p.stdout.on('data', (b) => { out += b; }); p.on('close', () => done(out.trim()));
  });
  const results = await Promise.all([one(), one()]);
  assert.deepEqual(results.sort(), ['false', 'true']);
  assert.equal(existsSync(join(dir, 'claims', `${hid}.claimed`)), true);
  assert.equal(claim(dir, hid), false, 'a third claim fails too');
});

test('claims are withdrawn on request and after 24 hours', (t) => {
  const { dir } = tempState(t);
  writeClaim(dir, hid, {});
  withdrawClaim(dir, hid);
  assert.equal(claim(dir, hid), false);
  writeClaim(dir, hid, {});
  const old = (Date.now() - 25 * 3600000) / 1000;
  utimesSync(join(dir, 'claims', `${hid}.pending`), old, old);
  withdrawOldClaims(dir, Date.now());
  assert.equal(existsSync(join(dir, 'claims', `${hid}.pending`)), false);
  assert.throws(() => writeClaim(dir, '../x', {}), /bad handover id/);
});

const good = `handover-id: ${hid}\n\n# Current state\nok\n## Next steps\n1. go\n## Uncommitted changes\nnone\n## Commands\nnpm test\n## Open questions\nnone\n${'x'.repeat(400)}\n`;

function project(t, text = good) {
  const root = mkdtempSync(join(tmpdir(), 'smartzone-project-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (text !== null) writeFileSync(join(root, 'HANDOVER.md'), text);
  return root;
}

test('10.5: a good handover passes, and its copy and SHA-256 are saved with the git status', (t) => {
  const { dir } = tempState(t);
  const root = project(t);
  mkdirSync(join(root, '.git'));
  const r = verifyHandover({ folder: dir, projectRoot: root, handoverPath: 'HANDOVER.md', handoverId: hid, requestedAt: Date.now() - 60000, stop: idle, gitStatus: () => [' M src/a.ts'] });
  assert.equal(r.ok, true);
  assert.equal(readFileSync(join(dir, 'copies', `${hid}.md`), 'utf8'), good);
  const sum = JSON.parse(readFileSync(join(dir, 'copies', `${hid}.sha256`), 'utf8'));
  assert.equal(sum.sha256, createHash('sha256').update(good).digest('hex'));
  assert.deepEqual(sum.gitStatus, [' M src/a.ts'], 'a dirty tree is recorded, not refused');
});

test('10.5: each failed check is named from the fixed list', (t) => {
  const { dir } = tempState(t);
  const base = { folder: dir, handoverPath: 'HANDOVER.md', handoverId: hid, requestedAt: Date.now() - 60000, stop: idle };
  assert.equal(verifyHandover({ ...base, projectRoot: project(t, null) }).check, 'missing file');
  assert.equal(verifyHandover({ ...base, projectRoot: project(t), requestedAt: Date.now() + 60000 }).check, 'not modified after the request');
  assert.equal(verifyHandover({ ...base, projectRoot: project(t, `handover-id: ${hid}\nshort`) }).check, 'too short');
  assert.equal(verifyHandover({ ...base, projectRoot: project(t, good.replace(hid, 'f'.repeat(32))) }).check, 'first line is not the handover id');
  assert.equal(verifyHandover({ ...base, projectRoot: project(t, good.replace('## Commands', '## Command list')) }).check, 'missing heading: Commands');
  assert.deepEqual(verifyHandover({ ...base, projectRoot: project(t, good.replace('## Commands', '## Command list').replace('# Current state', '# State')) }),
    { ok: false, check: 'missing heading: Current state', missing: ['Current state', 'Commands'] }, 'every missing heading in one pass');
  assert.equal('missing' in verifyHandover({ ...base, projectRoot: project(t, `handover-id: ${hid}\nshort`) }), false, 'the earlier checks still fail first, one at a time');
  const busy = project(t);
  mkdirSync(join(busy, '.git'));
  writeFileSync(join(busy, '.git', 'MERGE_HEAD'), 'x');
  const r = verifyHandover({ ...base, projectRoot: busy });
  assert.equal(r.check, 'git operation in progress');
  assert.equal(existsSync(join(dir, 'copies', `${hid}.md`)), true, 'the copy is saved before the git check');
  assert.deepEqual(verifyHandover({ ...base, projectRoot: project(t), stop: { backgroundTasks: ['b'], sessionCrons: [] } }), { wait: true });
  assert.deepEqual(verifyHandover({ ...base, projectRoot: project(t), stop: {} }), { wait: true });
});

test('7.1 path rules: no absolute path, no "..", nothing outside the project, no link on the way', (t) => {
  const root = project(t);
  assert.equal(resolveHandoverPath(root, 'HANDOVER.md').ok, true);
  assert.equal(resolveHandoverPath(root, 'outputs/claude/HANDOVER.md').ok, true);
  for (const bad of ['../x.md', 'a/../../x.md', '/etc/passwd', 'C:\\x.md', 'a\nb', '', 'x'.repeat(201)]) {
    assert.equal(resolveHandoverPath(root, bad).ok, false, JSON.stringify(bad));
  }
  const outside = mkdtempSync(join(tmpdir(), 'smartzone-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  let linked = true;
  try { symlinkSync(outside, join(root, 'out'), 'junction'); } catch { linked = false; }
  if (linked) assert.equal(resolveHandoverPath(root, 'out/HANDOVER.md').ok, false);
  assert.equal(projectPathAllowed(join(root, 'none.md')), true);
  assert.equal(projectPathAllowed(join(root, 'HANDOVER.md')), true);
  writeFileSync(join(root, 'src.ts'), 'export {}');
  assert.equal(projectPathAllowed(join(root, 'src.ts')), false, 'a cloned repository cannot point the request at a source file');
  // Branch review core 7b: only the first bytes are read, however large the file; a short file is not a handover.
  writeFileSync(join(root, 'big.md'), 'handover-id: ' + 'x'.repeat(8 * 1024 * 1024));
  assert.equal(projectPathAllowed(join(root, 'big.md')), true);
  writeFileSync(join(root, 'short.md'), 'handover');
  assert.equal(projectPathAllowed(join(root, 'short.md')), false);
});

test('R078 review: two processes taking the same stale lock cannot both hold it', (t) => {
  const { dir } = tempState(t);
  const path = join(dir, 'g.lock');
  writeFileSync(path, JSON.stringify({ pid: 999999, startedAt: null, token: 'old' }), { mode: 0o600 });
  // While this process decides the owner is gone, another one takes the stale lock first and writes a fresh one.
  const isGone = () => {
    rmSync(path);
    writeFileSync(path, JSON.stringify({ pid: 1, startedAt: null, token: 'p1' }), { mode: 0o600 });
    return true;
  };
  assert.equal(acquireLock(dir, 'g.lock', { isGone }), undefined, 'the second taker backs off');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'p1', 'the first taker still holds its lock');
});

test('R078 review: a guard file that names another session is not read as that session', (t) => {
  const { dir } = tempState(t);
  mkdirSync(join(dir, 'guard'), { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(dir, 'guard'), `${sid}.json`, { ...newGuard(sid2), state: 'CLEAR_PENDING' });
  assert.equal(readGuard(dir, sid), undefined);
});

test('A5 a replayed .pending beside a taken .claimed cannot be claimed again and is swept after 24 hours (documented limit, pin)', (t) => {
  const { dir } = tempState(t);
  writeClaim(dir, hid, { sessionId: sid });
  const pending = join(dir, 'claims', `${hid}.pending`), claimed = join(dir, 'claims', `${hid}.claimed`);
  writeFileSync(claimed, JSON.stringify({ sessionId: sid })); // as if claim() took it before a replay wrote .pending again
  assert.equal(claim(dir, hid), false);
  assert.equal(existsSync(pending), true);
  assert.equal(existsSync(claimed), true);
  withdrawOldClaims(dir, Date.now() + 25 * 3600000);
  assert.equal(existsSync(pending), false);
  assert.equal(existsSync(claimed), true);
});
