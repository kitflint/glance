// One entry point per input: a status-line call or a Claude Code hook payload. Each call checks the state folder
// first, reads the session's record, applies the input, works out the lines and state, and writes the record back
// atomically. Nothing from a prompt, reply, tool or summary is read from the payload.
import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { validSessionId } from './ids.mjs';
import { ensureStateFolder } from './state-folder.mjs';
import { lockWithin } from './guard-store.mjs';
import { readJsonPrivate, writeJsonAtomic } from './atomic.mjs';
import { readLog } from './log-reader.mjs';
import { parseStatusLine } from './statusline-input.mjs';
import { claudeCodeProfile, loadProfiles, modelProfile } from './profiles.mjs';
import { readProjectHandoverAt, readUserSettings } from './settings.mjs';
import { derive, lifeOf, nameOf, newRecord } from './record.mjs';
import { ttlSecondsOf } from './cache.mjs';

const helperKinds = new Set(['SubagentStart', 'SubagentStop']);
const logKinds = new Set(['SessionStart', 'UserPromptSubmit', 'Stop', 'PostToolUse', 'PostToolBatch', 'statusline']);
const endReasons = new Set(['clear', 'logout', 'prompt_input_exit', 'resume', 'other']);
const time = (iso) => (iso ? Date.parse(iso) : NaN);
const isoPlus = (iso, seconds) => new Date(time(iso) + seconds * 1000).toISOString();

function realOrSame(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return undefined;
  try { return realpathSync.native(path); } catch { return path; }
}

/** A cache reset that SmartZone can see: the next request writes the cache again, so it shows Cold with the reason. */
function markCold(record, reason) {
  record.cache.coldReason = reason;
}

function compacted(record, at) {
  record.events.compactedAt = at;
  record.tokens = null;
  record.reading = { known: false, source: record.reading.source, reason: 'compacted', at };
  markCold(record, 'the context was compacted');
}

/**
 * The status line's request time is its expiry minus the lifetime; the log's is the reply line's time, a few seconds
 * to a few minutes later for the same request. Within this tolerance a log reading is the same request as the status
 * line's, so it can neither replace the status line's exact expiry nor clear a Cold reason.
 */
const sameRequestMs = 120000;

/**
 * Applies a known reading. `requestAt` is when the request was made: the status line's expiry minus its lifetime, or
 * the log line's time. Readings from before a compaction, or clearly older than the current one, are ignored.
 * `expiresAt` is given only by the status line, and is then Claude Code's own exact figure.
 */
function applyReading(record, reading, requestAt, { ttl, expiresAt } = {}) {
  const req = time(requestAt), last = time(record.cache.lastRequestAt);
  const fromLog = expiresAt === undefined;
  const statusLineExact = record.cache.exactFrom === 'statusline';
  if (record.events.compactedAt && !(req > time(record.events.compactedAt))) return;
  if (record.tokens && req < last - sameRequestMs) return;
  const newRequest = !(req <= last + (fromLog && statusLineExact ? sameRequestMs : 0));
  record.tokens = reading.tokens;
  record.reading = { known: true, source: reading.source, reason: null, at: reading.at };
  const seconds = ttlSecondsOf(ttl) ?? record.cache.ttlSeconds;
  if (seconds) record.cache.ttlSeconds = seconds;
  if (!fromLog) {
    if (req > last || !record.cache.lastRequestAt || newRequest) record.cache.lastRequestAt = requestAt;
    record.cache.expiresAt = expiresAt;
    record.cache.exactFrom = 'statusline';
    record.cache.kind = 'exact';
  } else if (newRequest || !record.cache.lastRequestAt) {
    record.cache.lastRequestAt = requestAt;
    if (seconds) { record.cache.expiresAt = isoPlus(requestAt, seconds); record.cache.exactFrom = 'log'; record.cache.kind = 'exact'; }
  }
  if (newRequest) {
    record.cache.coldReason = null;
    record.events.compactedAt = null;
  }
}

function applyLog(record) {
  if (!record.transcriptPath) return;
  const log = readLog(record.transcriptPath);
  if (!log) return;
  if (log.known) {
    if (!record.model && typeof log.model === 'string' && /^claude-/.test(log.model)) record.model = log.model;
    applyReading(record, log, log.at, { ttl: log.ttl });
  } else if (log.reason === 'compacted' && log.at && time(log.at) > time(record.cache.lastRequestAt)) {
    compacted(record, log.at);
  }
}

