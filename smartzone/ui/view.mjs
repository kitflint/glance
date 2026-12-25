// The Sessions strip's data (GML-S04, contract section 12). It only reads, and creates nothing: no folder, no file.
// Tiles carry folder names, model names and counts, never a path, prompt or reply. The only write in this module is
// requestHandover, which writes requests/<id>.json through the core, for an existing, live record.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonPrivate } from '../core/atomic.mjs';
import { validSessionId } from '../core/ids.mjs';
import { checkPrivate, notPrivate, stateFolder } from '../core/state-folder.mjs';
import { cacheLine, cacheState } from '../core/cache.mjs';
import { costReport } from '../core/cost.mjs';
import { leavingSoon } from '../core/guard.mjs';
import { writeRequest } from '../core/guard-store.mjs';
import { lifeOf, isStale } from '../core/record.mjs';
import { fill, noReading } from '../core/limits.mjs';
import { claudeCodeProfile, loadProfiles, modelProfile } from '../core/profiles.mjs';
import { readProjectSettings, readUserSettings } from '../core/settings.mjs';
import { resolveHandoverPath } from '../core/verify.mjs';
import { pathGuardOff, requestRefused, sessionGuardOff } from '../core/handover-path.mjs';
import { verifiedHandover } from '../core/cold.mjs';
import { guardNote } from '../core/format.mjs';

const k = (tokens) => `${Math.round(tokens / 1000)}K`;
const ttlKey = (seconds) => (seconds === 3600 ? '1h' : seconds === 300 ? '5m' : undefined);
const rank = { Overdue: 0, 'Hand over': 1, 'Getting expensive': 3, Efficient: 4, [noReading]: 5 };

/** The state folder if it exists and is private; never creates it. */
function readableFolder(env) {
  const folder = stateFolder(env);
  if (!folder || !existsSync(folder)) return { ok: true, folder: undefined };
  const check = checkPrivate(folder, env);
  return check.ok ? { ok: true, folder } : { ok: false, message: notPrivate };
}

function readGuardFile(folder, sessionId) {
  const path = join(folder, 'guard', `${sessionId}.json`);
  return existsSync(path) ? readJsonPrivate(path) : undefined;
}

/** Is the guard on for this session, its handover path aside? (Read level or a project "off" means no.) */
function guardOn(user, project, record) {
  if (user.level === 'read' || record.ended || record.tool === 'codex') return false; // Codex: reader only (N2)
  return project.mode !== 'off';
}

function popupFor(record, { cache, costs, user, guard, ask }) {
  if (!costs || costs.unknownModel || !costs.ratios || typeof record.tokens?.context !== 'number' || record.ended) return undefined;
  const coldText = costs.ratios.coldNext.text;
  const offer = leavingSoon({ tokens: record.tokens.context, largeSessionTokens: user.largeSessionTokens, cacheState: cache.state, costs });
  const askNote = ask ? undefined : "SmartZone's guard is off for this session, so it cannot ask for a handover. Ask Claude for one in that session.";
  if (offer.offer) {
    return { kind: 'leaving', text: `Leaving soon? Hand over now for about 1× a normal message, or pay ${coldText} after the cache expires.`, canAsk: ask, note: askNote };
  }
  if (cache.state === 'Cold' && record.tokens.context >= user.largeSessionTokens) {
    const verified = verifiedHandover(guard);
    const project = readProjectSettings(record.projectRoot);
    const rel = user.handoverPaths?.[record.projectRoot] ?? project.handoverPath ?? 'HANDOVER.md';
    const where = record.projectRoot && resolveHandoverPath(record.projectRoot, rel).ok ? rel : 'a handover file';
    return {
      kind: 'cold',
      text: `Cold. Your next message will re-cache ${costs.tokens.rewrittenIfCold === record.tokens.context ? 'all ' : 'up to about '}${k(costs.tokens.rewrittenIfCold)} tokens: ${coldText} a normal message. A fresh start from a handover is ${costs.freshAgainstCold.text}.`,
      fresh: verified
        ? `Type /clear in ${record.projectName}. The saved handover is picked up automatically.`
        : `This session has no current handover. A fresh session can start from ${where}, or the cold session can write one first, at the re-caching cost.`,
    };
  }
  return undefined;
}

/** One tile, with no path in it. */
export function tileOf(record, { now, user, profiles, folder }) {
  const cache = cacheState(record.cache, now, user.coolingMinutes);
  const model = modelProfile(profiles, record.model);
  const known = record.state !== noReading && record.tokens && record.limits?.compactAt && !isStale(record);
  const tokens = known ? record.tokens.context : null;
  const guard = folder ? readGuardFile(folder, record.sessionId) : undefined;
  const project = readProjectSettings(record.projectRoot);
  const ask = guardOn(user, project, record) && !pathGuardOff(user, project, record.projectRoot);
  const costs = known ? costReport({
    context: tokens, recache: record.cache.recacheTokensIfCold, ttl: ttlKey(record.cache.ttlSeconds) ?? '5m', model,
    fixed: claudeCodeProfile(profiles).fixed, showDollars: user.showDollars, now,
  }) : undefined;
  const life = lifeOf(record, now);
  const popup = known && !life.quiet ? popupFor(record, { cache, costs, user, guard, ask }) : undefined;
  const line = record.lines?.handoverAt;
  return {
    id: record.sessionId,
    project: record.projectName ?? 'session',
    tool: record.tool === 'codex' ? 'Codex' : 'Claude Code',
    model: model?.family ?? (typeof record.model === 'string' ? record.model : 'model unknown'),
    state: known ? record.state : noReading,
    size: known ? k(tokens) : noReading,
    fill: known ? fill(tokens, record.limits.compactAt) : null,
    mark: known && line ? { at: Math.min(1, line.value / record.limits.compactAt), label: line.source === 'rule-of-thumb' ? 'Rule of thumb' : 'Calculated' } : null,
    cache: { state: cache.state, line: cacheLine(cache), minutesLeft: cache.minutesLeft ?? null, expiresAt: cache.minutesLeft ? record.cache.expiresAt : null, coolingMinutes: user.coolingMinutes },
    quiet: life.quiet, ended: !!record.ended,
    guard: guard?.state ?? null,
    guardText: guardNote(guard, user.level, sessionGuardOff(user, project, record)).replace(/^ · /, '') || null, // GML-S08: the strip states the reason
    canAsk: ask,
    popup: popup ?? null,
    dollars: costs?.dollars ?? null,
    rank: popup ? 2 : rank[known ? record.state : noReading] ?? 5,
  };
}

