// Guard files, locks, the journal and claims (contract 6.2 and 10). Each transition is one locked compare-and-set
// write: the lock is taken, the guard is read, the pure transition runs, the `rev` is checked and the file is written
// atomically, then the journal lines are appended. No lock is held across a wait.
import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { sessionIdOrThrow, validHandoverId, validSessionId } from './ids.mjs';
import { readJsonPrivate, writeJsonAtomic } from './atomic.mjs';
import { newGuard, transition } from './guard.mjs';

const busyCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
const sub = (folder, name) => { const p = join(folder, name); mkdirSync(p, { recursive: true, mode: 0o700 }); return p; };

/** True when the process is gone. `process.kill(pid, 0)` sends no signal and starts nothing. */
function gone(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

/**
 * Takes `<dir>/<name>` exclusively with { pid, startedAt, token }. A stale lock is renamed to a unique name and removed,
 * and a fresh lock is created exclusively; whoever fails backs off. Stale means: its pid is gone, a different start time
 * for the same pid, older than `maxAgeMs` (a holder killed after its pid was reused), or empty and older than 2 s (an
 * owner still writing it is never taken). Release removes the file only while it still holds our token, so it never
 * deletes another owner's lock (branch review core 2 and 3). Returns a release function, or undefined when the lock is
 * held by a live owner.
 */
export function acquireLock(dir, name, { pid = process.pid, startedAt = null, isGone = gone, maxAgeMs = 30000, now = Date.now, startKeyOf } = {}) {
  const path = join(dir, name);
  const token = randomBytes(9).toString('hex');
  const create = () => {
    const fd = openSync(path, 'wx', 0o600);
    try { writeSync(fd, JSON.stringify({ pid, startedAt, token })); } finally { closeSync(fd); }
    return () => { try { if (readJsonPrivate(path, 1024)?.token === token) rmSync(path, { force: true }); } catch { /* left for the age rule */ } };
  };
  // On Windows a lock being removed while another process reads it is 'delete pending' for a moment, and creating it
  // then fails with EPERM: that is a held lock, to retry, not an error.
  try { return create(); } catch (error) {
    if (busyCodes.has(error.code)) return undefined;
    if (error.code !== 'EEXIST') throw error;
  }
  const owner = readJsonPrivate(path, 1024);
  let age = 0;
  try { age = now() - statSync(path).mtimeMs; } catch { /* gone: the rename below fails and we back off */ }
  const stale = owner
    ? isGone(owner.pid) || (owner.pid === pid && owner.startedAt && startedAt && owner.startedAt !== startedAt) || age > maxAgeMs
      || reusedPid(owner, startKeyOf)
    : age > 2000;
  if (!stale) return undefined;
  const moved = join(dir, `.${name}.stale.${randomBytes(6).toString('hex')}`);
  try { renameSync(path, moved); } catch { return undefined; }
  // Another process may have taken the stale lock between our read and our rename, so what we moved may be its fresh
  // lock. Then it goes back and we back off, so two processes never both hold it (R078 review).
  if ((readJsonPrivate(moved, 1024)?.token ?? null) !== (owner?.token ?? null)) {
    try { renameSync(moved, path); } catch { /* it keeps no file; the age rule clears it later */ }
    return undefined;
  }
  // What we moved is the stale lock itself, so it is removed; a failed removal only leaves the file behind (GML-S09).
  try { rmSync(moved, { force: true }); } catch { /* harmless: nothing reads it */ }
  try { return create(); } catch { return undefined; }
}

/** The owner's pid now belongs to a process with another known start key: its holder is gone and the pid reused. */
function reusedPid(owner, startKeyOf) {
  if (!startKeyOf || typeof owner.startedAt !== 'string' || !Number.isInteger(owner.pid)) return false;
  const key = startKeyOf(owner.pid);
  return typeof key === 'string' && key !== owner.startedAt;
}

export function readGuard(folder, sessionId) {
  const g = readJsonPrivate(join(sub(folder, 'guard'), `${sessionIdOrThrow(sessionId)}.json`));
  // A guard file must name its own session, or a copied file would apply events to another session (R078 review).
  return g?.schema === 1 && g.sessionId === sessionId ? g : undefined;
}

function appendJournal(folder, lines) {
  if (!lines.length) return;
  const day = new Date(lines[0].at).toISOString().slice(0, 10);
  const text = lines.map((l) => JSON.stringify({ at: new Date(l.at).toISOString(), from: l.from, to: l.to, trigger: l.trigger, handoverId: l.handoverId ?? null, ...(l.whilePaused ? { whilePaused: true } : {}) })).join('\n') + '\n';
  // Appended without following a link (GML-S11 m9), created 0600 if new. The guard file is already written, so a
  // journal that cannot be opened (a planted link, say) only loses these log lines; it never undoes or breaks the event.
  let fd;
  try { fd = openSync(join(sub(folder, 'journal'), `${day}.jsonl`), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600); } catch { return; }
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/** acquireLock, retried every 15 ms for up to `waitMs` (0: one try). Returns a release function or undefined. */
export function lockWithin(dir, name, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    const release = acquireLock(dir, name);
    if (release || Date.now() >= until) return release;
    Atomics.wait(pause, 0, 0, 15);
  }
}

// GML-S18: the side effects of a guard event. They are saved in the guard file with the new state (`outbox`), carried
// out here for every caller, and replayed by the next event for that guard if a kill came in between. Each one is safe
// to repeat. Messages and typing stay with the callers.
const sideKinds = new Set(['consumeRequest', 'markOldEnded', 'writeClaim', 'withdrawClaim']);
const outboxLimit = 16;

const tenYearsMs = 10 * 365 * 24 * 3600 * 1000;

/**
 * Only the four kinds, each with a checked id and a usable time (one more than 10 years away counts as now). A repeat
 * of the same kind and id keeps only its latest place, and only the newest 16 are kept (R078 review). Anything else in
 * a tampered file is dropped.
 */
function cleanOutbox(list) {
  if (!Array.isArray(list)) return [];
  const byKey = new Map();
  for (const a of list.slice(-4 * outboxLimit)) {
    if (!a || typeof a !== 'object' || !sideKinds.has(a.kind)) continue;
    const now = Date.now();
    const at = Number.isFinite(a.at) && Math.abs(a.at - now) < tenYearsMs ? a.at : now;
    let entry;
    if (a.kind === 'consumeRequest') entry = { kind: a.kind, at };
    else if (a.kind === 'markOldEnded') { if (validSessionId(a.sessionId)) entry = { kind: a.kind, sessionId: a.sessionId, at }; }
    else if (validHandoverId(a.id)) entry = { kind: a.kind, id: a.id, at };
    if (!entry) continue;
    const key = `${entry.kind}:${entry.id ?? entry.sessionId ?? ''}`;
    byKey.delete(key);
    byKey.set(key, entry);
  }
  return [...byKey.values()].slice(-outboxLimit);
}

/** Carries out one side effect for the guard of `guardId`. Returns false when it failed and must be tried again. */
function performSide(folder, guardId, a) {
  try {
    if (a.kind === 'consumeRequest') consumeRequest(folder, guardId, a.at);
    else if (a.kind === 'withdrawClaim') withdrawClaim(folder, a.id);
    else if (a.kind === 'markOldEnded') markEnded(folder, a.sessionId, a.at);
    else if (a.kind === 'writeClaim') {
      // A claim the new session has already taken is never offered again by a replay.
      // A claim() between this check and the write can leave a .pending beside its .claimed. It stays on purpose: it cannot
      // be claimed again (.claimed is created exclusively), nothing lists pending claims, and withdrawOldClaims removes it
      // after 24 hours. Withdrawing it here could land between claim()'s two steps and lose the claim (R170 A5).
      if (existsSync(join(sub(folder, 'claims'), `${a.id}.claimed`))) return true;
      const root = readJsonPrivate(join(folder, 'sessions', `${guardId}.json`))?.projectRoot;
      writeClaim(folder, a.id, { sessionId: guardId, projectRoot: typeof root === 'string' ? root : null, at: a.at });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Marks a session record ended (row 16, and a clear before the link). It takes the session record's lock, waiting up
 * to 300 ms and then writing anyway, as a hook does, so the status line cannot write over it (GML-S18).
 */
export function markEnded(folder, sessionId, at) {
  if (!validSessionId(sessionId)) return;
  const dir = join(folder, 'sessions');
  if (!existsSync(dir)) return;
  const release = lockWithin(dir, `${sessionId}.lock`, 300);
  try {
    const r = readJsonPrivate(join(dir, `${sessionId}.json`));
    if (r?.schema !== 1 || r.ended) return;
    r.ended = { at: new Date(at).toISOString(), reason: 'clear' };
    writeJsonAtomic(dir, `${sessionId}.json`, r);
  } finally {
    release?.();
  }
}

/**
 * Applies one event to a session's guard under its lock. Returns { ok, guard, actions, journal } or
 * { ok: false, reason: 'locked' }. The side effects (GML-S18) are done here, and the actions are still returned, so
 * callers handle only messages and typing. `hooks.beforeRename` passes the crash seam through to the atomic write;
 * `hooks.afterWrite` and `hooks.afterPerform` stand in for a kill after the guard write or after the side effects.
 */
export function applyEvent(folder, sessionId, event, ctx, { hooks = {}, lockOwner } = {}) {
  const guardDir = sub(folder, 'guard');
  const id = sessionIdOrThrow(sessionId);
  const release = acquireLock(guardDir, `${id}.lock`, lockOwner);
  if (!release) return { ok: false, reason: 'locked' };
  try {
    const stored = readGuard(folder, id);
    // Side effects a killed run saved but did not finish come first; any that fail again stay for the next event.
    const left = stored && 'outbox' in stored ? cleanOutbox(stored.outbox).filter((a) => !performSide(folder, id, a)) : [];
    const current = stored ? { ...stored } : newGuard(id);
    delete current.outbox;
    const result = transition(current, event, ctx);
    const side = result.actions.filter((a) => sideKinds.has(a.kind)).map((a) => ({ ...a, at: event.at }));
    const unchanged = JSON.stringify(result.guard) === JSON.stringify(current);
    if (unchanged && !side.length) {
      if (stored && 'outbox' in stored) writeJsonAtomic(guardDir, `${id}.json`, left.length ? { ...current, outbox: left } : current, { hooks });
      return { ok: true, ...result };
    }
    const onDisk = readGuard(folder, id);
    if ((onDisk?.rev ?? 0) !== current.rev) return { ok: false, reason: 'changed underneath' };
    result.guard.rev = current.rev + 1;
    const saved = cleanOutbox([...left, ...side]);
    writeJsonAtomic(guardDir, `${id}.json`, saved.length ? { ...result.guard, outbox: saved } : result.guard, { hooks });
    appendJournal(folder, result.journal);
    if (saved.length) {
      hooks.afterWrite?.();
      const failed = saved.filter((a) => !performSide(folder, id, a));
      hooks.afterPerform?.();
      // Bookkeeping under the same lock: rev is not raised again.
      writeJsonAtomic(guardDir, `${id}.json`, failed.length ? { ...result.guard, outbox: failed } : result.guard, { hooks });
    }
    return { ok: true, ...result };
  } finally {
    release();
  }
}

/**
 * Replays a guard's saved side effects under its lock, with no event and no transition (R078 review). The link after
 * /clear calls it before it takes the claim, in case the run that should have written the claim was killed. Returns
 * false only when the guard is locked.
 */
export function flushOutbox(folder, sessionId) {
  const guardDir = sub(folder, 'guard');
  const id = sessionIdOrThrow(sessionId);
  const release = acquireLock(guardDir, `${id}.lock`);
  if (!release) return false;
  try {
    const stored = readGuard(folder, id);
    if (!stored || !('outbox' in stored)) return true;
    const left = cleanOutbox(stored.outbox).filter((a) => !performSide(folder, id, a));
    const { outbox, ...guard } = stored;
    writeJsonAtomic(guardDir, `${id}.json`, left.length ? { ...guard, outbox: left } : guard);
    return true;
  } finally {
    release();
  }
}

/** Writes `claims/<id>.pending` for a verified handover (row 7). */
export function writeClaim(folder, handoverId, data) {
  if (!validHandoverId(handoverId)) throw new Error('refused: bad handover id');
  writeJsonAtomic(sub(folder, 'claims'), `${handoverId}.pending`, data);
}

/**
 * The claim: only one claimer can succeed. The contract's rename of `.pending` to `.claimed` is not exclusive on
 * Windows, where two renames of one file at the same moment can both succeed (the GML-S05 two-process test showed
 * it). So `.claimed` is created exclusively (O_EXCL) first, then `.pending` is removed; if `.pending` was already
 * gone (withdrawn), the claim is undone and fails.
 */
export function claim(folder, handoverId) {
  if (!validHandoverId(handoverId)) return false;
  const dir = sub(folder, 'claims');
  const pending = join(dir, `${handoverId}.pending`), claimed = join(dir, `${handoverId}.claimed`);
  const data = readJsonPrivate(pending);
  if (!data) return false;
  let fd;
  try { fd = openSync(claimed, 'wx', 0o600); } catch { return false; }
  try { writeSync(fd, JSON.stringify(data)); } finally { closeSync(fd); }
  try { unlinkSync(pending); return true; } catch { rmSync(claimed, { force: true }); return false; }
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

const requestLifeMs = 30 * 60000;

/** A handover request written by `/handover`, `smartzone now` or a click (section 5); it expires after 30 minutes. */
export function writeRequest(folder, sessionId, at) {
  writeJsonAtomic(sub(folder, 'requests'), `${sessionIdOrThrow(sessionId)}.json`, { schema: 1, sessionId, at });
}

export function requestLive(folder, sessionId, at) {
  const r = readJsonPrivate(join(sub(folder, 'requests'), `${sessionIdOrThrow(sessionId)}.json`), 1024);
  return r?.schema === 1 && typeof r.at === 'number' && at - r.at >= 0 && at - r.at < requestLifeMs;
}

/** Removes the session's request. With `upTo`, a request made later than that is kept (a replay, R078 review). */
export function consumeRequest(folder, sessionId, upTo) {
  const file = join(sub(folder, 'requests'), `${sessionIdOrThrow(sessionId)}.json`);
  if (Number.isFinite(upTo)) {
    const r = readJsonPrivate(file, 1024);
    if (r?.schema === 1 && typeof r.at === 'number' && r.at > upTo) return;
  }
  rmSync(file, { force: true });
}

/** Every guard in the folder, for linking across /clear (10.7) and finding a resumed handover's old session. */
export function listGuards(folder) {
  const out = [];
  for (const name of readdirSync(sub(folder, 'guard'))) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    try { const g = readGuard(folder, id); if (g) out.push(g); } catch { /* not a valid id */ }
  }
  return out;
}