function applyStatusLine(record, input, now) {
  const p = parseStatusLine(input, now);
  const ttlSeconds = ttlSecondsOf(p.cache?.ttl);
  const requestAt = p.cache?.expiresAt && ttlSeconds ? isoPlus(p.cache.expiresAt, -ttlSeconds) : undefined;
  const newRequest = requestAt !== undefined && time(requestAt) > time(record.cache.lastRequestAt);
  if (!newRequest) {
    if (record.model && p.model && p.model !== record.model) markCold(record, 'the model changed');
    if (record.toolVersion && p.version && p.version !== record.toolVersion) markCold(record, 'Claude Code was upgraded');
    if (typeof record.events.fastMode === 'boolean' && typeof p.fastMode === 'boolean' && p.fastMode !== record.events.fastMode) markCold(record, 'fast mode was switched');
  }
  // A new model forgets the stored window, so derive takes this line's window or the new model's profile (R170 A10).
  if (record.model && p.model && p.model !== record.model) record.limits = null;
  if (p.model) record.model = p.model;
  if (p.version) record.toolVersion = p.version;
  if (typeof p.fastMode === 'boolean') record.events.fastMode = p.fastMode;
  record.planLimits = p.planLimits;
  if (p.cache) {
    if (p.cache.warm !== undefined) record.cache.warmReported = p.cache.warm;
    if (p.cache.recache !== undefined) record.cache.recacheTokensIfCold = p.cache.recache;
  }
  if (p.reading === undefined) { applyLog(record); return p; }
  if (!p.reading.known) {
    // An older Claude Code sends no context_window: a reading from the session log stays, so the meter does not
    // flicker between status lines and hooks (R170 A12). Only with no log reading is the format unknown.
    applyLog(record);
    if (record.reading?.known && record.reading.source === 'log') return p;
    record.tokens = null;
    record.reading = { known: false, source: 'statusline', reason: p.reading.reason, at: now };
    return p;
  }
  if (p.reading.tokens.context === 0) {
    if (record.tokens && record.tokens.context > 0) compacted(record, now); // all zeros after a reading (3.3)
    return p;
  }
  const changed = !record.tokens || record.tokens.context !== p.reading.tokens.context;
  const at = requestAt ?? (changed ? now : record.cache.lastRequestAt ?? now);
  applyReading(record, p.reading, at, { ttl: p.cache?.ttl, expiresAt: p.cache?.expiresAt });
  return p;
}

/** Removes records 7 days after they ended. Run on SessionStart only, so ordinary calls stay quick. */
function prune(sessionsDir, now) {
  for (const name of readdirSync(sessionsDir)) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : '';
    if (!validSessionId(id)) continue;
    const r = readJsonPrivate(join(sessionsDir, name));
    if (r?.schema === 1 && lifeOf(r, time(now)).removable) rmSync(join(sessionsDir, name), { force: true });
  }
}

/**
 * kind: "statusline" or a hook event name. Returns { ok, record? , skipped?, message?, reason? }.
 * `env` carries CLAUDE_PROJECT_DIR for hooks and the state-folder variables; `now` is an ISO time (tests replay with
 * each fixture's receivedAt).
 */
export function ingest(kind, input, { env = process.env, now = new Date().toISOString() } = {}) {
  // One writer per session record at a time, so a hook and the status line never drop each other's fields (branch
  // review core 1). A hook waits up to 300 ms for the lock, then writes anyway (as before locks, so it never loses more);
  // the status line does not wait, and skips its write.
  const folder = ensureStateFolder(env);
  if (!folder.ok || !input || typeof input !== 'object' || !validSessionId(input.session_id)) return ingestRecord(kind, input, { env, now, canWrite: true });
  const release = lockWithin(join(folder.path, 'sessions'), `${input.session_id}.lock`, kind === 'statusline' ? 0 : 300);
  try { return ingestRecord(kind, input, { env, now, canWrite: !!release || kind !== 'statusline' }); } finally { release?.(); }
}

