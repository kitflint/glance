// The watcher (contract 10.4). One pass checks every guard: it sends the time ticks, and in effective mode `auto` it
// types /clear for a verified handover and M8 after a stalled resume, only when every 10.4 condition holds. A failed
// or unreadable driver call is a refusal, logged, with the session falling back to manual. It types only `/clear`, M8
// and M9 (M9 never, while C3 is open), never text from a file or another session.
import { mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readJsonPrivate, writeJsonAtomic } from '../core/atomic.mjs';
import { validSessionId } from '../core/ids.mjs';
import { effectiveMode, transition, usageEvent } from '../core/guard.mjs';
import { acquireLock, applyEvent, listGuards, readGuard } from '../core/guard-store.mjs';
import { readProjectSettings, readUserSettings } from '../core/settings.mjs';
import { M8 } from '../core/messages.mjs';

const okActivity = new Set(['idle', 'done']);
const sameFolder = (a, b, platform) => typeof a === 'string' && typeof b === 'string'
  && (platform === 'win32' ? a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase() : a.replace(/\/+$/, '') === b.replace(/\/+$/, ''));

/**
 * The operating system's start time for a pid: { key, at } or undefined. `key` is the exact value, compared for
 * equality; `at` is the start as epoch milliseconds. Linux reads /proc (start ticks over USER_HZ, fixed at 100 for
 * /proc, plus the boot time); Windows runs one CIM query.
 */
