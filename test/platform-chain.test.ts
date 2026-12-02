import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindingKeyFor, bindingRootFor, boardFileMessage, chainMessage, chmodHint, privateGroupFrom, sameCanonicalFor, verifyPosixChain,
} from '../src/platform.ts';
import type { ChainView, NodeInfo } from '../src/platform.ts';

// GML-08: the POSIX root-chain rules (design 3.2, 3.3; Grok Bot notes A, B, E) against a fake filesystem,
// so every rule runs on every system. Real-filesystem cases are in posix-chain.test.ts.

const me = 501;
const dir = (uid: number, mode: number, gid = 20): NodeInfo => ({ isDirectory: true, isSymbolicLink: false, uid, gid, mode });
const link = (uid: number): NodeInfo => ({ isDirectory: false, isSymbolicLink: true, uid, gid: 0, mode: 0o755 });

function view(nodes: Record<string, NodeInfo>, links: Record<string, string> = {}, privateGid?: number,
  realOverride: Record<string, string> = {}): ChainView {
  return {
    lstat: (name) => nodes[name],
    realpath(name) {
      if (realOverride[name]) return realOverride[name];
      for (const [from, to] of Object.entries(links)) {
        if (name === from || name.startsWith(from + '/')) return to + name.slice(from.length);
      }
      if (!nodes[name]) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return name;
    },
    uid: me,
    privateGroup: (gid) => gid === privateGid,
  };
}

const home = {
  '/': dir(0, 0o755), '/Users': dir(0, 0o755), '/Users/alex': dir(me, 0o750), '/Users/alex/Boards': dir(me, 0o700),
};

test('C01 a plain home board is allowed and kept as given', () => {
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(home)), { ok: true, root: '/Users/alex/Boards' });
});

test('C02 a root-owned OS link above the root is followed, and the resolved root is kept (macOS /var)', () => {
  const nodes = {
    '/': dir(0, 0o755), '/var': link(0), '/private': dir(0, 0o755), '/private/var': dir(0, 0o755),
    '/private/var/folders': dir(0, 0o755), '/private/var/folders/x': dir(me, 0o700),
  };
  const result = verifyPosixChain(['var', 'folders', 'x'], view(nodes, { '/var': '/private/var' }));
  assert.deepEqual(result, { ok: true, root: '/private/var/folders/x' });
});

test('C03 links are refused when made by a user, when the parent is not root-owned or shared, or at the root itself', () => {
  const userLink = { ...home, '/Users/alex/Link': link(me), '/Users/alex/Real': dir(me, 0o700), '/Users/alex/Real/B': dir(me, 0o700) };
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Link', 'B'], view(userLink, { '/Users/alex/Link': '/Users/alex/Real' })),
    { ok: false, reason: 'redirected', at: '/Users/alex/Link' });
  const rootLinkInUserDir = { ...home, '/Users/alex/Sys': link(0), '/opt': dir(0, 0o755), '/opt/B': dir(me, 0o700) };
  assert.equal(verifyPosixChain(['Users', 'alex', 'Sys', 'B'], view(rootLinkInUserDir, { '/Users/alex/Sys': '/opt' })).ok, false);
  const sharedParent = { '/': dir(0, 0o775), '/home': link(0), '/var': dir(0, 0o755), '/var/home': dir(0, 0o755), '/var/home/a': dir(me, 0o700) };
  assert.deepEqual(verifyPosixChain(['home', 'a'], view(sharedParent, { '/home': '/var/home' })),
    { ok: false, reason: 'redirected', at: '/home' });
  const rootIsLink = { ...home, '/Users/alex/Boards': link(0) };
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(rootIsLink, { '/Users/alex/Boards': '/tmp' })),
    { ok: false, reason: 'redirected', at: '/Users/alex/Boards' });
});

test('C04 Fedora Atomic /home -> var/home is allowed', () => {
  const nodes = { '/': dir(0, 0o755), '/home': link(0), '/var': dir(0, 0o755), '/var/home': dir(0, 0o755),
    '/var/home/alex': dir(me, 0o700), '/var/home/alex/B': dir(me, 0o700) };
  assert.deepEqual(verifyPosixChain(['home', 'alex', 'B'], view(nodes, { '/home': '/var/home' })), { ok: true, root: '/var/home/alex/B' });
});

