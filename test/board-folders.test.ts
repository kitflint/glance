// GML-U10: a board can list the project folders it tracks. Optional, kept in a private backup, never in a public report,
// refused unless absolute, and a board without it is unchanged.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openBoard } from '../src/board.ts';
import type { Failure, Initialized } from '../src/board.ts';

const marker = 'KFG_PRIVATE_FOLDER_';
const winFolder = 'D:\\' + marker + 'app';
const posixFolder = '/home/' + marker + 'me/app';

function ok<T extends object>(result: T | Failure): T {
  assert(!('error' in result), JSON.stringify(result));
  return result as T;
}

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-folders-'));
  const board = openBoard(root);
  t.after(() => { board.close(); rmSync(root, { recursive: true, force: true }); });
  const saved = ok(board.initialize({ kind: 'blank', name: 'Folders' })) as Initialized;
  const edit = (from: Initialized, fields: object) =>
    board.change({ boardId: from.snapshot.boardId, expectedVersion: from.version, operation: { type: 'project.edit', fields } });
  return { board, saved, edit };
}

test('a board without folders has no folders key; folders round-trip through an edit and a reopen', (t) => {
  const { board, saved, edit } = fixture(t);
  assert.equal(Object.hasOwn(saved.snapshot.project, 'folders'), false);
  ok(edit(saved, { goal: 'unchanged otherwise' }));
  const after = ok(board.read()) as Initialized;
  assert.equal(Object.hasOwn(after.snapshot.project, 'folders'), false, 'other edits never add the key');
  ok(edit(after, { folders: [winFolder, posixFolder] }));
  assert.deepEqual((ok(board.read()) as Initialized).snapshot.project.folders, [winFolder, posixFolder]);
});

test('relative, duplicate, control-character, too long and too many folders are refused', (t) => {
  const { saved, edit } = fixture(t);
  const code = (fields: object) => (edit(saved, fields) as Failure).error?.code;
  // Branch review H1: network and device paths are refused, whatever the slash direction.
  for (const bad of [['relative/app'], ['app'], ['C:app'], [winFolder, winFolder], ['/a\tb'], [''], [42],
    ['\\\\server\\share\\app'], ['\\\\.\\pipe\\x'], ['\\\\?\\C:\\x'], ['//host/share'], ['\\/host/share'], ['/\\host\\share']]) {
    assert.equal(code({ folders: bad }), 'INVALID_INPUT', JSON.stringify(bad));
  }
  assert.equal(code({ folders: ['/' + 'x'.repeat(1024)] }), 'LIMIT_REACHED');
  assert.equal(code({ folders: Array.from({ length: 21 }, (_, i) => '/p' + i) }), 'LIMIT_REACHED');
  assert.equal(code({ folders: ['D:/work/app', '/home/me/app'] }), undefined, 'local drive and POSIX paths are kept');
});

test('a private backup keeps the folders; the public report never carries them', (t) => {
  const { board, saved, edit } = fixture(t);
  ok(edit(saved, { folders: [winFolder, posixFolder] }));
  const current = ok(board.read()) as Initialized;
  const backup = ok(board.exportCurrentBackup(current.version));
  assert.deepEqual(JSON.parse(backup.backupJson).snapshot.project.folders, [winFolder, posixFolder]);
  const pack = ok(board.preparePublicReport({ expectedVersion: current.version, labels: { project: null, tasks: [], milestones: [], workstreams: [] } }));
  for (const artifact of [JSON.stringify(pack.report), pack.html, pack.markdown, pack.publicJson]) {
    assert.equal(artifact.includes(marker), false);
  }
  const restoreRoot = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-folders-restore-'));
  const restored = openBoard(restoreRoot);
  t.after(() => { restored.close(); rmSync(restoreRoot, { recursive: true, force: true }); });
  const copy = ok(restored.initialize({ kind: 'import', identity: 'new', backup: JSON.parse(backup.backupJson) })) as Initialized;
  assert.deepEqual(copy.snapshot.project.folders, [winFolder, posixFolder]);
});
