import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openBoard } from '../src/board.ts';
import { posixChainView, verifyPosixChain } from '../src/platform.ts';
import { SqliteStore, StoreError } from '../src/store.ts';

// GML-08 on a real macOS or Linux filesystem. On Windows every case is skipped with a printed reason;
// the same rules run everywhere against a fake filesystem in platform-chain.test.ts.

const posix = process.platform === 'linux'; // macOS is on hold (v0.2.0 is Windows and Linux only)
const skip = posix ? false : process.platform === 'darwin' ? 'SKIP darwin: macOS is on hold' : 'SKIP win32: POSIX filesystem case (covered by platform-chain.test.ts rule tables)';

function segments(path: string): string[] {
  return path.slice(1).split('/');
}

function opened(root: string): StoreError | true {
  try {
    new SqliteStore(root).openExisting();
    return true;
  } catch (error) {
    if (error instanceof StoreError) return error;
    throw error;
  }
}

function sandbox(t: { after(fn: () => void): void }, base = tmpdir()): string {
  const parent = mkdtempSync(join(base, 'kfg-gml08-'));
  chmodSync(parent, 0o700);
  t.after(() => {
    try { chmodSync(parent, 0o700); } catch { /* already gone */ }
    rmSync(parent, { recursive: true, force: true });
  });
  return parent;
}

test('R01 a private board folder opens, and the OS temp folder chain passes (macOS /var link, Linux /tmp sticky)', { skip }, (t) => {
  const parent = sandbox(t);
  const board = join(parent, 'Board');
  mkdirSync(board, { mode: 0o700 });
  chmodSync(board, 0o700);
  assert.equal(opened(board), true);
  const result = verifyPosixChain(segments(board), posixChainView());
  assert.deepEqual(result, { ok: true, root: realpathSync.native(board) });
});

test('R02 a user-made link in the chain or at the root is refused', { skip }, (t) => {
  const parent = sandbox(t);
  const real = join(parent, 'Real');
  mkdirSync(join(real, 'Board'), { recursive: true, mode: 0o700 });
  chmodSync(join(real, 'Board'), 0o700);
  symlinkSync(real, join(parent, 'Link'));
  symlinkSync(join(real, 'Board'), join(parent, 'BoardLink'));
  for (const selected of [join(parent, 'Link', 'Board'), join(parent, 'BoardLink')]) {
    const error = opened(selected);
    assert.ok(error instanceof StoreError, selected);
    assert.equal(error.message, 'The selected directory or a parent is unavailable or redirected.');
  }
});

test('R03 root folder permissions: others-writable refused with the chmod fix; group-writable only for a private group', { skip }, (t) => {
  const parent = sandbox(t);
  const board = join(parent, 'Board');
  mkdirSync(board, { mode: 0o700 });
  const resolved = realpathSync.native(board);
  chmodSync(board, 0o707);
  let error = opened(board);
  assert.ok(error instanceof StoreError);
  assert.equal(error.message, "Other users can change the selected directory. Fix it with: chmod g-w,o-w '" + resolved + "'");
  chmodSync(board, 0o770);
  const view = posixChainView();
  const isPrivate = view.privateGroup(process.getgid!());
  error = opened(board);
  if (isPrivate) assert.equal(error, true, 'group-writable with the user private group is allowed');
  else assert.ok(error instanceof StoreError && /chmod g-w,o-w/.test(error.message), 'group-writable with a shared group is refused');
  t.diagnostic(`primary group private: ${isPrivate} (${process.platform})`);
  chmodSync(board, 0o700);
  assert.equal(opened(board), true);
});

