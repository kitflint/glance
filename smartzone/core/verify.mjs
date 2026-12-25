// Handover verification (contract 10.5) and the handoverPath rules (7.1). Files only: the core starts no process, so
// the `git status --porcelain` lines come from a caller function (the GML-S06 hook runs git with a 1-second limit).
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { validHandoverId } from './ids.mjs';
import { writeJsonAtomic } from './atomic.mjs';

const maxHandoverBytes = 256 * 1024;
export const defaultHeadings = Object.freeze(['Current state', 'Next steps', 'Uncommitted changes', 'Commands', 'Open questions']);

/**
 * 7.1: a relative path of printable characters, no `..` segment, at most 200 characters, resolved against the
 * project's real path and staying inside it, with no link on the way. Returns { ok, path?, reason? }.
 */
export function resolveHandoverPath(projectRoot, handoverPath) {
  if (typeof handoverPath !== 'string' || !handoverPath || handoverPath.length > 200) return { ok: false, reason: 'bad handover path' };
  if (/[\u0000-\u001f\u007f]/.test(handoverPath) || isAbsolute(handoverPath) || /^[a-zA-Z]:/.test(handoverPath)) return { ok: false, reason: 'bad handover path' };
  if (handoverPath.split(/[\\/]/).some((part) => part === '..')) return { ok: false, reason: 'bad handover path' };
  let root;
  try { root = realpathSync.native(projectRoot); } catch { return { ok: false, reason: 'project root not found' }; }
  const full = resolve(root, handoverPath);
  const rel = relative(root, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { ok: false, reason: 'outside the project' };
  let walk = root;
  for (const part of rel.split(sep)) {
    walk = join(walk, part);
    try { if (lstatSync(walk).isSymbolicLink()) return { ok: false, reason: 'a link is on the way' }; } catch { break; }
  }
  return { ok: true, path: full };
}

/** A path set by the project's own file must not exist yet, or must already start with `handover-id:` (7.1). */
export function projectPathAllowed(path) {
  if (!existsSync(path)) return true;
  // Only the first 12 bytes are read, however large the file the project names (branch review core 7b).
  let fd;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(12);
    return readSync(fd, head, 0, 12, 0) === 12 && head.toString('utf8') === 'handover-id:';
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}

function readNoFollow(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const size = Math.min(info.size, maxHandoverBytes);
    const buffer = Buffer.alloc(size);
    let read = 0;
    while (read < size) { const n = readSync(fd, buffer, read, size - read, read); if (n === 0) break; read += n; }
    return { bytes: buffer.subarray(0, read), size: info.size, mtimeMs: info.mtimeMs };
  } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}

/** The git folder for a project, following a worktree's `.git` file. undefined when the project has no git. */
function gitDir(root) {
  const dotGit = join(root, '.git');
  try {
    const info = lstatSync(dotGit);
    if (info.isDirectory()) return dotGit;
    if (info.isFile()) {
      const m = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'));
      if (m) return resolve(root, m[1].trim());
    }
  } catch { /* no git */ }
  return undefined;
}

const inProgress = ['index.lock', 'MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'BISECT_LOG'];

/** True when a git operation is in progress, judged from files only. */
export function gitBusy(root) {
  const dir = gitDir(root);
  return dir ? inProgress.some((name) => existsSync(join(dir, name))) : false;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The 10.5 checks in order. Returns { ok: true, sha256, copy } or { ok: false, check } with a check from the fixed M2
 * list, or { wait: true } while background tasks or crons are missing or listed (open point 2 of the S05 design).
 * Missing headings are all collected: `check` names the first one, and `missing` lists every one (GML-S09 repair a).
 * The copy is saved before the git checks, so a verified handover always has a copy; its SHA-256 file after them.
 */
export function verifyHandover({
  folder, projectRoot, handoverPath, handoverId, requestedAt, minBytes = 400,
  requiredHeadings = defaultHeadings, stop = {}, gitStatus = () => undefined,
}) {
  if (!validHandoverId(handoverId)) throw new Error('refused: bad handover id');
  if (!Array.isArray(stop.backgroundTasks) || stop.backgroundTasks.length || !Array.isArray(stop.sessionCrons) || stop.sessionCrons.length) return { wait: true };
  const where = resolveHandoverPath(projectRoot, handoverPath);
  if (!where.ok) return { ok: false, check: 'missing file', reason: where.reason };
  const file = readNoFollow(where.path);
  if (!file) return { ok: false, check: 'missing file' };
  if (!(file.mtimeMs > requestedAt)) return { ok: false, check: 'not modified after the request' };
  if (file.size < minBytes) return { ok: false, check: 'too short' };
  const text = file.bytes.toString('utf8');
  const firstLine = text.split(/\r?\n/, 1)[0];
  if (firstLine !== `handover-id: ${handoverId}`) return { ok: false, check: 'first line is not the handover id' };
  const missing = [...new Set(requiredHeadings)].filter((heading) => !new RegExp(`^#{1,6}[ \\t]+${escape(heading)}[ \\t]*#*[ \\t]*$`, 'mi').test(text));
  if (missing.length) return { ok: false, check: `missing heading: ${missing[0]}`, missing };

  const copies = join(folder, 'copies');
  mkdirSync(copies, { recursive: true, mode: 0o700 });
  const sha256 = createHash('sha256').update(file.bytes).digest('hex');
  writeJsonAtomic(copies, `${handoverId}.md`, null, { limit: Infinity, raw: file.bytes });
  const root = realpathSync.native(projectRoot);
  if (gitBusy(root)) return { ok: false, check: 'git operation in progress', sha256 };
  const status = gitDir(root) ? gitStatus(root) : undefined;
  writeJsonAtomic(copies, `${handoverId}.sha256`, { sha256, size: file.bytes.length, gitStatus: Array.isArray(status) ? status.slice(0, 500) : null }, { limit: 128 * 1024 });
  return { ok: true, sha256, copy: join(copies, `${handoverId}.md`) };
}
