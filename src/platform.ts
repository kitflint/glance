import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { posix, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Every operating-system difference lives here (GML-06 design). The Windows branches keep the
// v0.1.0 logic and messages unchanged; macOS and Linux get checks that are at least as strict.
// Pure helpers take an explicit `windows` flag so both branches can be unit-tested on any system.

export const isWindows = process.platform === 'win32';

export type PlatformId = 'win32-x64' | 'darwin-arm64' | 'darwin-x64' | 'linux-x64';

function glibcRuntime(): boolean {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return typeof header?.glibcVersionRuntime === 'string' && header.glibcVersionRuntime.length > 0;
}

/**
 * macOS is on hold (the owner, 17 November 2026: v0.2.0 is Windows and Linux only). The macOS code paths stay in place,
 * but Glance refuses to start on a Mac until macOS is tested and resumed. Flip this only with the owner's OK.
 */
export const macOSOnHold = true;

/** The supported platform, or undefined. */
export function currentPlatform(): PlatformId | undefined {
  const id = process.platform + '-' + process.arch;
  if (id === 'win32-x64') return id;
  if ((id === 'darwin-arm64' || id === 'darwin-x64') && !macOSOnHold) return id;
  if (id === 'linux-x64' && glibcRuntime()) return id;
  return undefined;
}

/** Start-up gate for macOS and Linux. Windows always passes, as in v0.1.0. */
export function startSupported(): boolean {
  return isWindows || currentPlatform() !== undefined;
}

/** The path module used for board paths. */
export const boardPath = isWindows ? win32 : posix;

export const messages = isWindows ? {
  usage: 'Usage: npm start [-- [--root <absolute local Windows directory>] [--no-open]]',
  badRoot: 'Select an absolute local Windows directory.',
  unsupported: 'This system is not supported.', // never shown: Windows is not gated
} : {
  usage: 'Usage: npm start [-- [--root <absolute local directory>] [--no-open]]',
  badRoot: 'Select an absolute local directory.',
  unsupported: 'This system is not supported. Glance runs on Windows x64 and Linux x64 (glibc).',
};

const posixMaxRootBytes = 1024;
const driveLetter = /^[a-z]:[\\/]/i;

/** The quick shape check used before start-up (the v0.1.0 main.ts check on Windows). */
export function looksLikeRootFor(windows: boolean, value: string): boolean {
  return windows ? driveLetter.test(value) : value.startsWith('/');
}

/**
 * Full syntax check of a board root, with no filesystem access.
 * Windows: the v0.1.0 rule (drive letter, no further ':', no NUL, no segment ending in '.' or ' ').
 * POSIX: absolute, no NUL, at most 1024 bytes, not '/', no empty, '.' or '..' segments
 * (one trailing '/' is allowed).
 */
export function validRootSyntaxFor(windows: boolean, value: string): boolean {
  if (typeof value !== 'string') return false;
  if (windows) {
    return driveLetter.test(value) && !value.slice(2).includes(':') && !value.includes('\0') &&
      !value.slice(3).split(/[\\/]/).some((part) => /[. ]$/.test(part));
  }
  if (!value.startsWith('/') || value.includes('\0') || Buffer.byteLength(value) > posixMaxRootBytes) return false;
  const trimmed = value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
  if (trimmed === '/') return false;
  return trimmed.slice(1).split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/**
 * Splits a syntactically valid root into its filesystem root, the normalized root and its segments.
 * The Windows branch is the v0.1.0 store logic unchanged.
 */
export function rootPartsFor(windows: boolean, selected: string): { drive: string; root: string; segments: string[] } {
  if (windows) {
    const normalized = win32.normalize(selected);
    const drive = win32.parse(normalized).root;
    const root = normalized === drive ? drive : normalized.replace(/\\+$/, '');
    return { drive, root, segments: root.slice(drive.length).split('\\').filter(Boolean) };
  }
  const root = selected.length > 1 && selected.endsWith('/') ? selected.slice(0, -1) : selected;
  return { drive: '/', root, segments: root.slice(1).split('/') };
}

export const looksLikeRoot = (value: string): boolean => looksLikeRootFor(isWindows, value);
export const validRootSyntax = (value: string): boolean => validRootSyntaxFor(isWindows, value);
export const rootParts = (selected: string): { drive: string; root: string; segments: string[] } =>
  rootPartsFor(isWindows, selected);

// ---------------------------------------------------------------------------------------------
// GML-08: canonical comparison, root chain, folder permissions and the GitHub root binding.

/**
 * Exact canonical check. Windows keeps the v0.1.0 case-folded comparison; POSIX compares bytes,
 * so a case variant or a redirect never matches (design 3.3).
 */
export function sameCanonicalFor(windows: boolean, name: string, real: string): boolean {
  return windows ? win32.normalize(real).toLowerCase() === name.toLowerCase() : real === name;
}

/** The value hashed into a stored GitHub credential's root binding (W12). Windows unchanged. */
export function bindingKeyFor(windows: boolean, canonicalRoot: string): string {
  return windows ? canonicalRoot.toLowerCase() : canonicalRoot;
}
export const bindingKey = (canonicalRoot: string): string => bindingKeyFor(isWindows, canonicalRoot);

/**
 * The canonical root handed to the GitHub connection from a resolved real path. Windows keeps the v0.1.0 rule
 * (trailing \ and / removed, except at a drive root). POSIX removes only trailing '/', keeping '/' itself, because
 * a backslash is an ordinary name character there (R017 F5).
 */
export function bindingRootFor(windows: boolean, resolved: string, driveRootLength: number): string {
  if (windows) return resolved.length > driveRootLength ? resolved.replace(/[\\/]+$/, '') : resolved;
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

export type NodeInfo = { isDirectory: boolean; isSymbolicLink: boolean; uid: number; gid: number; mode: number };
export type ChainView = {
  lstat(name: string): NodeInfo | undefined; // undefined when the path does not exist
  realpath(name: string): string;
  uid: number;
  privateGroup(gid: number): boolean;
};
export type ChainFailure = 'unavailable' | 'redirected' | 'case' | 'parent-shared' | 'shared' | 'not-owned';
export type ChainResult = { ok: true; root: string } | { ok: false; reason: ChainFailure; at: string };

const groupWrite = 0o020;
const otherWrite = 0o002;
const sticky = 0o1000;

function join(parent: string, segment: string): string {
  return parent === '/' ? '/' + segment : parent + '/' + segment;
}

/**
 * POSIX root chain (design 3.2). Walks the selected path segment by segment:
 * - a symlink is allowed only above the root, only when the link and its parent are owned by root and the
 *   parent is not writable by group or others (macOS /var, /tmp; Fedora Atomic /home); its target becomes the walk;
 * - every other segment must be a real directory whose realpath is itself exactly (a case-only difference is
 *   reported as 'case');
 * - every ancestor of the resolved root must be owned by root or the user (R017 F1); one that others can write to
 *   must be sticky and root-owned (like /tmp); one that only group can write to must be sticky and root-owned, or
 *   belong to the user's private group. POSIX ACLs are not visible in these mode bits (an ACL shows as the group mask),
 *   so the Linux docs written in GML-25 will tell users not to grant other users write access by ACL (R017 F4);
 * - the resolved root must be owned by the user, never writable by others, and group-writable only for the
 *   user's own private group.
 */
export function verifyPosixChain(segments: readonly string[], view: ChainView): ChainResult {
  let current = '/';
  const top = view.lstat('/');
  if (!top?.isDirectory || top.isSymbolicLink) return { ok: false, reason: 'unavailable', at: '/' };
  for (let index = 0; index < segments.length; index += 1) {
    const last = index === segments.length - 1;
    let next = join(current, segments[index]);
    const info = view.lstat(next);
    if (!info) return { ok: false, reason: 'unavailable', at: next };
    if (info.isSymbolicLink) {
      const parent = view.lstat(current);
      if (last || !parent || info.uid !== 0 || parent.uid !== 0 || (parent.mode & (groupWrite | otherWrite)) !== 0) {
        return { ok: false, reason: 'redirected', at: next };
      }
      let target: string;
      try { target = view.realpath(next); } catch { return { ok: false, reason: 'unavailable', at: next }; }
      const resolved = view.lstat(target);
      if (!resolved?.isDirectory || resolved.isSymbolicLink) return { ok: false, reason: 'redirected', at: next };
      next = target;
    } else {
      if (!info.isDirectory) return { ok: false, reason: 'unavailable', at: next };
      let real: string;
      try { real = view.realpath(next); } catch { return { ok: false, reason: 'unavailable', at: next }; }
      if (real !== next) {
        return { ok: false, reason: real.toLowerCase() === next.toLowerCase() ? 'case' : 'redirected', at: next };
      }
    }
    current = next;
  }
  const root = current;
  // Every ancestor of the resolved root, from '/' down.
  const parts = root.slice(1).split('/');
  let ancestor = '/';
  for (let index = 0; index < parts.length; index += 1) {
    const info = view.lstat(ancestor);
    if (!info?.isDirectory || info.isSymbolicLink) return { ok: false, reason: 'redirected', at: ancestor };
    const stickyRoot = (info.mode & sticky) !== 0 && info.uid === 0;
    if (info.uid !== 0 && info.uid !== view.uid) return { ok: false, reason: 'parent-shared', at: ancestor };
    if ((info.mode & otherWrite) !== 0 && !stickyRoot) return { ok: false, reason: 'parent-shared', at: ancestor };
    if ((info.mode & groupWrite) !== 0 && !stickyRoot && !view.privateGroup(info.gid)) {
      return { ok: false, reason: 'parent-shared', at: ancestor };
    }
    ancestor = join(ancestor, parts[index]);
  }
  const info = view.lstat(root);
  if (!info?.isDirectory || info.isSymbolicLink) return { ok: false, reason: 'redirected', at: root };
  if (info.uid !== view.uid) return { ok: false, reason: 'not-owned', at: root };
  if ((info.mode & otherWrite) !== 0) return { ok: false, reason: 'shared', at: root };
  if ((info.mode & groupWrite) !== 0 && !view.privateGroup(info.gid)) return { ok: false, reason: 'shared', at: root };
  return { ok: true, root };
}

/**
 * The chmod fix as text that is safe to paste into any POSIX shell, fish included (R017 F9): the command names the path
 * only when every character is a letter, digit, mark, space or one of / . _ + -, so no quote, backslash, $, backtick,
 * control or format character can reach it. Any other path is left out of the command.
 */
const pasteSafePath = /^[\p{L}\p{N}\p{M}/._+\- ]+$/u;
export function chmodHint(path: string, what: 'folder' | 'file'): string {
  if (!pasteSafePath.test(path)) return 'Fix it with chmod g-w,o-w on that ' + what + '.';
  return "Fix it with: chmod g-w,o-w '" + path + "'";
}

/** A path shown in a message only when it holds no control, format or line-separator character. */
const unsafeToShow = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** User-facing text for a POSIX chain refusal. */
export function chainMessage(failure: ChainFailure, at: string, mac = process.platform === 'darwin'): string {
  switch (failure) {
    case 'case':
      return "Use the folder's exact letter case" + (mac ? ', as shown in Finder.' : '.');
    case 'parent-shared':
      return 'Other users can change a parent folder' + (unsafeToShow.test(at) ? '' : ' (' + at + ')')
        + '. Choose a folder inside your home folder.';
    case 'shared':
      return 'Other users can change the selected directory. ' + chmodHint(at, 'folder');
    case 'not-owned':
      return 'The selected directory belongs to another user.';
    case 'redirected':
    case 'unavailable':
    default:
      return 'The selected directory or a parent is unavailable or redirected.';
  }
}

export type BoardFileFailure = 'not-owned' | 'shared';
/**
 * GML-12 (design 3.6): an existing board file must be owned by the user, never writable by others, and
 * group-writable only for the user's own private group (the same rule as the root in 3.2 step 4).
 */
export function boardFileRule(info: Pick<NodeInfo, 'uid' | 'gid' | 'mode'>, view: Pick<ChainView, 'uid' | 'privateGroup'>):
  BoardFileFailure | undefined {
  if (info.uid !== view.uid) return 'not-owned';
  if ((info.mode & otherWrite) !== 0) return 'shared';
  if ((info.mode & groupWrite) !== 0 && !view.privateGroup(info.gid)) return 'shared';
  return undefined;
}
export function boardFileMessage(failure: BoardFileFailure, file: string): string {
  return failure === 'not-owned' ? 'A board file belongs to another user.'
    : 'Other users can change a board file. ' + chmodHint(file, 'file');
}

/**
 * True only when gid is the user's own private group on Linux: it is the user's primary group, /etc/group names it
 * after the user with no other members, and no other local account uses it as primary group. macOS uses the
 * shared 'staff' group, so this is always false there; accounts outside the local files are treated as not private.
 */
export function privateGroupFrom(gid: number, primaryGid: number, username: string, groupFile: string, passwdFile: string): boolean {
  if (gid !== primaryGid) return false;
  // R017 F10: every /etc/group line for this gid counts; exactly one is required.
  const groups = groupFile.split('\n').map((line) => line.split(':')).filter((f) => f.length >= 4 && f[2] !== '' && Number(f[2]) === gid);
  if (groups.length !== 1) return false;
  const group = groups[0];
  if (group[0] !== username) return false;
  const members = group[3].trim() === '' ? [] : group[3].trim().split(',');
  if (members.some((member) => member !== username)) return false;
  const others = passwdFile.split('\n').map((line) => line.split(':'))
    .filter((f) => f.length >= 4 && f[0] !== username && f[3] !== '' && Number(f[3]) === gid);
  return others.length === 0;
}

/** The live filesystem view used by the store on macOS and Linux. */
export function posixChainView(): ChainView {
  const uid = process.getuid?.() ?? -1;
  const primaryGid = process.getgid?.() ?? -1;
  let cachedGroups: Map<number, boolean> | undefined;
  return {
    lstat(name) {
      try {
        const s = lstatSync(name);
        return { isDirectory: s.isDirectory(), isSymbolicLink: s.isSymbolicLink(), uid: s.uid, gid: s.gid, mode: s.mode };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
          return undefined;
        }
        throw error;
      }
    },
    realpath: (name) => realpathSync.native(name),
    uid,
    privateGroup(gid) {
      if (process.platform !== 'linux') return false;
      cachedGroups ??= new Map();
      const known = cachedGroups.get(gid);
      if (known !== undefined) return known;
      let result = false;
      try {
        result = privateGroupFrom(gid, primaryGid, userInfo().username, readFileSync('/etc/group', 'utf8'),
          readFileSync('/etc/passwd', 'utf8'));
      } catch {
        result = false;
      }
      cachedGroups.set(gid, result);
      return result;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// GML-09: single-owner GitHub lock on macOS and Linux (design 3.4, Fable finding 11, Grok Bot note C).
// The Windows named pipe disappears when its process dies; a Unix socket file does not, and stale-socket
// recovery races. Instead the owner holds a SQLite BEGIN EXCLUSIVE transaction on a per-user lock file.
// SQLite's fcntl locks are released by the kernel when the process dies, so a crash never blocks the next start.

export type OwnerLock = { close(): void };
export type LockFailure = 'busy' | 'unavailable';

/** POSIX home for the owner lock: the account database home, absolute, with trailing slashes removed. */
export function posixOwnerHome(homedir: string): string | undefined {
  if (typeof homedir !== 'string' || !homedir.startsWith('/') || homedir.includes('\0')) return undefined;
  const home = homedir.replace(/\/+$/, '');
  return home === '' ? undefined : home;
}

/** The per-user lock folder (design 3.4). */
export function lockDirectoryFor(platform: string, home: string): string {
  return platform === 'darwin' ? home + '/Library/Application Support/KitFlint Glance/locks'
    : home + '/.local/state/kitflint-glance/locks';
}

const sqliteBusy = 5;

function sqliteErrcode(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'errcode' in error && typeof error.errcode === 'number'
    ? error.errcode & 0xff : undefined;
}

/**
 * Creates the lock folder one segment at a time (R017 F6): before a missing segment is made, its parent must pass the
 * POSIX chain rule, so nothing is created through a link or in a folder another user controls. A non-recursive mkdir
 * never follows a link in its last segment. Afterwards the whole path must pass the same rule.
 */
export function ensurePrivateFolder(directory: string, view: ChainView): boolean {
  if (!directory.startsWith('/') || posix.normalize(directory) !== directory || directory.endsWith('/')) return false;
  const segments = directory.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  for (let count = 1; count <= segments.length; count += 1) {
    const path = '/' + segments.slice(0, count).join('/');
    if (view.lstat(path)) continue;
    if (!verifyPosixChain(segments.slice(0, count - 1), view).ok) return false;
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
  }
  return verifyPosixChain(segments, view).ok;
}

/** Test seams for `acquirePosixLock`: the filesystem view for the chain rule, and a hook run just before SQLite opens. */
export type PosixLockOptions = { view?: ChainView; beforeOpen?: () => void };

/**
 * Takes the lock `name` in `directory`. Every folder above the lock folder must pass the POSIX chain rule (R017 F6),
 * the folder must be a real 0700 folder owned by the user, and an existing lock file a real 0600 file with one link,
 * owned by the user. All are checked with lstat, which opens no handle: while the lock is held, the lock file is never
 * opened or closed outside SQLite, because closing any handle on it would drop the POSIX lock. SQLite itself defers
 * closing its own extra handles while a lock is held. Removing the lock folder while Glance runs lets a second process
 * take the lock too, so the docs say to remove it only after Glance exits (R017 F6).
 */
export function acquirePosixLock(directory: string, name: string, options: PosixLockOptions = {}): OwnerLock | LockFailure {
  const uid = process.getuid?.();
  if (uid === undefined || !/^[0-9a-f]{64}\.lock$/.test(name)) return 'unavailable';
  try {
    if (!ensurePrivateFolder(directory, options.view ?? posixChainView())) return 'unavailable';
    const folder = lstatSync(directory);
    if (!folder.isDirectory() || folder.isSymbolicLink() || folder.uid !== uid || (folder.mode & 0o777) !== 0o700) {
      return 'unavailable';
    }
    const file = directory + '/' + name;
    let existing = lstatIfExists(file);
    if (!existing) {
      try {
        closeSync(openSync(file, 'wx', 0o600)); // not yet locked by anyone: creating it is safe
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return 'unavailable';
      }
      existing = lstatIfExists(file);
    }
    if (!existing?.isFile() || existing.isSymbolicLink() || existing.uid !== uid || (existing.mode & 0o777) !== 0o600 ||
        existing.nlink !== 1) {
      return 'unavailable';
    }
    options.beforeOpen?.();
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(file, { timeout: 0 });
    } catch {
      return 'unavailable';
    }
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      try { db.close(); } catch { /* the connection never held the lock */ }
      return sqliteErrcode(error) === sqliteBusy ? 'busy' : 'unavailable';
    }
    // R017 F6: the path must still name the file that was checked; lstat opens no handle, so the lock stays.
    const after = lstatIfExists(file);
    if (!after || after.dev !== existing.dev || after.ino !== existing.ino) {
      db.close();
      return 'unavailable';
    }
    // The lock is held from here: the file is not opened, read or closed again outside this connection.
    let closed = false;
    return {
      close() {
        if (closed) return;
        closed = true;
        db.close();
      },
    };
  } catch {
    return 'unavailable';
  }
}

function lstatIfExists(name: string) {
  try {
    return lstatSync(name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
