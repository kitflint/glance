
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openBoard, openBoardReader } from '../src/board.ts';
import type { Failure, Initialized, Changed } from '../src/board.ts';
import { SqliteStore } from '../src/store.ts';

type OwnedFixtures = { roots: string[]; boards: ReturnType<typeof openBoard>[] };

function storeTest(name: string, exercise: (t: TestContext, owned: OwnedFixtures) => void | Promise<void>) {
  test(name, { timeout: 60_000 }, async (t) => {
    const owned: OwnedFixtures = { roots: [], boards: [] };
    let passed = false;
    try {
      await exercise(t, owned);
      passed = true;
    } finally {
      let allClosed = true;
      for (const board of owned.boards.reverse()) {
        const close = board.close();
        allClosed = allClosed && ('closed' in close || close.error.code === 'CLOSED');
      }
      for (const root of owned.roots) {
        if (passed && allClosed) rmSync(root, { recursive: true });
        else t.diagnostic('Retained store fixture: ' + root);
      }
      if (passed) assert(allClosed, 'A board fixture did not close.');
    }
  });
}

function fixture(owned: OwnedFixtures) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-store-'));
  owned.roots.push(root);
  return { root, file: join(root, 'glance.sqlite') };
}

function ok<T>(result: T | Failure): T {
  assert(!('error' in (result as object)), JSON.stringify(result));
  return result as T;
}

function errorCode(result: object): string | undefined {
  return 'error' in result ? (result as Failure).error.code : undefined;
}

function edit(from: Initialized, goal: string) {
  return { boardId: from.snapshot.boardId, expectedVersion: from.version, operation: { type: 'project.edit', fields: { goal } } };
}

function openTracked(owned: OwnedFixtures, root: string) {
  const board = openBoard(root);
  owned.boards.push(board);
  return board;
}

function rawUpdate(file: string, apply: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file);
  try { apply(db); } finally { db.close(); }
}

function childExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      reject(new Error('Owned fixture worker did not exit'));
    }, 3000);
    const onExit = () => { clearTimeout(timer); resolve(); };
    child.once('exit', onExit);
  });
}

function worker(root: string) {
  const file = fileURLToPath(new URL('./fixtures/store-worker.ts', import.meta.url));
  const child = fork(file, [root], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let counter = 0;
  function send(operation: 'read' | 'change' | 'close', command?: unknown): Promise<unknown> {
    const requestId = ++counter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Store worker response timed out')), 4000);
      const onMessage = (message: { requestId: number; result: unknown }) => {
        if (message.requestId === requestId) finish(undefined, message.result);
      };
      const onExit = () => finish(new Error('Store worker exited before replying'));
      const finish = (error?: Error, result?: unknown) => {
        clearTimeout(timer);
        child.removeListener('message', onMessage);
        child.removeListener('exit', onExit);
        child.removeListener('error', finish);
        if (error) reject(error); else resolve(result);
      };
      child.on('message', onMessage);
      child.once('exit', onExit);
      child.once('error', finish);
      child.send({ requestId, operation, command }, (error) => { if (error) finish(error); });
    });
  }
  return {
    send,
    async close() {
      try {
        if (child.connected) {
          const result = await send('close');
          assert.deepEqual(result, { closed: true });
        }
        await childExit(child);
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await childExit(child);
        throw error;
      }
      assert.equal(child.exitCode, 0);
    },
  };
}

storeTest('one current and one predecessor survive close and reopen', (t, owned) => {
  const { root } = fixture(owned);
  const board = openTracked(owned, root);
  const start = ok(board.initialize({ kind: 'blank', name: 'Durable' }));
  const saved = ok(board.change(edit(start, 'Second version')));
  board.close();
  const reopened = openTracked(owned, root);
  const read = ok(reopened.read());
  assert(read.initialized);
  assert.equal(read.version, saved.version);
  assert.deepEqual(read.snapshot, saved.snapshot);
  const recovery = ok(reopened.recoverySnapshot());
  assert(recovery.available);
  assert.equal(recovery.sourceVersion, start.version);
});

