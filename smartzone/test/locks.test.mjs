// Branch review (R076) core 1 to 3: lock ownership and age, and one writer per session record. Temporary folders
// only; the race runs the real ingest in two worker threads released at the same moment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempState, tmpdir } from './helpers.mjs';
import { acquireLock } from '../core/guard-store.mjs';
import { ingest } from '../core/ingest.mjs';

const alive = () => false; // isGone: every owner counts as a live process

test('core 2: an empty lock a live owner is still writing is never taken; an old empty one is', (t) => {
  const { dir } = tempState(t);
  writeFileSync(join(dir, 'g.lock'), '', { mode: 0o600 });
  assert.equal(acquireLock(dir, 'g.lock', { isGone: alive }), undefined, 'just created');
  const release = acquireLock(dir, 'g.lock', { isGone: alive, now: () => Date.now() + 3000 });
  assert.equal(typeof release, 'function', 'empty and older than 2 s');
  release();
});

test('core 2: release never deletes a lock another owner took since', (t) => {
  const { dir } = tempState(t);
  const release = acquireLock(dir, 'g.lock');
  writeFileSync(join(dir, 'g.lock'), JSON.stringify({ pid: process.pid, startedAt: null, token: 'someone-else' }));
  release();
  assert.equal(existsSync(join(dir, 'g.lock')), true, 'the other owner keeps it');
  assert.equal(JSON.parse(readFileSync(join(dir, 'g.lock'), 'utf8')).token, 'someone-else');
  const mine = acquireLock(dir, 'h.lock');
  mine();
  assert.equal(existsSync(join(dir, 'h.lock')), false, 'our own lock is released');
});

test('core 3: a lock left by a killed holder whose pid was reused clears after 30 s; the watcher lock does not', (t) => {
  const { dir } = tempState(t);
  writeFileSync(join(dir, 'g.lock'), JSON.stringify({ pid: 4242, startedAt: null, token: 'dead' }), { mode: 0o600 });
  assert.equal(acquireLock(dir, 'g.lock', { isGone: alive }), undefined, 'young: still held');
  const release = acquireLock(dir, 'g.lock', { isGone: alive, now: () => Date.now() + 31000 });
  assert.equal(typeof release, 'function', 'older than 30 s');
  release();
  writeFileSync(join(dir, 'watcher.lock'), JSON.stringify({ pid: 4242, startedAt: null, token: 'w' }), { mode: 0o600 });
  assert.equal(acquireLock(dir, 'watcher.lock', { isGone: alive, maxAgeMs: Infinity, now: () => Date.now() + 86400000 }), undefined, 'a running watcher keeps it');
});

test('core 1: the status line does not write a record whose lock is held; a hook writes once the lock is free', (t) => {
  const { dir, env } = tempState(t);
  const project = mkdtempSync(join(tmpdir(), 'smartzone-locks-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const sid = 'aaaaaaaa-0000-4000-8000-000000000001';
  const path = join(dir, 'sessions', `${sid}.json`);
  mkdirSync(join(dir, 'sessions'), { recursive: true, mode: 0o700 });
  const hold = acquireLock(join(dir, 'sessions'), `${sid}.lock`);
  assert.equal(ingest('statusline', { session_id: sid, cwd: project, workspace: { project_dir: project } }, { env }).ok, true);
  assert.equal(existsSync(path), false, 'skipped its write');
  hold();
  assert.equal(ingest('SessionStart', { session_id: sid, cwd: project, source: 'startup' }, { env: { ...env, CLAUDE_PID: '4242', CLAUDE_PROJECT_DIR: project } }).ok, true);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).process.claudePid, 4242);
  assert.equal(existsSync(join(dir, 'sessions', `${sid}.lock`)), false, 'released');
});

