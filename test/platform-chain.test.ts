import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindingKeyFor, chainMessage, privateGroupFrom, sameCanonicalFor, verifyPosixChain,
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

test('C07 parent folder permissions (note B and the others-write tightening)', () => {
  const parent = (mode: number, uid: number) => ({ ...home, '/Users/alex': dir(uid, mode) });
  const check = (mode: number, uid: number) => verifyPosixChain(['Users', 'alex', 'Boards'], view(parent(mode, uid)));
  assert.equal(check(0o770, me).ok, true, 'group-writable parent owned by the user');
  assert.equal(check(0o775, 0).ok, true, 'group-writable parent owned by root');
  assert.deepEqual(check(0o770, 777), { ok: false, reason: 'parent-shared', at: '/Users/alex' }, 'group-writable parent owned by someone else');
  assert.equal(check(0o1770, 777).ok, true, 'group-writable parent with the sticky bit');
  assert.deepEqual(check(0o777, 0), { ok: false, reason: 'parent-shared', at: '/Users/alex' }, 'others-writable parent without sticky, even if root-owned');
  assert.equal(check(0o1777, 0).ok, true, 'others-writable parent with sticky, like /tmp');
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
});

test('C10 canonical comparison and root binding: Windows unchanged, POSIX exact', () => {
  assert.equal(sameCanonicalFor(true, 'C:\\Boards\\Team', 'c:\\boards\\team'), true);
  assert.equal(sameCanonicalFor(false, '/home/a/Board', '/home/a/board'), false);
  assert.equal(sameCanonicalFor(false, '/home/a/Board', '/home/a/Board'), true);
  assert.equal(bindingKeyFor(true, 'C:\\Boards\\Team'), 'c:\\boards\\team');
  assert.notEqual(bindingKeyFor(false, '/x/Board'), bindingKeyFor(false, '/x/board'));
});