storeTest('two independent writers share the same optimistic version', async (t, owned) => {
  const { root } = fixture(owned);
  const board = openTracked(owned, root);
  const start = ok(board.initialize({ kind: 'blank', name: 'Concurrent' }));
  board.close();
  const left = worker(root);
  const right = worker(root);
  try {
    const results = await Promise.all([
      left.send('change', edit(start, 'Left')),
      right.send('change', edit(start, 'Right')),
    ]) as (Changed | Failure)[];
    const success = results.filter((result) => 'committed' in result && result.committed);
    const refused = results.filter((result) => errorCode(result));
    assert.equal(success.length, 1);
    assert.equal(refused.length, 1);
    assert(['REVISION_CONFLICT', 'BOARD_BUSY'].includes(errorCode(refused[0]) ?? ''));
    const saved = ok(openTracked(owned, root).read());
    assert(saved.initialized);
    assert.equal(saved.snapshot.revision, 2);
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
});

storeTest('a successful writer returns its own revision after an intervening commit', (t, owned) => {
  const { root } = fixture(owned);
  const board = openTracked(owned, root);
  const other = openTracked(owned, root);
  const first = ok(board.initialize({ kind: 'blank', name: 'Two writers' }));
  const commit = SqliteStore.prototype.commit;
  let intervened = false;
  t.mock.method(SqliteStore.prototype, 'commit', function (this: SqliteStore) {
    commit.call(this);
    if (intervened) return;
    intervened = true;
    const head = ok(other.read());
    assert(head.initialized);
    assert.equal(ok(other.change(edit(head, 'Later writer'))).snapshot.revision, 3);
  });
  const own = ok(board.change(edit(first, 'Original writer')));
  assert.equal(own.snapshot.revision, 2);
  assert.equal(own.snapshot.project.goal, 'Original writer');
  const head = ok(board.read());
  assert(head.initialized);
  assert.equal(head.snapshot.project.goal, 'Later writer');
});

storeTest('rollback, lost commit response and uncertain original closure have distinct outcomes', (t, owned) => {
  const { root } = fixture(owned);
  const board = openTracked(owned, root);
  const start = ok(board.initialize({ kind: 'blank', name: 'Outcomes' }));
  const stage = SqliteStore.prototype.stage;
  const stagedFault = t.mock.method(SqliteStore.prototype, 'stage', function (this: SqliteStore, ...args: Parameters<typeof stage>) {
    stage.call(this, ...args);
    throw new Error('Synthetic write-path failure');
  });
  assert.equal(errorCode(board.change(edit(start, 'Rollback'))), 'IO_NOT_COMMITTED');
  stagedFault.mock.restore();
  assert.deepEqual(board.read(), start);

  const commit = SqliteStore.prototype.commit;
  const lost = t.mock.method(SqliteStore.prototype, 'commit', function (this: SqliteStore) {
    commit.call(this);
    throw new Error('Synthetic lost commit result');
  });
  const committed = ok(board.change(edit(start, 'Reconciled')));
  assert.equal(committed.snapshot.revision, 2);
  lost.mock.restore();

  const commitFault = t.mock.method(SqliteStore.prototype, 'commit', () => { throw new Error('Synthetic uncertain commit'); });
  const closeFault = t.mock.method(SqliteStore.prototype, 'close', () => { throw new Error('Synthetic uncertain close'); });
  assert.equal(errorCode(board.change(edit(committed, 'Held'))), 'IO_OUTCOME_UNKNOWN');
  closeFault.mock.restore();
  commitFault.mock.restore();
  assert.equal(errorCode(board.read()), 'IO_OUTCOME_UNKNOWN');
  assert.equal(errorCode(board.change(edit(committed, 'Still held'))), 'IO_OUTCOME_UNKNOWN');
});

storeTest('cold recovery freezes a validated predecessor and restores into a fresh generation', (t, owned) => {
  const { root, file } = fixture(owned);
  const original = openTracked(owned, root);
  const first = ok(original.initialize({ kind: 'sample' }));
  const latest = ok(original.change(edit(first, 'Latest')));
  original.close();
  rawUpdate(file, (db) => db.exec("UPDATE state SET sha256='wrong' WHERE slot=1"));
  const cold = openTracked(owned, root);
  const failed = cold.read();
  assert.equal(errorCode(failed), 'RECOVERY_REQUIRED');
  assert('recoveryAvailable' in failed && failed.recoveryAvailable);
  const cached = ok(cold.recoverySnapshot());
  assert(cached.available);
  assert.equal(cached.sourceVersion, first.version);
  // Renaming after positive closure also makes any attempted reopen fail.
  const held = join(root, 'original-evidence.sqlite');
  renameSync(file, held);
  assert.deepEqual(cold.recoverySnapshot(), cached);
  assert.equal(errorCode(cold.change(edit(latest, 'Refused'))), 'RECOVERY_REQUIRED');
  const newRoot = fixture(owned).root;
  const restored = ok(openTracked(owned, newRoot).initialize({
    kind: 'import', backup: JSON.parse(cached.backupJson), identity: 'restore',
  }));
  assert.equal(restored.snapshot.boardId, first.snapshot.boardId);
  assert.notEqual(restored.version, first.version);
  assert.equal(restored.snapshot.revision, 1);
  assert.deepEqual(restored.snapshot.evidence, first.snapshot.evidence);
});

storeTest('an unrelated predecessor is unavailable and a persisted WAL mode is refused without conversion', (t, owned) => {
  const { root, file } = fixture(owned);
  const board = openTracked(owned, root);
  const start = ok(board.initialize({ kind: 'blank', name: 'Identity' }));
  ok(board.change(edit(start, 'Second')));
  board.close();
  const unrelated = { ...start.snapshot, boardId: 'b_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
  const bytes = JSON.stringify(unrelated);
  rawUpdate(file, (db) => {
    db.prepare("UPDATE state SET document=?, sha256=? WHERE slot=2").run(bytes, createHash('sha256').update(bytes).digest('hex'));
    db.exec("UPDATE state SET sha256='wrong' WHERE slot=1");
  });
  const cold = openTracked(owned, root);
  assert.equal(errorCode(cold.read()), 'RECOVERY_REQUIRED');
  assert.deepEqual(cold.recoverySnapshot(), { available: false });
  cold.close();

  const wal = fixture(owned);
  const valid = openTracked(owned, wal.root);
  ok(valid.initialize({ kind: 'blank', name: 'Wrong mode' }));
  valid.close();
  rawUpdate(wal.file, (db) => { db.exec('PRAGMA journal_mode=WAL'); });
  const before = readFileSync(wal.file);
  assert.equal(errorCode(openTracked(owned, wal.root).read()), 'RECOVERY_REQUIRED');
  assert.deepEqual(readFileSync(wal.file), before);
});

storeTest('a corrupt SQLite file requires recovery and preserves its original bytes', (t, owned) => {
  const { root, file } = fixture(owned);
  const original = Buffer.alloc(4096, 0xa5);
  writeFileSync(file, original, { flag: 'wx' });
  const board = openTracked(owned, root);

  const result = board.read();
  assert.equal(errorCode(result), 'RECOVERY_REQUIRED');
  assert('recoveryAvailable' in result && result.recoveryAvailable === false);
  assert.deepEqual(board.recoverySnapshot(), { available: false });
  assert.equal(errorCode(board.initialize({ kind: 'blank', name: 'Do not overwrite' })), 'RECOVERY_REQUIRED');
  assert.deepEqual(board.close(), { closed: true });
  assert.deepEqual(readFileSync(file), original);
});

storeTest('a concurrent writer cannot split a reader capture across two committed versions', (t, owned) => {
  const { root } = fixture(owned);
  const reader = openTracked(owned, root);
  const writer = openTracked(owned, root);
  const start = ok(reader.initialize({ kind: 'blank', name: 'Coherent reader' }));
  const second = ok(writer.change(edit(start, 'Current')));
  const capture = SqliteStore.prototype.capture;
  let interleaved = false;
  const hook = t.mock.method(SqliteStore.prototype, 'capture', function (this: SqliteStore) {
    const rows = capture.call(this);
    if (!interleaved) {
      interleaved = true;
      assert(this.inTransaction());
      assert.equal(errorCode(writer.change(edit(second, 'After reader'))), 'BOARD_BUSY');
    }
    return rows;
  });
  const captured = ok(reader.read());
  assert(captured.initialized && interleaved);
  assert.equal(captured.version, second.version);
  hook.mock.restore();
  const third = ok(writer.change(edit(second, 'After reader')));
  assert.deepEqual(reader.read(), {
    initialized: true, snapshot: third.snapshot, version: third.version, report: third.report,
  });
  const predecessor = ok(reader.recoverySnapshot());
  assert(predecessor.available);
  assert.equal(predecessor.sourceVersion, second.version);
});

// R157 (cycle 39): a first setup that was cut short leaves an empty board file. Fable c39 decisions 8 to 11.
function boardFiles(root: string) {
  return readdirSync(root).sort().map((name) => {
    const file = join(root, name);
    const data = readFileSync(file);
    const stat = lstatSync(file, { bigint: true });
    return { name, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), mtime: stat.mtimeNs, ino: stat.ino };
  });
}

function emptyBoardFile(file: string) {
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
}

/** A rollback journal header as SQLite leaves it beside an empty board file (R157 A1, S2); bytes 28 to 511 zero. */
function journalBytes(size = 512, records = 0, originalPages = 0) {
  const data = Buffer.alloc(size);
  if (size >= 28) {
    data.writeUInt32BE(records, 8);
    data.writeUInt32BE(0x148b88d7, 12);
    data.writeUInt32BE(originalPages, 16);
    data.writeUInt32BE(512, 20);
    data.writeUInt32BE(4096, 24);
  } else {
    data.fill(0);
  }
  return data;
}

/** Ends a child process hard inside a first setup, as R157's t2-c22-kill-child.mjs does: at commit (S2) or before BEGIN (S3). */
function killedSetup(root: string, mode: 'commit' | 'begin') {
  const code = `
    const { SqliteStore } = await import(${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)});
    const { openBoard } = await import(${JSON.stringify(new URL('../src/board.ts', import.meta.url).href)});
    const kill = () => { process.kill(process.pid, 'SIGKILL'); };
    if (process.env.KFG_KILL_AT === 'commit') SqliteStore.prototype.commit = function () { kill(); };
    else { const begin = SqliteStore.prototype.begin; SqliteStore.prototype.begin = function (write) { if (write) kill(); return begin.call(this, write); }; }
    const result = openBoard(process.env.KFG_KILL_ROOT).initialize({ kind: 'blank', name: 'Killed setup' });
    console.log('NOT KILLED: ' + JSON.stringify(result));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, KFG_KILL_ROOT: root, KFG_KILL_AT: mode },
  });
  assert(!child.stdout.includes('NOT KILLED'), child.stdout);
  assert(child.status !== 0 || child.signal === 'SIGKILL', JSON.stringify({ status: child.status, signal: child.signal, stderr: child.stderr }));
}

function setUpAgain(owned: OwnedFixtures, root: string, name: string) {
  const before = lstatSync(join(root, 'glance.sqlite'), { bigint: true });
  const board = openTracked(owned, root);
  const made = ok(board.initialize({ kind: 'blank', name }));
  const after = lstatSync(join(root, 'glance.sqlite'), { bigint: true });
  assert.equal(after.ino, before.ino, 'setup keeps the same board file');
  assert.equal(after.dev, before.dev, 'setup keeps the same board file');
  assert.deepEqual(board.close(), { closed: true });
  const reopened = openTracked(owned, root);
  const read = ok(reopened.read());
  assert(read.initialized);
  assert.equal(read.snapshot.boardId, made.snapshot.boardId);
  assert.equal(read.version, made.version);
  return made;
}

storeTest('R157 a: a 0-byte board file with nothing else reads as not set up and changes no file', (t, owned) => {
  const { root, file } = fixture(owned);
  emptyBoardFile(file);
  const before = boardFiles(root);
  assert.deepEqual(openTracked(owned, root).read(), { initialized: false });
  assert.deepEqual(openTracked(owned, root).read(), { initialized: false });
  assert.deepEqual(boardFiles(root), before);
});

storeTest('R157 b: setup runs again on a 0-byte board file and keeps the same file', (t, owned) => {
  const { root, file } = fixture(owned);
  emptyBoardFile(file);
  setUpAgain(owned, root, 'Set up again');
  assert.deepEqual(readdirSync(root).sort(), ['glance.sqlite']);
});

for (const [mode, state] of [['commit', 'S2'], ['begin', 'S3']] as const) {
  storeTest(`R157 c: a first setup killed ${mode === 'commit' ? 'at commit' : 'before BEGIN'} (${state}) reads as not set up and can be set up again`, (t, owned) => {
    const { root } = fixture(owned);
    killedSetup(root, mode);
    const left = boardFiles(root);
    assert.equal(left[0].name, 'glance.sqlite');
    assert.equal(left[0].bytes, 0);
    if (state === 'S2') {
      assert.deepEqual(left.map((entry) => entry.name), ['glance.sqlite', 'glance.sqlite-journal']);
      assert(left[1].bytes >= 28, 'the killed setup left its rollback journal');
    } else {
      assert.deepEqual(left.map((entry) => entry.name), ['glance.sqlite']);
    }
    assert.deepEqual(openTracked(owned, root).read(), { initialized: false });
    assert.deepEqual(boardFiles(root), left, 'a read leaves both files as they are');
    setUpAgain(owned, root, 'After a killed setup');
  });
}

for (const [label, journal] of [
  ['original size 1', journalBytes(512, 0, 1)],
  ['27 bytes', journalBytes(27)],
  ['record count 1', journalBytes(512, 1, 0)],
] as const) {
  storeTest(`R157 d: a journal with ${label} beside a 0-byte file keeps today's refusals`, (t, owned) => {
    const { root, file } = fixture(owned);
    emptyBoardFile(file);
    writeFileSync(file + '-journal', journal, { flag: 'wx', mode: 0o600 });
    const before = boardFiles(root);
    assert.equal(errorCode(openTracked(owned, root).initialize({ kind: 'blank', name: 'Refused' })), 'ALREADY_EXISTS');
    assert.deepEqual(boardFiles(root), before, 'setup changes no file');
    const read = openTracked(owned, root).read();
    assert.equal(errorCode(read), 'RECOVERY_REQUIRED', JSON.stringify(read));
    const main = boardFiles(root).find((entry) => entry.name === 'glance.sqlite');
    assert.deepEqual(main, before[0], 'the board file stays byte for byte');
  });
}