function ingestRecord(kind, input, { env, now, canWrite }) {
  const folder = ensureStateFolder(env);
  if (!folder.ok) return { ok: false, message: folder.message, reason: folder.reason };
  if (!input || typeof input !== 'object' || !validSessionId(input.session_id)) return { ok: false, reason: 'refused: not a valid session id' };
  if (helperKinds.has(kind)) return { ok: true, skipped: 'helper' };
  if ((kind === 'PostToolUse' || kind === 'PostToolBatch') && input.agent_id) return { ok: true, skipped: 'helper' };

  const sessionsDir = join(folder.path, 'sessions');
  const file = input.session_id + '.json';
  const existing = readJsonPrivate(join(sessionsDir, file));
  const projectRoot = realOrSame(kind === 'statusline' ? input.workspace?.project_dir ?? input.cwd : env.CLAUDE_PROJECT_DIR ?? input.cwd);
  const transcriptPath = typeof input.transcript_path === 'string' && isAbsolute(input.transcript_path) ? input.transcript_path : undefined;
  const record = existing?.schema === 1 ? existing : newRecord({ sessionId: input.session_id, projectRoot, transcriptPath, now });
  if (!record.projectRoot && projectRoot) { record.projectRoot = projectRoot; record.projectName = nameOf(projectRoot); }
  if (!record.transcriptPath && transcriptPath) record.transcriptPath = transcriptPath;

  if (kind === 'statusline') record.events.statusLineAt = now; // the headless rule (section 5)
  else {
    // The hook environment: CLAUDE_PID ties sessions to their process (5, 10.7); the terminal id is for GML-S07.
    const pid = Number(env.CLAUDE_PID);
    if (Number.isInteger(pid) && pid > 0) {
      // When a hook first saw this pid: the watcher accepts a start time only from a process that already ran by then (m3).
      // Also on a SessionStart that can mean a new process under the same pid (startup, resume), so it is proven again (m6).
      const newProcess = kind === 'SessionStart' && (input.source === 'startup' || input.source === 'resume');
      if (record.process.claudePid !== pid || !record.process.claudePidSeenAt || newProcess) record.process.claudePidSeenAt = now;
      record.process.claudePid = pid;
    }
    // A tmux id counts only as a pane id, % and digits (R170 B17); the same pattern is in watcher/watch.mjs, verifyDriver.
    const tmuxPane = typeof env.TMUX_PANE === 'string' && /^%[0-9]{1,9}$/.test(env.TMUX_PANE) ? env.TMUX_PANE : undefined;
    const terminal = [['hc', env.HC_TERMINAL_ID], ['herdr', env.HERDR_PANE_ID], ['tmux', tmuxPane]]
      .find(([, id]) => typeof id === 'string' && /^[%A-Za-z0-9_.:][%A-Za-z0-9_.:-]{0,63}$/.test(id)); // the watcher's rule: no leading '-'
    if (terminal) record.terminal = { driver: terminal[0], id: terminal[1] };
  }

  let statusLine;
  switch (kind) {
    case 'statusline': statusLine = applyStatusLine(record, input, now); break;
    case 'SessionStart':
      // A resumed session is live again: an earlier SessionEnd no longer marks it ended (R078 review).
      if (input.source === 'resume' || input.source === 'startup') record.ended = null;
      if (typeof input.model === 'string' && /^claude-/.test(input.model)) record.model ??= input.model;
      if (input.prompt_cache_likely_expired === true) markCold(record, 'Claude Code says the cache has likely expired');
      break;
    case 'UserPromptSubmit': record.events.lastPromptAt = now; break;
    case 'Stop': record.events.lastStopAt = now; break;
    case 'PostCompact': compacted(record, now); break;
    case 'SessionEnd': record.ended = { at: now, reason: endReasons.has(input.reason) ? input.reason : 'other' }; break;
    default: break;
  }
  if (kind !== 'statusline' && logKinds.has(kind)) applyLog(record);

  const profiles = loadProfiles(folder.path);
  const user = readUserSettings(folder.path);
  derive(record, {
    modelProfile: modelProfile(profiles, record.model), claudeCode: claudeCodeProfile(profiles), user,
    projectHandoverAt: readProjectHandoverAt(record.projectRoot), modelWindow: statusLine?.modelWindow,
  });
  record.updatedAt = now;
  if (canWrite) writeJsonAtomic(sessionsDir, file, record);
  if (kind === 'SessionStart') prune(sessionsDir, now);
  return { ok: true, record, folder: folder.path };
}

/** Reads every record that is not hidden, newest first. Paths stay in the records; callers decide what to show. */
export function listRecords(env = process.env, now = Date.now()) {
  const folder = ensureStateFolder(env);
  if (!folder.ok) return { ok: false, message: folder.message, reason: folder.reason };
  const sessionsDir = join(folder.path, 'sessions');
  const records = [];
  for (const name of readdirSync(sessionsDir)) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : '';
    if (!validSessionId(id)) continue;
    const r = readJsonPrivate(join(sessionsDir, name));
    if (!r) continue;
    if (r.schema !== 1) { records.push({ schema: r.schema, sessionId: id, unknownSchema: true }); continue; }
    if (!lifeOf(r, now).hidden) records.push(r);
  }
  records.sort((a, b) => (time(b.updatedAt) || 0) - (time(a.updatedAt) || 0));
  return { ok: true, records, folder: folder.path };
}