test('core 1, two threads: a hook and the status line at the same moment never drop the hook\'s pid', async (t) => {
  const { dir, env } = tempState(t);
  const project = mkdtempSync(join(tmpdir(), 'smartzone-race-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const worker = new URL('./kit/ingest-worker.mjs', import.meta.url);
  const start = (flag, kind, input, extraEnv = {}) => {
    const w = new Worker(worker, { workerData: { flag, kind, input, env: { ...env, ...extraEnv } } });
    return new Promise((resolve, reject) => { w.once('message', resolve); w.once('error', reject); });
  };
  let lost = 0;
  const pairs = 30;
  for (let i = 0; i < pairs; i++) {
    const sid = `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const flag = new Int32Array(new SharedArrayBuffer(4));
    const results = [
      start(flag, 'SessionStart', { session_id: sid, cwd: project, source: 'clear' }, { CLAUDE_PID: '4242', CLAUDE_PROJECT_DIR: project }),
      start(flag, 'statusline', { session_id: sid, cwd: project, workspace: { project_dir: project } }),
    ];
    await new Promise((r) => setTimeout(r, 150)); // both workers loaded and waiting
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    assert.deepEqual(await Promise.all(results), [true, true]);
    const record = JSON.parse(readFileSync(join(dir, 'sessions', `${sid}.json`), 'utf8'));
    if (record.process.claudePid !== 4242) lost++;
  }
  assert.equal(lost, 0, `the pid was lost in ${lost} of ${pairs} pairs`);
});

test('R076: a watcher lock whose pid now belongs to another process (another start key) clears; the same key does not', (t) => {
  const { dir } = tempState(t);
  const plant = (startedAt) => writeFileSync(join(dir, 'watcher.lock'), JSON.stringify({ pid: process.pid + 1, startedAt, token: 'w' }), { mode: 0o600 });
  const opts = { isGone: alive, maxAgeMs: Infinity, startedAt: 'proc:me', startKeyOf: () => 'proc:now' };
  plant('proc:now');
  assert.equal(acquireLock(dir, 'watcher.lock', opts), undefined, 'same start key: the watcher still runs');
  plant(null);
  assert.equal(acquireLock(dir, 'watcher.lock', opts), undefined, 'no stored key: kept, as before');
  assert.equal(acquireLock(dir, 'watcher.lock', { ...opts, startKeyOf: () => undefined }), undefined, 'unknown key: kept');
  plant('proc:old');
  const release = acquireLock(dir, 'watcher.lock', opts);
  assert.equal(typeof release, 'function', 'the pid was reused: taken');
  assert.equal(JSON.parse(readFileSync(join(dir, 'watcher.lock'), 'utf8')).startedAt, 'proc:me');
  release();
});

test('R076: the watcher records its start key on Linux only', async () => {
  const { watcherLockOptions } = await import('../watcher/watch.mjs');
  const linux = watcherLockOptions('linux', (pid) => ({ key: `proc:${pid}`, at: 0 }));
  assert.equal(linux.startedAt, `proc:${process.pid}`);
  assert.equal(linux.startKeyOf(42), 'proc:42');
  assert.deepEqual(watcherLockOptions('win32'), { maxAgeMs: Infinity });
  assert.deepEqual(watcherLockOptions('darwin'), { maxAgeMs: Infinity });
});

test('GML-S09 day one finding: taking over a stale lock leaves the new lock and no .stale. file', (t) => {
  const { dir } = tempState(t);
  const locks = () => readdirSync(dir).filter((n) => n.includes('.lock'));
  // A lock whose holder is gone, and an empty one older than 2 s.
  for (const [content, opts] of [[JSON.stringify({ pid: 4242, startedAt: null, token: 'dead' }), { isGone: () => true }], ['', { isGone: alive, now: () => Date.now() + 3000 }]]) {
    writeFileSync(join(dir, 'g.lock'), content, { mode: 0o600 });
    const release = acquireLock(dir, 'g.lock', opts);
    assert.equal(typeof release, 'function');
    assert.deepEqual(locks(), ['g.lock']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'g.lock'), 'utf8')).pid, process.pid, 'the new lock is ours');
    release();
    assert.deepEqual(locks(), []);
  }
});