storeTest('R157 e: a 1-byte board file and a SQLite file with another application id keep today\'s refusals', (t, owned) => {
  const one = fixture(owned);
  writeFileSync(one.file, 'x', { flag: 'wx', mode: 0o600 });
  const other = fixture(owned);
  rawUpdate(other.file, (db) => db.exec('PRAGMA page_size=4096; PRAGMA journal_mode=DELETE; PRAGMA application_id=7; CREATE TABLE other(x)'));
  for (const { root } of [one, other]) {
    const before = boardFiles(root);
    assert.equal(errorCode(openTracked(owned, root).read()), 'RECOVERY_REQUIRED');
    assert.equal(errorCode(openTracked(owned, root).initialize({ kind: 'blank', name: 'Refused' })), 'ALREADY_EXISTS');
    assert.deepEqual(boardFiles(root), before);
  }
});

for (const sidecar of ['glance.sqlite-wal', 'glance.sqlite-shm']) {
  storeTest(`R157 f: ${sidecar} beside a 0-byte board file stays RECOVERY_REQUIRED`, (t, owned) => {
    const { root, file } = fixture(owned);
    emptyBoardFile(file);
    writeFileSync(join(root, sidecar), '', { flag: 'wx', mode: 0o600 });
    const before = boardFiles(root);
    assert.equal(errorCode(openTracked(owned, root).read()), 'RECOVERY_REQUIRED');
    assert.equal(errorCode(openTracked(owned, root).initialize({ kind: 'blank', name: 'Refused' })), 'ALREADY_EXISTS');
    assert.deepEqual(boardFiles(root), before);
  });
}