test('R04 a parent others can write to is refused unless it is sticky and root-owned (R017 F1); /tmp passes in R01', { skip }, (t) => {
  const parent = sandbox(t);
  const shared = join(parent, 'Shared');
  mkdirSync(join(shared, 'Board'), { recursive: true });
  chmodSync(join(shared, 'Board'), 0o700);
  for (const mode of [0o777, 0o1777]) {
    chmodSync(shared, mode);
    const error = opened(join(shared, 'Board'));
    assert.ok(error instanceof StoreError, mode.toString(8));
    assert.match(error.message, /^Other users can change a parent folder \(/);
  }
  chmodSync(shared, 0o700);
  assert.equal(opened(join(shared, 'Board')), true);
});

// R07 needs a folder owned by another account, which only root can make. The Linux Docker run creates one in a root-only
// setup step and passes its path in KFG_FOREIGN_PARENT_BOARD; the test itself runs as the ordinary user.
const foreign = process.env.KFG_FOREIGN_PARENT_BOARD;
test('R07 a board folder under a parent owned by another user is refused (R017 F1)', {
  skip: skip || (!foreign ? 'SKIP: needs KFG_FOREIGN_PARENT_BOARD (a board under another account\'s folder, set by the Linux Docker run)' : false),
}, () => {
  const error = opened(foreign!);
  assert.ok(error instanceof StoreError);
  assert.match(error.message, /^Other users can change a parent folder \(/);
  const result = verifyPosixChain(segments(foreign!), posixChainView());
  assert.equal(result.ok === false && result.reason, 'parent-shared');
});

function initialized(root: string): void {
  const board = openBoard(root);
  try { assert(!('error' in board.initialize({ kind: 'blank', name: 'Attack check' }))); } finally { board.close(); }
}

test('R08 a hard-linked board file is refused (R017 F8)', { skip }, (t) => {
  const parent = sandbox(t);
  const board = join(parent, 'Board');
  mkdirSync(board, { mode: 0o700 });
  chmodSync(board, 0o700);
  initialized(board);
  assert.equal(opened(board), true);
  linkSync(join(board, 'glance.sqlite'), join(parent, 'copy.sqlite'));
  const error = opened(board);
  assert.ok(error instanceof StoreError);
  assert.equal(error.message, 'A board file is redirected or has an unsupported identity.');
});

test('R09 a board folder replaced while open is refused on the next operation (R017 F8)', { skip }, (t) => {
  const parent = sandbox(t);
  const board = join(parent, 'Board');
  mkdirSync(board, { mode: 0o700 });
  chmodSync(board, 0o700);
  initialized(board);
  const store = new SqliteStore(board, 'read-only');
  const open = openBoard(board);
  try {
    assert.equal(store.openExisting(), true, 'the store opens before the swap');
    const first = open.read();
    assert(!('error' in first), 'the board reads before the swap');
    renameSync(board, join(parent, 'Moved'));
    mkdirSync(board, { mode: 0o700 });
    chmodSync(board, 0o700);
    copyFileSync(join(parent, 'Moved', 'glance.sqlite'), join(board, 'glance.sqlite'));
    // The store pinned the folder's identity: the exact check that fires is the folder identity, not a file check.
    assert.throws(() => store.openExisting(), (error: unknown) =>
      error instanceof StoreError && error.code === 'RECOVERY_REQUIRED' && error.message === 'The selected directory identity changed.');
    const after = open.read();
    assert('error' in after, 'the swapped folder is not read through the board either');
    assert.equal(after.error.code, 'RECOVERY_REQUIRED');
    t.diagnostic(`board-level message after the swap: ${after.error.message}`);
  } finally { open.close(); store.close(); }
});

test('R05 a folder owned by another user is refused', { skip: skip || (process.getuid?.() === 0 ? 'SKIP running as root' : false) }, () => {
  const result = verifyPosixChain(['usr'], posixChainView());
  assert.deepEqual(result, { ok: false, reason: 'not-owned', at: '/usr' });
});

test('R06 macOS: a case variant of the board folder is refused with the exact-case message', {
  skip: 'SKIP: macOS is on hold (kept for when the owner resumes macOS)',
}, (t) => {
  const parent = sandbox(t, homedir());
  const board = join(parent, 'CaseBoard');
  mkdirSync(board, { mode: 0o700 });
  chmodSync(board, 0o700);
  const variant = join(parent, 'caseboard');
  const error = opened(variant);
  t.diagnostic(`realpath of the variant: ${realpathSync.native(variant)}`);
  if (realpathSync.native(variant) === variant) {
    // realpath kept the typed case: same dev/ino, nothing unsafe passes (design 3.3). Recorded, not failed.
    assert.equal(error, true);
  } else {
    assert.ok(error instanceof StoreError);
    assert.equal(error.message, "Use the folder's exact letter case, as shown in Finder.");
  }
});
