// Settings that S03 needs (contract section 7): the person's lines and cooling minutes from user.json, and a project
// file's handoverAt line, which may only lower the person's line. Modes are read by the guard (GML-S05), not here.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonPrivate } from './atomic.mjs';

const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

export function readUserSettings(stateFolderPath) {
  const raw = stateFolderPath ? readJsonPrivate(join(stateFolderPath, 'user.json'), 64 * 1024) : undefined;
  const usable = raw && raw.schema === 1 ? raw : {};
  const lines = usable.lines && typeof usable.lines === 'object' ? usable.lines : {};
  return {
    lines: {
      handoverAt: isCount(lines.handoverAt) ? lines.handoverAt : undefined,
      overdueAt: isCount(lines.overdueAt) ? lines.overdueAt : undefined,
    },
    coolingMinutes: isCount(usable.coolingMinutes) ? usable.coolingMinutes : 10,
  };
}

/** `.kitflint/smartzone.json` in the project root, opened without following a link; only a lower handoverAt is used. */
export function readProjectHandoverAt(projectRoot) {
  if (typeof projectRoot !== 'string') return undefined;
  const path = join(projectRoot, '.kitflint', 'smartzone.json');
  let fd;
  try {
    if (!lstatSync(path).isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const size = fstatSync(fd).size;
    if (size > 64 * 1024) return undefined;
    const buffer = Buffer.alloc(size);
    readSync(fd, buffer, 0, size, 0);
    const value = JSON.parse(buffer.toString('utf8'));
    return value?.schema === 1 && isCount(value.lines?.handoverAt) ? value.lines.handoverAt : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