storeTest('R157 g: a setup that loses the race to another setup refuses and the other board stays whole', (t, owned) => {
  const { root, file } = fixture(owned);
  emptyBoardFile(file);
  const late = openTracked(owned, root);
  const first = openTracked(owned, root);
  const begin = SqliteStore.prototype.begin;
  const won: { board?: Initialized } = {};
  const hook = t.mock.method(SqliteStore.prototype, 'begin', function (this: SqliteStore, write: boolean) {
    if (write && !won.board) {
      hook.mock.restore();
      won.board = ok(first.initialize({ kind: 'blank', name: 'First to commit' }));
    }
    return begin.call(this, write);
  });
  const refused = late.initialize({ kind: 'blank', name: 'Late setup' });
  hook.mock.restore();
  const winner = won.board;
  assert(winner, 'the other setup ran between the late setup\'s checks and its BEGIN IMMEDIATE');
  assert.deepEqual(refused, { error: { code: 'ALREADY_EXISTS', message: 'A board was created by another process.' } });
  const read = ok(openTracked(owned, root).read());
  assert(read.initialized);
  assert.equal(read.snapshot.boardId, winner.snapshot.boardId);
  assert.deepEqual(read.snapshot, winner.snapshot);
});

// R218 follow-up 1 (Fable c47 decision 7): the store that had the board open asks for recovery (it answered
// IO_NOT_COMMITTED before); the point of the test is still that it never answers "not set up" and removes no file.
storeTest('R157 h: a board that was open and is then cut to 0 bytes is refused on the same store, never not set up', (t, owned) => {
  const { root, file } = fixture(owned);
  const board = openTracked(owned, root);
  ok(board.initialize({ kind: 'blank', name: 'Open board' }));
  assert(ok(board.read()).initialized);
  truncateSync(file, 0);
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = board.read();
    assert(!('initialized' in read), JSON.stringify(read));
    assert.equal(errorCode(read), 'RECOVERY_REQUIRED', JSON.stringify(read));
    assert.equal((read as Failure).recoveryAvailable, false, JSON.stringify(read));
  }
  assert.deepEqual(readdirSync(root), ['glance.sqlite']);
});