test('C05 a case-only difference is refused with the exact-case message (note E); other differences are redirects', () => {
  const nodes = { ...home, '/Users/alex/boards': dir(me, 0o700) };
  const result = verifyPosixChain(['Users', 'alex', 'boards'], view(nodes, {}, undefined, { '/Users/alex/boards': '/Users/alex/Boards' }));
  assert.deepEqual(result, { ok: false, reason: 'case', at: '/Users/alex/boards' });
  assert.equal(chainMessage('case', '/x', true), "Use the folder's exact letter case, as shown in Finder.");
  assert.equal(chainMessage('case', '/x', false), "Use the folder's exact letter case.");
  const moved = verifyPosixChain(['Users', 'alex', 'boards'], view(nodes, {}, undefined, { '/Users/alex/boards': '/elsewhere' }));
  assert.equal(moved.ok === false && moved.reason, 'redirected');
});

test('C06 root folder permissions (note A): others-writable always refused; group-writable only for a private group', () => {
  const at = (mode: number, gid = 20, uid = me) => ({ ...home, '/Users/alex/Boards': dir(uid, mode, gid) });
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(at(0o702))), { ok: false, reason: 'shared', at: '/Users/alex/Boards' });
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(at(0o777, 1000), {}, 1000)),
    { ok: false, reason: 'shared', at: '/Users/alex/Boards' }, 'others-write is refused even for a private group');
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(at(0o770, 20))), { ok: false, reason: 'shared', at: '/Users/alex/Boards' },
    'a shared group such as macOS staff is refused');
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(at(0o775, 1000), {}, 1000)), { ok: true, root: '/Users/alex/Boards' },
    'umask 002 on a private group is allowed');
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(at(0o700, 20, 0))), { ok: false, reason: 'not-owned', at: '/Users/alex/Boards' });
  assert.equal(chainMessage('shared', '/Users/alex/Boards'), "Other users can change the selected directory. Fix it with: chmod g-w,o-w '/Users/alex/Boards'");
});

test('C07 parent folders (R017 F1): owned by root or the user; writable only if sticky and root-owned, or the private group', () => {
  const privateGid = 1000;
  const parent = (mode: number, uid: number, gid: number) => ({ ...home, '/Users/alex': dir(uid, mode, gid) });
  const check = (mode: number, uid: number, gid = 20) =>
    verifyPosixChain(['Users', 'alex', 'Boards'], view(parent(mode, uid, gid), {}, privateGid));
  const refused = { ok: false, reason: 'parent-shared', at: '/Users/alex' };
  assert.equal(check(0o750, me).ok, true, 'a private parent owned by the user');
  assert.equal(check(0o755, 0).ok, true, 'a read-only parent owned by root');
  assert.deepEqual(check(0o755, 777), refused, 'F1: a parent owned by another user, at any mode');
  assert.deepEqual(check(0o700, 777), refused, 'F1: even with no write bits for others');
  assert.deepEqual(check(0o1777, 777), refused, 'F1: a sticky, others-writable parent owned by another user');
  assert.deepEqual(check(0o1770, 777), refused, 'F1: a sticky, group-writable parent owned by another user');
  assert.deepEqual(check(0o775, 0, 0), refused, 'F1: a root-owned, group-writable parent without the sticky bit');
  assert.deepEqual(check(0o770, me, 20), refused, 'a user-owned parent writable by a shared group such as staff');
  assert.equal(check(0o770, me, privateGid).ok, true, 'a user-owned parent writable only by the private group');
  assert.equal(check(0o1770, 0, 0).ok, true, 'a sticky, group-writable parent owned by root');
  assert.equal(check(0o1777, 0, 0).ok, true, 'a sticky, others-writable parent owned by root, like /tmp');
  assert.deepEqual(check(0o777, 0, 0), refused, 'an others-writable parent without sticky, even if root-owned');
  assert.deepEqual(check(0o777, me, privateGid), refused, 'others-write is refused even for the private group');
  const sharedRoot = { ...home, '/': dir(0, 0o777) };
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Boards'], view(sharedRoot)), { ok: false, reason: 'parent-shared', at: '/' });
});

test('C08 missing folders and files where a folder is expected are unavailable', () => {
  assert.deepEqual(verifyPosixChain(['Users', 'alex', 'Gone'], view(home)), { ok: false, reason: 'unavailable', at: '/Users/alex/Gone' });
  const file = { ...home, '/Users/alex/Boards': { ...dir(me, 0o600), isDirectory: false } };
  assert.equal(verifyPosixChain(['Users', 'alex', 'Boards'], view(file)).ok, false);
});