export function osStartTime(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      const btime = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
      if (!/^\d+$/.test(ticks) || !Number.isFinite(btime)) return undefined;
      return { key: `proc:${ticks}`, at: (btime + Number(ticks) / 100) * 1000 };
    }
    if (platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToUniversalTime().ToString('o')`], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return out && Number.isFinite(Date.parse(out)) ? { key: `cim:${out}`, at: Date.parse(out) } : undefined;
    }
  } catch { /* gone or unreadable */ }
  return undefined;
}

function readRecord(folder, sessionId) {
  if (!validSessionId(sessionId)) return undefined;
  const r = readJsonPrivate(join(folder, 'sessions', `${sessionId}.json`));
  // The record must name the same session as its file, or its own id could name another file (second review m5).
  return r?.schema === 1 && r.sessionId === sessionId ? r : undefined;
}

/**
 * 10.4 items 1 and 2: the session's own terminal id and pid, the recorded start time unchanged, and the driver
 * reporting that terminal live with exactly that process in the foreground, in the project folder.
 * Returns { ok, reason?, driver?, id?, inspect? }. The start time is kept in `starts/<id>.json`, written only by the
 * watcher (under watcher.lock), never in the session record that the hooks rewrite. A first sight is accepted only if
 * the process started no later than when a hook first saw its pid, so a reused pid is refused (GML-S11 m3).
 */
function verifyDriver(folder, record, { drivers, startTimeOf, platform, dryRun = false }) {
  const pid = record.process?.claudePid, term = record.terminal;
  if (!Number.isInteger(pid) || pid <= 0 || typeof term?.id !== 'string' || typeof term.driver !== 'string') return { ok: false, reason: 'no terminal id or pid from the session' };
  // The record is re-checked here, as at ingest: a tampered id or driver name is a refusal, never a crash (GML-S11 m9).
  if (!/^[%A-Za-z0-9_.:][%A-Za-z0-9_.:-]{0,63}$/.test(term.id)) return { ok: false, reason: 'terminal id not usable' };
  // tmux reads any other -t text as a session or window name; its own pane ids are % and digits (R170 B17).
  // The same pattern is in core/ingest.mjs, where TMUX_PANE is recorded.
  if (term.driver === 'tmux' && !/^%[0-9]{1,9}$/.test(term.id)) return { ok: false, reason: 'terminal id not usable' };
  const driver = Object.hasOwn(drivers, term.driver) ? drivers[term.driver] : undefined;
  if (!driver || driver.name === 'manual' || typeof driver.inspect !== 'function') return { ok: false, reason: 'no driver for this terminal' };
  const started = startTimeOf(pid, platform);
  if (typeof started?.key !== 'string' || !Number.isFinite(started.at)) return { ok: false, reason: 'process start time unreadable' };
  const startsDir = join(folder, 'starts');
  const known = readJsonPrivate(join(startsDir, `${record.sessionId}.json`));
  const stamp = record.process.claudePidSeenAt ?? null;
  // A known start time stands unless a hook has stamped this pid again since (a resume under the same pid, m6).
  const reprove = known?.schema === 1 && known.pid === pid && known.key !== started.key
    && Number.isFinite(Date.parse(stamp ?? '')) && (typeof known.seenAt !== 'string' || Date.parse(stamp) > Date.parse(known.seenAt));
  if (known?.schema === 1 && known.pid === pid && !reprove) {
    if (known.key !== started.key) return { ok: false, reason: 'a different process now has this pid' };
  } else {
    const seen = Date.parse(stamp ?? '');
    if (!Number.isFinite(seen)) return { ok: false, reason: 'process start time not provable' };
    if (started.at > seen + 2000) return { ok: false, reason: 'a different process now has this pid' };
    if (!dryRun) {
      mkdirSync(startsDir, { recursive: true, mode: 0o700 });
      writeJsonAtomic(startsDir, `${record.sessionId}.json`, { schema: 1, pid, key: started.key, startedAt: new Date(started.at).toISOString(), seenAt: stamp });
    }
  }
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
 * `startTimeOf` and `drivers` are seams for tests; `f1Fixed` stays false until the owner accepts GML-08.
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
    const check = needsTyping && target ? verifyDriver(folder, target, { drivers, startTimeOf, platform, dryRun }) : { ok: false };
    const mode = effectiveMode({ ...base, driverVerified: check.ok });
    const ctx = { mode, tokens: null };
    if (dryRun) {
      if (guard.state === 'CLEAR_PENDING' && mode === 'auto') {
        let reason = check.ok ? readyToType(record, guard, check) : check.reason;
        // The guard's own checks too (fresh, no new turn, not typed already), on a copy: nothing is written (branch review C6).
        if (!reason && transition(structuredClone(guard), { type: 'watcher', at: now, conditionsHold: true }, ctx).guard.state !== 'CLEAR_SENT') reason = 'guard did not allow it';
        log.push({ sessionId: guard.sessionId, decision: reason ? 'would not type' : 'would type /clear', ...(reason ? { reason } : {}) });
      }
      continue;
    }
    const limit = usageEvent(record.planLimits, now); // row 24, also for sessions with no hook running
    if (limit) applyEvent(folder, guard.sessionId, limit, ctx);
    const ticked = applyEvent(folder, guard.sessionId, { type: 'tick', at: now }, ctx);
    for (const a of ticked.actions ?? []) {
      if (a.kind !== 'typeM8') continue;
      // M8 goes into the new session, so pausing that session (as a pause by project name does) stops it (R078 review).
      const targetPaused = readGuard(folder, guard.newSessionId)?.state === 'PAUSED';
      // A brand-new session may have no plan readings yet; then a usage limit on the old session's record still stops
      // M8. When the new session has a reading of its own, readyToType decides from it alone (R173 row-24 finding).
      const own = target?.planLimits ?? {}, old = record.planLimits ?? {};
      const oldLimitOnly = !Number.isFinite(own.fiveHourPct) && !Number.isFinite(own.sevenDayPct) && (old.fiveHourPct >= 100 || old.sevenDayPct >= 100);
      const reason = targetPaused ? 'paused' : !check.ok ? check.reason : oldLimitOnly ? 'usage limit reached' : readyToType(target, guard, check);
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

/**
 * The watcher lock has no age limit (a running watcher holds it for hours). On Linux it records the watcher's start
 * key, so a lock left by a killed watcher whose pid was reused clears (R076). Elsewhere the key would cost a PowerShell
 * call, and the watcher cannot type there anyway.
 */
export function watcherLockOptions(platform = process.platform, startTime = osStartTime) {
  if (platform !== 'linux') return { maxAgeMs: Infinity };
  return { maxAgeMs: Infinity, startedAt: startTime(process.pid, platform)?.key ?? null, startKeyOf: (pid) => startTime(pid, platform)?.key };
}

/** One pass under `watcher.lock` (`watch --once`). Returns undefined if another watcher holds the lock. */
export function watchOnceLocked(options) {
  const release = acquireLock(options.folder, 'watcher.lock', watcherLockOptions()); // a running watcher holds it for hours
  if (!release) return undefined;
  try { return watchOnce(options); } finally { release(); }
}

/** Runs the watcher under `watcher.lock`. Returns undefined if another watcher holds it (that one keeps running). */
export function startWatcher(folder, options, { intervalMs = 2000, onLog = () => {} } = {}) {
  const release = acquireLock(folder, 'watcher.lock', watcherLockOptions());
  if (!release) return undefined;
  const timer = setInterval(() => onLog(watchOnce({ folder, ...options, now: Date.now() })), intervalMs);
  return () => { clearInterval(timer); release(); };
}