storeTest('R218 follow-up 1: a change on the same store after the board file is cut to 0 bytes also asks for recovery', (t, owned) => {
  const { root, file } = fixture(owned);
  const board = openTracked(owned, root);
  ok(board.initialize({ kind: 'blank', name: 'Open board' }));
  const read = ok(board.read());
  assert(read.initialized);
  truncateSync(file, 0);
  const changed = board.change(edit(read, 'After the cut'));
  assert.equal(errorCode(changed), 'RECOVERY_REQUIRED', JSON.stringify(changed));
  assert(!('committed' in changed));
  assert.deepEqual(readdirSync(root), ['glance.sqlite']);
});

storeTest('R218 follow-up 1: a read-only reader that had read the board asks for recovery after the cut (pin)', (t, owned) => {
  const { root, file } = fixture(owned);
  const writer = openTracked(owned, root);
  ok(writer.initialize({ kind: 'blank', name: 'Open board' }));
  assert.deepEqual(writer.close(), { closed: true });
  const reader = openBoardReader(root);
  try {
    assert(ok(reader.read()).initialized);
    truncateSync(file, 0);
    for (let attempt = 0; attempt < 3; attempt++) {
      const read = reader.read();
      assert.equal(errorCode(read), 'RECOVERY_REQUIRED', JSON.stringify(read));
      assert.equal((read as Failure).recoveryAvailable, false, JSON.stringify(read));
    }
  } finally {
    reader.close();
  }
  assert.deepEqual(readdirSync(root), ['glance.sqlite']);
});

