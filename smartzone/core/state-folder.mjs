// The state folder (contract section 6): where it is, creating it, and the privacy check every reader runs first.
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, win32 } from 'node:path';

export const notPrivate = 'State folder is not private';
const windows = process.platform === 'win32';

/**
 * The folder for this user. SMARTZONE_STATE_DIR is a test seam: the folder it names must pass the same privacy check,
 * so it cannot be used to read from a shared place.
 */
export function stateFolder(env = process.env) {
  if (env.SMARTZONE_STATE_DIR) return env.SMARTZONE_STATE_DIR;
  if (windows) {
    if (!env.LOCALAPPDATA || !win32.isAbsolute(env.LOCALAPPDATA)) return undefined;
    return win32.join(env.LOCALAPPDATA, 'KitFlint', 'SmartZone');
  }
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && posix.isAbsolute(xdg) ? xdg : posix.join(homedir(), '.local', 'state');
  return posix.join(base, 'kitflint-smartzone');
}

/** Linux and macOS: a real folder owned by this user, not a link, with no access for group or others (6.3). */
function posixFolderReason(path) {
  let info;
  try { info = lstatSync(path); } catch { return 'missing'; }
  if (info.isSymbolicLink()) return 'is a link';
  if (!info.isDirectory()) return 'not a folder';
  if (info.uid !== process.getuid()) return 'not owned by you';
  if ((info.mode & 0o077) !== 0) return 'readable or writable by others';
  return undefined;
}

/**
 * Windows: Node cannot read an ACL without starting a process, which the core never does (S03 criterion 1). The check
 * is that the folder is inside the user's real %LOCALAPPDATA%, which Windows keeps private to the user, and that no
 * part of the path below it is a link or junction. Open point 1 of the S03 design: the ACL itself is not read.
 */
function windowsFolderReason(path, env) {
  const base = env.LOCALAPPDATA;
  if (!base || !win32.isAbsolute(base)) return 'LOCALAPPDATA is not set';
  let realBase;
  try { realBase = realpathSync.native(base); } catch { return 'LOCALAPPDATA is missing'; }
  const lower = (s) => win32.normalize(s).toLowerCase();
  const full = win32.resolve(path);
  if (!lower(full).startsWith(lower(base) + '\\')) return 'not inside LOCALAPPDATA';
  if (lower(realBase) !== lower(base)) return 'LOCALAPPDATA is a link';
  const rest = full.slice(win32.normalize(base).length + 1).split('\\').filter(Boolean);
  let at = win32.normalize(base);
  for (const part of rest) {
    at = win32.join(at, part);
    let info;
    try { info = lstatSync(at); } catch { return 'missing'; }
    if (info.isSymbolicLink()) return 'is a link';
    if (!info.isDirectory()) return 'not a folder';
  }
  return undefined;
}

/** Returns { ok: true } or { ok: false, message, reason }. Nothing is read or acted on when it fails. */
export function checkPrivate(path, env = process.env) {
  if (!path || !isAbsolute(path)) return { ok: false, message: notPrivate, reason: 'no folder' };
  const reason = windows ? windowsFolderReason(path, env) : posixFolderReason(path);
  return reason ? { ok: false, message: notPrivate, reason } : { ok: true };
}

/** Creates the folder and its sessions/ subfolder as 0700 if missing, then runs the privacy check on both. */
export function ensureStateFolder(env = process.env) {
  const path = stateFolder(env);
  // A relative path is refused before anything is created in the current folder (R078).
  if (!path || !isAbsolute(path)) return { ok: false, message: notPrivate, reason: 'no folder' };
  for (const folder of [path, join(path, 'sessions')]) {
    try { mkdirSync(folder, { recursive: true, mode: 0o700 }); } catch { return { ok: false, message: notPrivate, reason: 'cannot create' }; }
    const result = checkPrivate(folder, env);
    if (!result.ok) return result;
  }
  return { ok: true, path };
}

/** A file inside the state folder: on POSIX a real file with one link, owned by the user, mode 0600 or stricter. */
export function privateFileReason(path) {
  let info;
  try { info = lstatSync(path); } catch { return 'missing'; }
  if (info.isSymbolicLink()) return 'is a link';
  if (!info.isFile()) return 'not a file';
  if (windows) return undefined;
  if (info.nlink !== 1) return 'has other links';
  if (info.uid !== process.getuid()) return 'not owned by you';
  if ((info.mode & 0o077) !== 0) return 'readable or writable by others';
  return undefined;
}
