// Guard files, locks, the journal and claims (contract 6.2 and 10). Each transition is one locked compare-and-set
// write: the lock is taken, the guard is read, the pure transition runs, the `rev` is checked and the file is written
// atomically, then the journal lines are appended. No lock is held across a wait.
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { sessionIdOrThrow, validHandoverId } from './ids.mjs';
import { readJsonPrivate, writeJsonAtomic } from './atomic.mjs';
import { newGuard, transition } from './guard.mjs';

const sub = (folder, name) => { const p = join(folder, name); mkdirSync(p, { recursive: true, mode: 0o700 }); return p; };

/** True when the process is gone. `process.kill(pid, 0)` sends no signal and starts nothing. */
function gone(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

/**
 * Takes `<dir>/<name>` exclusively with { pid, startedAt }. A stale lock (its pid gone, or a different start time
 * for the same pid) is renamed to a unique name and a fresh lock is created exclusively; whoever fails backs off.
 * Returns a release function, or undefined when the lock is held by a live owner.
 */
export function acquireLock(dir, name, { pid = process.pid, startedAt = null, isGone = gone } = {}) {
  const path = join(dir, name);
  const create = () => {
    const fd = openSync(path, 'wx', 0o600);
    try { writeSync(fd, JSON.stringify({ pid, startedAt })); } finally { closeSync(fd); }
    return () => rmSync(path, { force: true });
  };
  try { return create(); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const owner = readJsonPrivate(path, 1024);
  const stale = !owner || isGone(owner.pid) || (owner.pid === pid && owner.startedAt && startedAt && owner.startedAt !== startedAt);
  if (!stale) return undefined;
  try { renameSync(path, join(dir, `.${name}.stale.${randomBytes(6).toString('hex')}`)); } catch { return undefined; }
  try { return create(); } catch { return undefined; }
}

export function readGuard(folder, sessionId) {
  const g = readJsonPrivate(join(sub(folder, 'guard'), `${sessionIdOrThrow(sessionId)}.json`));
  return g?.schema === 1 ? g : undefined;
}

function appendJournal(folder, lines) {
  if (!lines.length) return;
  const day = new Date(lines[0].at).toISOString().slice(0, 10);
  const text = lines.map((l) => JSON.stringify({ at: new Date(l.at).toISOString(), from: l.from, to: l.to, trigger: l.trigger, handoverId: l.handoverId ?? null, ...(l.whilePaused ? { whilePaused: true } : {}) })).join('\n') + '\n';
  appendFileSync(join(sub(folder, 'journal'), `${day}.jsonl`), text, { mode: 0o600 });
}

/**
 * Applies one event to a session's guard under its lock. Returns { ok, guard, actions, journal } or
 * { ok: false, reason: 'locked' }. `hooks` passes the crash seam through to the atomic write.
 */
export function applyEvent(folder, sessionId, event, ctx, { hooks, lockOwner } = {}) {
  const guardDir = sub(folder, 'guard');
  const id = sessionIdOrThrow(sessionId);
  const release = acquireLock(guardDir, `${id}.lock`, lockOwner);
  if (!release) return { ok: false, reason: 'locked' };
  try {
    const current = readGuard(folder, id) ?? newGuard(id);
    const result = transition(current, event, ctx);
    const unchanged = JSON.stringify(result.guard) === JSON.stringify(current);
    if (!unchanged) {
      const onDisk = readGuard(folder, id);
      if ((onDisk?.rev ?? 0) !== current.rev) return { ok: false, reason: 'changed underneath' };
      result.guard.rev = current.rev + 1;
      writeJsonAtomic(guardDir, `${id}.json`, result.guard, { hooks });
      appendJournal(folder, result.journal);
    }
    return { ok: true, ...result };
  } finally {
    release();
  }
}

/** Writes `claims/<id>.pending` for a verified handover (row 7). */
export function writeClaim(folder, handoverId, data) {
  if (!validHandoverId(handoverId)) throw new Error('refused: bad handover id');
  writeJsonAtomic(sub(folder, 'claims'), `${handoverId}.pending`, data);
}

/** The atomic claim: renaming `.pending` to `.claimed`. Only one claimer can succeed. */
export function claim(folder, handoverId) {
  if (!validHandoverId(handoverId)) return false;
  const dir = sub(folder, 'claims');
  try { renameSync(join(dir, `${handoverId}.pending`), join(dir, `${handoverId}.claimed`)); return true; } catch { return false; }
}

export function withdrawClaim(folder, handoverId) {
  if (!validHandoverId(handoverId)) return;
  rmSync(join(sub(folder, 'claims'), `${handoverId}.pending`), { force: true });
}

/** Withdraws `.pending` claims older than 24 hours (10.7). Copies are kept. */
export function withdrawOldClaims(folder, now) {
  const dir = sub(folder, 'claims');
  for (const name of readdirSync(dir)) {
    const id = name.endsWith('.pending') ? name.slice(0, -8) : '';
    if (!validHandoverId(id)) continue;
    try { if (now - statSync(join(dir, name)).mtimeMs > 24 * 3600000) rmSync(join(dir, name), { force: true }); } catch { /* gone */ }
  }
}