// R170 C12 (Fable c49 decision 6): a save that was cut off on a board with content. A reader never opens the board
// beside a journal; a writable open undoes what was written. SQLite leaves a journal that holds no records in place on
// a read, so after a kill at commit (a) only the next saved change removes it.
/** Runs code in a child that must end by its own hard kill, started as killedSetup starts its child. */
function killedChild(root: string, code: string) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, KFG_KILL_ROOT: root },
  });
  assert(!child.stdout.includes('NOT KILLED'), child.stdout);
  assert(child.status !== 0 || child.signal === 'SIGKILL', JSON.stringify({ status: child.status, signal: child.signal, stderr: child.stderr }));
  assert.equal(child.stderr.includes('Error'), false, child.stderr);
}

/** A board with one saved change, closed; returns what a read gives. */
function savedBoard(owned: OwnedFixtures, root: string) {
  const board = openTracked(owned, root);
  ok(board.change(edit(ok(board.initialize({ kind: 'blank', name: 'Board with content' })), 'Saved before the cut')));
  const read = ok(board.read());
  assert(read.initialized);
  assert.deepEqual(board.close(), { closed: true });
  assert.deepEqual(readdirSync(root), ['glance.sqlite']);
  return read;
}

function readOnce(root: string) {
  const reader = openBoardReader(root);
  try { return reader.read(); } finally { reader.close(); }
}

