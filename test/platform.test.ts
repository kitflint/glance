import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 } from 'node:path';
import { currentPlatform, isWindows, looksLikeRootFor, macOSOnHold, messages, rootPartsFor, startSupported, validRootSyntaxFor } from '../src/platform.ts';

// GML-07: board-root syntax. Both branches are pure, so both run on every system.

test('P01 Windows root syntax keeps the v0.1.0 rule', () => {
  for (const ok of ['C:\\Boards\\Team', 'c:/Boards/Team', 'D:\\', 'C:\\Boards\\Team\\']) {
    assert.equal(validRootSyntaxFor(true, ok), true, ok);
  }
  for (const bad of ['Boards\\Team', '\\\\server\\share\\x', 'C:\\Boards\\Team.', 'C:\\Boards\\Team ', 'C:\\Boards:stream',
    'C:\\Bo\0ards', '/Users/a/Boards', '']) {
    assert.equal(validRootSyntaxFor(true, bad), false, JSON.stringify(bad));
  }
});

test('P02 POSIX root syntax accepts absolute paths and refuses relative, NUL, empty, dot and root-only paths', () => {
  for (const ok of ['/Users/alex/Boards/Team', '/home/alex/Boards/Team/', '/home/alex/Board.', '/home/alex/Board ',
    '/home/alex/My Board', '/home/alex/a:b']) {
    assert.equal(validRootSyntaxFor(false, ok), true, ok);
  }
  for (const bad of ['Boards/Team', './Boards', '/', '//', '/home//alex', '/home/./alex', '/home/../alex', '/home/alex/..',
    '/home/alex//', '/home/al\0ex', 'C:\\Boards', '~/Boards', '']) {
    assert.equal(validRootSyntaxFor(false, bad), false, JSON.stringify(bad));
  }
  assert.equal(validRootSyntaxFor(false, '/' + 'a'.repeat(1023)), true, '1024 bytes is allowed');
  assert.equal(validRootSyntaxFor(false, '/' + 'a'.repeat(1024)), false, 'over 1024 bytes is refused');
  assert.equal(validRootSyntaxFor(false, '/' + 'é'.repeat(512)), false, 'the limit counts bytes, not characters');
});

test('P03 quick start-up shape check per platform', () => {
  assert.equal(looksLikeRootFor(true, 'C:\\x'), true);
  assert.equal(looksLikeRootFor(true, '/x'), false);
  assert.equal(looksLikeRootFor(false, '/x'), true);
  assert.equal(looksLikeRootFor(false, 'C:\\x'), false);
});

test('P04 root parts: Windows branch equals the v0.1.0 store computation', () => {
  for (const selected of ['C:\\Boards\\Team', 'C:\\Boards\\Team\\\\', 'c:/Boards//Team/', 'D:\\']) {
    const normalized = win32.normalize(selected);
    const drive = win32.parse(normalized).root;
    const root = normalized === drive ? drive : normalized.replace(/\\+$/, '');
    assert.deepEqual(rootPartsFor(true, selected), { drive, root, segments: root.slice(drive.length).split('\\').filter(Boolean) });
  }
});

test('P05 root parts on POSIX drop one trailing slash and split segments', () => {
  assert.deepEqual(rootPartsFor(false, '/home/alex/Boards/'), { drive: '/', root: '/home/alex/Boards', segments: ['home', 'alex', 'Boards'] });
  assert.deepEqual(rootPartsFor(false, '/srv'), { drive: '/', root: '/srv', segments: ['srv'] });
});

test('P06 platform gate and messages', () => {
  assert.equal(startSupported(), isWindows || currentPlatform() !== undefined);
  if (process.platform === 'darwin') assert.equal(currentPlatform(), undefined, 'macOS is on hold');
  assert.equal(macOSOnHold, true);
  if (isWindows) {
    assert.equal(messages.usage, 'Usage: npm start [-- [--root <absolute local Windows directory>] [--no-open]]');
    assert.equal(messages.badRoot, 'Select an absolute local Windows directory.');
  } else if (process.platform === 'linux') {
    assert.doesNotMatch(messages.usage + messages.badRoot, /Windows/);
    assert.ok(currentPlatform(), 'Linux CI and Docker runners are supported platforms');
  }
});
