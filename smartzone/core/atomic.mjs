// Atomic JSON files in the state folder (contract sections 4 and 6): a temporary file in the same folder, created
// exclusively with mode 0600, then a rename over the old file. A crash before the rename leaves the old file whole.
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { privateFileReason } from './state-folder.mjs';

export const recordLimitBytes = 16 * 1024;

/**
 * `hooks.beforeRename` is a test seam that can throw to stand in for a crash between the write and the rename.
 * `raw` writes those bytes instead of JSON (the handover copy).
 */
export function writeJsonAtomic(folder, name, value, { limit = recordLimitBytes, hooks = {}, raw } = {}) {
  const text = raw ?? JSON.stringify(value, null, 1) + '\n';
  if (Buffer.byteLength(text) > limit) throw new Error(`refused: ${name} would be over ${limit} bytes`);
  const temporary = join(folder, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
  try {
    hooks.beforeRename?.(temporary);
    renameSync(temporary, join(folder, name));
  } catch (error) {
    if (!hooks.keepTemporary) rmSync(temporary, { force: true });
    throw error;
  }
}

/** Reads a private JSON file without following a link, at most `limit` bytes. Returns undefined when unusable. */
export function readJsonPrivate(path, limit = recordLimitBytes) {
  const bytes = readPrivateBytes(path, limit);
  if (bytes === undefined) return undefined;
  try { return JSON.parse(bytes.toString('utf8')); } catch { return undefined; }
}

/** The bytes of a private state file (same checks as readJsonPrivate), or undefined. */
export function readPrivateBytes(path, limit = recordLimitBytes) {
  if (privateFileReason(path)) return undefined;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const size = fstatSync(fd).size;
    if (size > limit) return undefined;
    const buffer = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, buffer, read, size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