test('C09 private group detection reads only local account files', () => {
  const group = 'root:x:0:\nstaff:x:20:\nalex:x:1000:\nshared:x:1001:alex,sam\n';
  const passwd = 'root:x:0:0::/root:/bin/sh\nalex:x:1000:1000::/home/alex:/bin/bash\nsam:x:1002:1001::/home/sam:/bin/bash\n';
  assert.equal(privateGroupFrom(1000, 1000, 'alex', group, passwd), true);
  assert.equal(privateGroupFrom(1001, 1001, 'alex', group, passwd), false, 'named after another group');
  assert.equal(privateGroupFrom(1000, 1001, 'alex', group, passwd), false, 'not the primary group');
  assert.equal(privateGroupFrom(1000, 1000, 'alex', group.replace('alex:x:1000:', 'alex:x:1000:sam'), passwd), false, 'has another member');
  assert.equal(privateGroupFrom(1000, 1000, 'alex', group, passwd + 'kim:x:1003:1000::/home/kim:/bin/sh\n'), false,
    'another account uses it as primary group');
  assert.equal(privateGroupFrom(20, 20, 'alex', group, passwd), false, 'macOS staff');
  assert.equal(privateGroupFrom(1000, 1000, 'alex', '', ''), false, 'accounts outside the local files');
  assert.equal(privateGroupFrom(1000, 1000, 'alex', group + 'team:x:1000:sam\n', passwd), false,
    'R017 F10: a second /etc/group line with the same gid');
  assert.equal(privateGroupFrom(1000, 1000, 'alex', 'team:x:1000:sam\n' + group, passwd), false,
    'R017 F10: the duplicate line is found wherever it is');
});

test('C11 the chmod hint is safe to paste (R017 F9)', () => {
  assert.equal(chmodHint('/home/a/Board', 'folder'), "Fix it with: chmod g-w,o-w '/home/a/Board'");
  assert.equal(chmodHint('/home/한글/My Board_1.0+x-y', 'folder'), "Fix it with: chmod g-w,o-w '/home/한글/My Board_1.0+x-y'",
    'letters in any script, spaces and . _ + - are kept');
  const withheld = 'Fix it with chmod g-w,o-w on that folder.';
  for (const path of ["/home/a/it's", "/home/a/x\\';touch pwn;#", '/a/$(id)', '/a/`id`', '/a/b\\c', '/a/x\nrm -rf ~',
    '/a/\u001bx', '/a/\u009bx', '/a/\u202ex', '/a/\u2028x']) {
    assert.equal(chmodHint(path, 'folder'), withheld, JSON.stringify(path));
  }
  assert.equal(chainMessage('shared', "/a/b'c"), 'Other users can change the selected directory. ' + withheld);
  assert.equal(boardFileMessage('shared', '/a/\u001bx'), 'Other users can change a board file. Fix it with chmod g-w,o-w on that file.');
  assert.equal(chainMessage('parent-shared', '/srv/x'), 'Other users can change a parent folder (/srv/x). Choose a folder inside your home folder.');
  assert.equal(chainMessage('parent-shared', '/srv/\u202ex'), 'Other users can change a parent folder. Choose a folder inside your home folder.');
});

test('C12 the GitHub root binding is exact on POSIX and unchanged on Windows (R017 F5)', () => {
  assert.equal(bindingRootFor(false, '/home/a/board\\', 1), '/home/a/board\\', 'a trailing backslash is part of the name');
  assert.notEqual(bindingRootFor(false, '/home/a/board\\', 1), bindingRootFor(false, '/home/a/board', 1));
  assert.equal(bindingRootFor(false, '/home/a/board/', 1), '/home/a/board');
  assert.equal(bindingRootFor(false, '/', 1), '/');
  assert.equal(bindingRootFor(true, 'C:\\Boards\\Team\\', 3), 'C:\\Boards\\Team');
  assert.equal(bindingRootFor(true, 'C:\\', 3), 'C:\\');
});

test('C10 canonical comparison and root binding: Windows unchanged, POSIX exact', () => {
  assert.equal(sameCanonicalFor(true, 'C:\\Boards\\Team', 'c:\\boards\\team'), true);
  assert.equal(sameCanonicalFor(false, '/home/a/Board', '/home/a/board'), false);
  assert.equal(sameCanonicalFor(false, '/home/a/Board', '/home/a/Board'), true);
  assert.equal(bindingKeyFor(true, 'C:\\Boards\\Team'), 'c:\\boards\\team');
  assert.notEqual(bindingKeyFor(false, '/x/Board'), bindingKeyFor(false, '/x/board'));
});
