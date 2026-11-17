import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openBoard } from '../src/board.ts';
import { boardFileMessage, boardFileRule, posixChainView } from '../src/platform.ts';

// GML-12 (design 3.6): board file modes on POSIX. The rule table runs everywhere; the real-filesystem cases run on Linux.

const skip = process.platform === 'linux' ? false
  : process.platform === 'darwin' ? 'SKIP darwin: macOS is on hold' : 'SKIP win32: POSIX file modes (rule table covered by B01)';

function sandbox(t: { after(fn: () => void): void }): string {
  const parent = mkdtempSync(join(tmpdir(), 'kfg-gml12-'));
  chmodSync(parent, 0o700);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const board = join(parent, 'Board');
  mkdirSync(board, { mode: 0o700 });
  chmodSync(board, 0o700);
  return board;
}
const mode = (file: string) => statSync(file).mode & 0o7777;

test('B01 the board file rule: owner only, never others-writable, group-writable only for a private group', () => {
  const view = (privateGroup: boolean) => ({ uid: 1000, privateGroup: () => privateGroup });
  const file = (uid: number, fileMode: number) => ({ uid, gid: 1000, mode: 0o100000 | fileMode });
  assert.equal(boardFileRule(file(1000, 0o600), view(false)), undefined);
  assert.equal(boardFileRule(file(1000, 0o644), view(false)), undefined);
  assert.equal(boardFileRule(file(1001, 0o600), view(true)), 'not-owned');
  assert.equal(boardFileRule(file(1000, 0o602), view(true)), 'shared');
  assert.equal(boardFileRule(file(1000, 0o620), view(false)), 'shared');
  assert.equal(boardFileRule(file(1000, 0o620), view(true)), undefined);
  assert.equal(boardFileMessage('shared', '/home/a/Board/glance.sqlite'),
    "Other users can change a board file. Fix it with: chmod g-w,o-w '/home/a/Board/glance.sqlite'");
  assert.equal(boardFileMessage('not-owned', '/x'), 'A board file belongs to another user.');
});

test('B02 a new board file is created readable only by the user', { skip }, (t) => {
  const root = sandbox(t);
  const previous = process.umask(0o000); // even with no umask, the board stays private
  try {
    const board = openBoard(root);
    try { assert(!('error' in board.initialize({ kind: 'blank', name: 'Mode check' }))); } finally { board.close(); }
  } finally { process.umask(previous); }
  assert.equal(mode(join(root, 'glance.sqlite')), 0o600);
});

test('B03 SQLite gives the rollback journal the board file mode', { skip }, (t) => {
  const root = sandbox(t);
  const board = openBoard(root);
  try { assert(!('error' in board.initialize({ kind: 'blank', name: 'Journal mode' }))); } finally { board.close(); }
  // A scratch copy, so the real board is never written outside Glance.
  const copy = join(root, '..', 'copy.sqlite');
  copyFileSync(join(root, 'glance.sqlite'), copy);
  chmodSync(copy, 0o600);
  const previous = process.umask(0o000);
  const db = new DatabaseSync(copy);
  try {
    db.exec('BEGIN IMMEDIATE; CREATE TABLE probe(x)');
    assert.equal(mode(copy + '-journal'), 0o600);
    db.exec('ROLLBACK');
  } finally { db.close(); process.umask(previous); }
});

test('B04 an existing board file that other users can change is refused with the chmod hint', { skip }, (t) => {
  const root = sandbox(t);
  const file = join(root, 'glance.sqlite');
  const created = openBoard(root);
  try { assert(!('error' in created.initialize({ kind: 'blank', name: 'Shared check' }))); } finally { created.close(); }
  const read = () => {
    const board = openBoard(root);
    try { return board.read(); } finally { board.close(); }
  };
  assert(!('error' in read()));
  const hint = "Other users can change a board file. Fix it with: chmod g-w,o-w '" + file + "'";
  chmodSync(file, 0o606);
  const others = read();
  assert('error' in others && others.error.code === 'RECOVERY_REQUIRED', JSON.stringify(others));
  assert.equal(others.error.message, hint);
  chmodSync(file, 0o620);
  const group = read();
  const privateGroup = posixChainView().privateGroup(statSync(file).gid);
  if (privateGroup) assert(!('error' in group), 'group-writable is allowed for the private group');
  else assert('error' in group && group.error.message === hint, JSON.stringify(group));
  t.diagnostic('private group here: ' + privateGroup);
  chmodSync(file, 0o600);
  assert(!('error' in read()));
});