function busyTwice(root: string) {
  const left = boardFiles(root);
  assert.deepEqual(left.map((entry) => entry.name), ['glance.sqlite', 'glance.sqlite-journal']);
  assert.equal(errorCode(readOnce(root)), 'BOARD_BUSY');
  assert.equal(errorCode(readOnce(root)), 'BOARD_BUSY');
  assert.deepEqual(boardFiles(root), left, 'a refused reader changes no file');
}

storeTest('C12 a: a save killed at commit on a board with content keeps the reader busy until a writable open', (t, owned) => {
  const { root } = fixture(owned);
  const saved = savedBoard(owned, root);
  killedChild(root, `
    const { SqliteStore } = await import(${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)});
    const { openBoard } = await import(${JSON.stringify(new URL('../src/board.ts', import.meta.url).href)});
    SqliteStore.prototype.commit = function () { process.kill(process.pid, 'SIGKILL'); };
    const board = openBoard(process.env.KFG_KILL_ROOT);
    const read = board.read();
    const result = board.change({ boardId: read.snapshot.boardId, expectedVersion: read.version,
      operation: { type: 'project.edit', fields: { goal: 'Cut off' } } });
    console.log('NOT KILLED: ' + JSON.stringify(result));`);
  busyTwice(root);
  const writer = openTracked(owned, root);
  const read = ok(writer.read());
  assert(read.initialized);
  assert.deepEqual(read, saved, 'the version from before the killed change');
  assert.deepEqual(readdirSync(root).sort(), ['glance.sqlite', 'glance.sqlite-journal'], 'the read alone leaves a journal without records');
  assert.equal(errorCode(readOnce(root)), 'BOARD_BUSY');
  const changed = ok(writer.change(edit(read, 'Saved after the cut')));
  assert.deepEqual(readdirSync(root), ['glance.sqlite'], 'one saved change removes the journal');
  const fresh = ok(readOnce(root));
  assert(fresh.initialized);
  assert.equal(fresh.version, changed.version);
  assert.equal(fresh.snapshot.project.goal, 'Saved after the cut');
});

storeTest('C12 b: a save killed after pages were written is undone by a writable open', (t, owned) => {
  const { root, file } = fixture(owned);
  const saved = savedBoard(owned, root);
  const [committed] = boardFiles(root);
  killedChild(root, `
    const { DatabaseSync } = await import('node:sqlite');
    const { join } = await import('node:path');
    const db = new DatabaseSync(join(process.env.KFG_KILL_ROOT, 'glance.sqlite'));
    db.exec('PRAGMA cache_size=2; BEGIN IMMEDIATE');
    db.prepare('UPDATE state SET document=? WHERE slot=1').run('x'.repeat(4 * 1024 * 1024));
    process.kill(process.pid, 'SIGKILL');
    console.log('NOT KILLED');`);
  const [cut] = boardFiles(root);
  assert.notEqual(cut.sha256, committed.sha256, 'the killed save had written pages');
  assert(readFileSync(file + '-journal').readUInt32BE(8) > 0, 'the journal holds records');
  busyTwice(root);
  const read = ok(openTracked(owned, root).read());
  assert.deepEqual(read, saved, 'the version from before the killed save');
  assert.deepEqual(readdirSync(root), ['glance.sqlite'], 'the writable read removes the journal');
  const [after] = boardFiles(root);
  assert.equal(after.bytes, committed.bytes);
  assert.deepEqual(ok(readOnce(root)), saved);
});
