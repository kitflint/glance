// The watcher (contract 10.4). One pass checks every guard: it sends the time ticks, and in effective mode `auto` it
// types /clear for a verified handover and M8 after a stalled resume, only when every 10.4 condition holds. A failed
// or unreadable driver call is a refusal, logged, with the session falling back to manual. It types only `/clear`, M8
// and M9 (M9 never, while C3 is open), never text from a file or another session.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readJsonPrivate, writeJsonAtomic } from '../core/atomic.mjs';
import { validSessionId } from '../core/ids.mjs';
import { effectiveMode, usageLimitEvent } from '../core/guard.mjs';
import { acquireLock, applyEvent, listGuards } from '../core/guard-store.mjs';
import { readProjectSettings, readUserSettings } from '../core/settings.mjs';
import { M8 } from '../core/messages.mjs';

const okActivity = new Set(['idle', 'done']);
const sameFolder = (a, b, platform) => typeof a === 'string' && typeof b === 'string'
  && (platform === 'win32' ? a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase() : a.replace(/\/+$/, '') === b.replace(/\/+$/, ''));

/** The operating system's start time for a pid, or undefined. Linux reads /proc; Windows runs one CIM query. */
export function osStartTime(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return `proc:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
    }
    if (platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToUniversalTime().ToString('o')`], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return out ? `cim:${out}` : undefined;
    }
  } catch { /* gone or unreadable */ }
  return undefined;
}

function readRecord(folder, sessionId) {
  if (!validSessionId(sessionId)) return undefined;
  const r = readJsonPrivate(join(folder, 'sessions', `${sessionId}.json`));
  return r?.schema === 1 ? r : undefined;
}

/**
 * 10.4 items 1 and 2: the session's own terminal id and pid, the recorded start time unchanged, and the driver
 * reporting that terminal live with exactly that process in the foreground, in the project folder.
 * Returns { ok, reason?, driver?, id?, inspect? }. Records the start time the first time it sees the process.
 */
function verifyDriver(folder, record, { drivers, startTimeOf, platform }) {
  const pid = record.process?.claudePid, term = record.terminal;
  if (!Number.isInteger(pid) || pid <= 0 || typeof term?.id !== 'string' || typeof term.driver !== 'string') return { ok: false, reason: 'no terminal id or pid from the session' };
  // The record is re-checked here, as at ingest: a tampered id or driver name is a refusal, never a crash (GML-S11 m9).
  if (!/^[%A-Za-z0-9_.:][%A-Za-z0-9_.:-]{0,63}$/.test(term.id)) return { ok: false, reason: 'terminal id not usable' };
  const driver = Object.hasOwn(drivers, term.driver) ? drivers[term.driver] : undefined;
  if (!driver || driver.name === 'manual' || typeof driver.inspect !== 'function') return { ok: false, reason: 'no driver for this terminal' };
  const started = startTimeOf(pid, platform);
  if (!started) return { ok: false, reason: 'process start time unreadable' };
  if (!record.process.claudeStartedAt) {
    record.process.claudeStartedAt = started;
    writeJsonAtomic(join(folder, 'sessions'), `${record.sessionId}.json`, record);
  } else if (record.process.claudeStartedAt !== started) return { ok: false, reason: 'a different process now has this pid' };
  const inspect = driver.inspect(term.id);
  if (!inspect) return { ok: false, reason: 'driver refused or unreadable' };
  if (!inspect.live) return { ok: false, reason: 'terminal not live' };
  if (inspect.pid !== pid) return { ok: false, reason: 'another process is in the foreground' };
  if (!sameFolder(inspect.cwd, record.projectRoot, platform)) return { ok: false, reason: 'terminal is in another folder' };
  return { ok: true, driver, id: term.id, inspect };
}

/** Items 3 to 5 for a session whose driver passed items 1 and 2. */
function readyToType(record, guard, check) {
  if (!okActivity.has(check.inspect.activity)) return 'terminal is not idle';
  if (guard.state === 'PAUSED') return 'paused';
  const p = record.planLimits ?? {};
  if (p.sevenDayPct >= 100 || p.fiveHourPct >= 100) return 'usage limit reached';
  const empty = check.driver.inputEmpty(check.id); // read just before the first key; the text never leaves the driver
  if (empty !== true) return empty === false ? 'a draft is in the input line' : 'input line unreadable';
  return undefined;
}

