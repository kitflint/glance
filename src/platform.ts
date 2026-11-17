import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { posix, win32 } from 'node:path';

// Every operating-system difference lives here (GML-06 design). The Windows branches keep the
// v0.1.0 logic and messages unchanged; macOS and Linux get checks that are at least as strict.
// Pure helpers take an explicit `windows` flag so both branches can be unit-tested on any system.

export const isWindows = process.platform === 'win32';

export type PlatformId = 'win32-x64' | 'darwin-arm64' | 'darwin-x64' | 'linux-x64';

function glibcRuntime(): boolean {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return typeof header?.glibcVersionRuntime === 'string' && header.glibcVersionRuntime.length > 0;
}

/** The supported platform, or undefined. */
export function currentPlatform(): PlatformId | undefined {
  const id = process.platform + '-' + process.arch;
  if (id === 'win32-x64' || id === 'darwin-arm64' || id === 'darwin-x64') return id;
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
  usage: 'Usage: npm start -- --root <absolute local Windows directory>',
  badRoot: 'Select an absolute local Windows directory.',
  unsupported: 'This system is not supported.', // never shown: Windows is not gated
} : {
  usage: 'Usage: npm start -- --root <absolute local directory>',
  badRoot: 'Select an absolute local directory.',
  unsupported: 'This system is not supported. Glance runs on Windows x64, macOS and Linux x64 (glibc).',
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
 * - every ancestor of the resolved root that group can write to needs the sticky bit or a root or user owner,
 *   and one that others can write to always needs the sticky bit;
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
    const isSticky = (info.mode & sticky) !== 0;
    if ((info.mode & otherWrite) !== 0 && !isSticky) return { ok: false, reason: 'parent-shared', at: ancestor };
    if ((info.mode & groupWrite) !== 0 && !isSticky && info.uid !== 0 && info.uid !== view.uid) {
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

/** User-facing text for a POSIX chain refusal. */
export function chainMessage(failure: ChainFailure, at: string, mac = process.platform === 'darwin'): string {
  switch (failure) {
    case 'case':
      return "Use the folder's exact letter case" + (mac ? ', as shown in Finder.' : '.');
    case 'parent-shared':
      return 'Other users can change a parent folder (' + at + '). Choose a folder inside your home folder.';
    case 'shared':
      return "Other users can change the selected directory. Fix it with: chmod g-w,o-w '" + at + "'";
    case 'not-owned':
      return 'The selected directory belongs to another user.';
    case 'redirected':
    case 'unavailable':
    default:
      return 'The selected directory or a parent is unavailable or redirected.';
  }
}

/**
 * True only when gid is the user's own private group on Linux: it is the user's primary group, /etc/group names it
 * after the user with no other members, and no other local account uses it as primary group. macOS uses the
 * shared 'staff' group, so this is always false there; accounts outside the local files are treated as not private.
 */
export function privateGroupFrom(gid: number, primaryGid: number, username: string, groupFile: string, passwdFile: string): boolean {
  if (gid !== primaryGid) return false;
  const group = groupFile.split('\n').map((line) => line.split(':')).find((f) => f.length >= 4 && Number(f[2]) === gid && f[2] !== '');
  if (!group || group[0] !== username) return false;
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