/** GML-U10: is `root` one of the board's folders or inside one? Separators and, on Windows, case are normalised. */
export function inFolders(root, folders, platform = process.platform) {
  if (typeof root !== 'string' || !root || !Array.isArray(folders)) return false;
  const norm = (p) => { let s = String(p).replace(/\\/g, '/').replace(/\/+$/, ''); if (platform === 'win32') s = s.toLowerCase(); return s; };
  const r = norm(root);
  return folders.some((f) => { const d = norm(f); return !!d && (r === d || r.startsWith(d + '/')); });
}

/**
 * True for a local absolute folder (a drive path, or a POSIX path), never a network or device path (\\host\share,
 * \\.\pipe, \\?\, //host). Only these are resolved, so a board written before the board check, or a tampered one, is
 * safe too (branch review H1).
 */
export function localFolder(f) {
  return typeof f === 'string' && f.length <= 1024 && !/[\u0000-\u001f]/.test(f) && !/^[\\/]{2}/.test(f)
    && (/^[A-Za-z]:[\\/]/.test(f) || /^\/(?![\\/])/.test(f));
}

/** Every visible session, this board's live ones first, then most urgent; quiet and ended ones last. Only the yes or no
 * of a folder match leaves this function, never a folder path (GML-U10). */
export function sessionsView({ env = process.env, now = Date.now(), boardFolders = [] } = {}) {
  const r = readableFolder(env);
  if (!r.ok) return { ok: false, message: r.message };
  if (!r.folder || !existsSync(join(r.folder, 'sessions'))) return { ok: true, sessions: [] };
  const user = readUserSettings(r.folder);
  const profiles = loadProfiles(r.folder);
  // Session roots are stored as real paths (ingest), so a board folder typed as an 8.3 short name, through a junction
  // or in another case is resolved the same way before comparing; a folder that cannot be resolved is kept as typed.
  // Only local folders are resolved: resolving a network or device path would reach out on every poll (branch review H1).
  const folders = (Array.isArray(boardFolders) ? boardFolders : []).filter(localFolder).map((f) => { try { return realpathSync.native(f); } catch { return f; } });
  const tiles = [];
  for (const name of readdirSync(join(r.folder, 'sessions'))) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : '';
    if (!validSessionId(id)) continue;
    const record = readJsonPrivate(join(r.folder, 'sessions', name));
    if (record?.schema !== 1 || lifeOf(record, now).hidden) continue;
    // One bad record is skipped, never the whole strip (branch review C4).
    try { tiles.push({ ...tileOf(record, { now, user, profiles, folder: r.folder }), thisBoard: inFolders(record.projectRoot, folders) }); } catch { /* skipped */ }
  }
  const late = (t) => (t.ended ? 2 : t.quiet ? 1 : 0);
  tiles.sort((a, b) => late(a) - late(b) || Number(b.thisBoard) - Number(a.thisBoard) || a.rank - b.rank || a.project.localeCompare(b.project));
  return { ok: true, sessions: tiles, notices: user.notices === true }; // GML-S17: desktop notices, off by default (D8)
}

/** Glance's only write (contract 12): a handover request for an existing, live session. */
export function requestHandover({ env = process.env, sessionId, now = Date.now() } = {}) {
  if (!validSessionId(sessionId)) return { ok: false, status: 400, message: 'That is not a session id.' };
  const r = readableFolder(env);
  if (!r.ok) return { ok: false, status: 409, message: r.message };
  const record = r.folder ? readJsonPrivate(join(r.folder, 'sessions', `${sessionId}.json`)) : undefined;
  if (record?.schema !== 1 || record.ended || lifeOf(record, now).quiet) return { ok: false, status: 404, message: 'That session is not running.' };
  const user = readUserSettings(r.folder);
  const project = readProjectSettings(record.projectRoot);
  if (!guardOn(user, project, record)) return { ok: false, status: 409, message: "SmartZone's guard is off for this session, so it cannot ask for a handover." };
  const off = pathGuardOff(user, project, record.projectRoot);
  if (off) return { ok: false, status: 409, message: requestRefused(off) };
  writeRequest(r.folder, sessionId, now);
  return { ok: true, message: 'Saved. SmartZone asks for the handover when the current turn ends; if the session is idle, send it any message.' };
}