/**
 * One pass. Returns a log of { sessionId, decision, reason? } with no screen text and no paths.
 * `startTimeOf` and `drivers` are seams for tests; `f1Fixed` stays false until Joshua accepts GML-08.
 */
export function watchOnce({ folder, drivers, now = Date.now(), dryRun = false, platform = process.platform, f1Fixed = false, startTimeOf = osStartTime }) {
  const log = [];
  const user = readUserSettings(folder);
  for (const guard of listGuards(folder)) {
    const record = readRecord(folder, guard.sessionId);
    if (!record) continue;
    const project = readProjectSettings(record.projectRoot);
    const base = { level: user.level, tool: 'claude-code', headless: false, projectMode: project.mode, autoAllowed: user.autoProjects.includes(record.projectRoot), platform, f1Fixed };
    const needsTyping = guard.state === 'CLEAR_PENDING' || guard.state === 'RESUMED';
    const target = guard.state === 'RESUMED' ? readRecord(folder, guard.newSessionId) : record;
    const check = needsTyping && target ? verifyDriver(folder, target, { drivers, startTimeOf, platform }) : { ok: false };
    const mode = effectiveMode({ ...base, driverVerified: check.ok });
    const ctx = { mode, tokens: null };
    if (dryRun) {
      if (guard.state === 'CLEAR_PENDING' && mode === 'auto') {
        const reason = check.ok ? readyToType(record, guard, check) : check.reason;
        log.push({ sessionId: guard.sessionId, decision: reason ? 'would not type' : 'would type /clear', ...(reason ? { reason } : {}) });
      }
      continue;
    }
    const limit = usageLimitEvent(record.planLimits, now); // row 24, also for sessions with no hook running
    if (limit) applyEvent(folder, guard.sessionId, limit, ctx);
    const ticked = applyEvent(folder, guard.sessionId, { type: 'tick', at: now }, ctx);
    for (const a of ticked.actions ?? []) {
      if (a.kind !== 'typeM8') continue;
      const reason = check.ok ? readyToType(target, guard, check) : check.reason;
      if (reason) { log.push({ sessionId: guard.sessionId, decision: 'refused M8', reason }); continue; }
      const typed = check.driver.typeLine(check.id, M8());
      log.push({ sessionId: guard.sessionId, decision: typed ? 'typed M8' : 'refused M8', ...(typed ? {} : { reason: 'driver refused; falling back to manual' }) });
    }
    if (guard.state !== 'CLEAR_PENDING') continue;
    if (mode !== 'auto') { log.push({ sessionId: guard.sessionId, decision: 'manual', reason: check.reason ?? `mode ${mode}` }); continue; }
    const reason = readyToType(record, guard, check);
    if (reason) { log.push({ sessionId: guard.sessionId, decision: 'refused /clear', reason }); continue; }
    const r = applyEvent(folder, guard.sessionId, { type: 'watcher', at: now, conditionsHold: true }, ctx);
    if (!r.ok || !r.actions.some((a) => a.kind === 'typeClear')) { log.push({ sessionId: guard.sessionId, decision: 'refused /clear', reason: 'guard did not allow it' }); continue; }
    const typed = check.driver.typeLine(check.id, '/clear');
    log.push({ sessionId: guard.sessionId, decision: typed ? 'typed /clear' : 'refused /clear', ...(typed ? {} : { reason: 'driver refused; falling back to manual' }) });
  }
  return log;
}

/** Runs the watcher under `watcher.lock`. Returns undefined if another watcher holds it (that one keeps running). */
export function startWatcher(folder, options, { intervalMs = 2000, onLog = () => {} } = {}) {
  const release = acquireLock(folder, 'watcher.lock');
  if (!release) return undefined;
  const timer = setInterval(() => onLog(watchOnce({ folder, ...options, now: Date.now() })), intervalMs);
  return () => { clearInterval(timer); release(); };
}
