import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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

test('R04 a parent that others can write to without the sticky bit is refused; with sticky it passes', { skip }, (t) => {
  const parent = sandbox(t);
  const shared = join(parent, 'Shared');
  mkdirSync(join(shared, 'Board'), { recursive: true });
  chmodSync(join(shared, 'Board'), 0o700);
  chmodSync(shared, 0o777);
  const error = opened(join(shared, 'Board'));
  assert.ok(error instanceof StoreError);
  assert.match(error.message, /^Other users can change a parent folder \(/);
  chmodSync(shared, 0o1777);
  assert.equal(opened(join(shared, 'Board')), true);
});

test('R05 a folder owned by another user is refused', { skip: skip || (process.getuid?.() === 0 ? 'SKIP running as root' : false) }, () => {
  const result = verifyPosixChain(['usr'], posixChainView());
  assert.deepEqual(result, { ok: false, reason: 'not-owned', at: '/usr' });
});

test('R06 macOS: a case variant of the board folder is refused with the exact-case message', {
  skip: 'SKIP: macOS is on hold (kept for when Joshua resumes macOS)',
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
