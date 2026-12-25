// The `smartzone` guard commands (GML-S07 criterion 4): status, pause, resume, skip, now, watch and doctor. Glance
// calls these same functions (GML-S04) and never types into a terminal itself. Output names projects by folder name
// only, never by path, and carries no screen, prompt or file text.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonPrivate } from '../core/atomic.mjs';
import { validSessionId } from '../core/ids.mjs';
import { applyEvent, listGuards, readGuard, writeRequest } from '../core/guard-store.mjs';
import { pathGuardOff, requestRefused, sessionGuardOff } from '../core/handover-path.mjs';
import { guardOffNote, waitNote } from '../core/format.mjs';
import { effectiveMode } from '../core/guard.mjs';
import { claudeCodeProfile, loadProfiles } from '../core/profiles.mjs';
import { readProjectSettings, readUserSettings } from '../core/settings.mjs';
import { checkPrivate, stateFolder } from '../core/state-folder.mjs';

function records(folder) {
  const dir = join(folder, 'sessions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith('.json') && validSessionId(n.slice(0, -5)))
    .map((n) => readJsonPrivate(join(dir, n))).filter((r) => r?.schema === 1);
}

/** A session id, a unique prefix of at least 8 characters, or a unique project folder name. */
export function findSession(folder, text) {
  if (typeof text !== 'string' || !text) return { ok: false, message: 'Name a session: its id, the first 8 characters of it, or its project folder name.' };
  const all = records(folder);
  const byId = all.filter((r) => r.sessionId === text || (text.length >= 8 && r.sessionId.startsWith(text)));
  const matches = byId.length ? byId : all.filter((r) => !r.ended && r.projectName === text);
  if (matches.length === 1) return { ok: true, sessionId: matches[0].sessionId, record: matches[0] };
  return { ok: false, message: matches.length ? `"${text}" matches ${matches.length} sessions; use more of the session id.` : `No session matches "${text}".` };
}

export function statusText(folder) {
  const lines = [];
  const user = readUserSettings(folder);
  for (const g of listGuards(folder)) {
    const r = readJsonPrivate(join(folder, 'sessions', `${g.sessionId}.json`));
    const name = r?.projectName ?? 'unknown project';
    const off = r?.schema === 1 ? sessionGuardOff(user, readProjectSettings(r.projectRoot), r) : undefined;
    const extra = g.state === 'FAILED' ? ` (${g.failedReason})` : g.state === 'PAUSED' ? ` (was ${g.pausedFrom}${g.pauseReason === 'usage limit' ? ', usage limit' : ''})` : '';
    lines.push(`${g.sessionId.slice(0, 8)}  ${name}  ${g.state}${extra}${g.handoverId ? `  handover ${g.handoverId.slice(0, 8)}` : ''}${off ? guardOffNote(off) : waitNote(g)}`);
  }
  return lines.length ? lines.join('\n') : 'No guarded sessions yet.';
}

const modeFor = (folder, record, platform) => {
  const user = readUserSettings(folder);
  const project = readProjectSettings(record.projectRoot);
  return effectiveMode({ level: user.level, tool: 'claude-code', projectMode: project.mode, autoAllowed: user.autoProjects.includes(record.projectRoot), driverVerified: false, platform });
};

/** pause, resume and skip: one guard event, under the session lock. `dryRun` reports and changes nothing. */
export function guardCommand(folder, kind, sessionText, { now = Date.now(), dryRun = false, platform = process.platform } = {}) {
  const found = findSession(folder, sessionText);
  if (!found.ok) return found;
  const mode = modeFor(folder, found.record, platform);
  if (mode === 'off') return { ok: false, message: 'The guard is off for this session (Read level, or the project turned it off).' };
  const before = readGuard(folder, found.sessionId)?.state ?? 'ARMED';
  if (dryRun) return { ok: true, message: `Dry run: would send ${kind} to ${found.sessionId.slice(0, 8)} (now ${before}). Nothing was changed.` };
  const r = applyEvent(folder, found.sessionId, { type: kind, at: now }, { mode });
  if (!r.ok) return { ok: false, message: 'That session is busy; try again in a moment.' };
  // The claim and request side effects are done by applyEvent itself (GML-S18).
  if (r.guard.state === before) return { ok: false, message: `${found.sessionId.slice(0, 8)}: nothing to do; it stays ${before}.` };
  return { ok: true, message: `${found.sessionId.slice(0, 8)}: ${before} -> ${r.guard.state}` };
}

/** `now`: writes a handover request; the session's next Stop sends M1 (section 5, ask mode). */
export function nowCommand(folder, sessionText, { now = Date.now(), dryRun = false, platform = process.platform } = {}) {
  const found = findSession(folder, sessionText);
  if (!found.ok) return found;
  if (modeFor(folder, found.record, platform) === 'off') return { ok: false, message: 'The guard is off for this session (Read level, or the project turned it off).' };
  // A request nothing will act on is never written: the hooks stay silent while the handover path is refused (repair d).
  const off = pathGuardOff(readUserSettings(folder), readProjectSettings(found.record.projectRoot), found.record.projectRoot);
  if (off) return { ok: false, message: requestRefused(off) };
  if (dryRun) return { ok: true, message: 'Dry run: would ask for a handover at the next end of turn. Nothing was changed.' };
  writeRequest(folder, found.sessionId, now);
  return { ok: true, message: 'A handover will be asked for at the end of the current turn. The request lasts 30 minutes.' };
}

/** `doctor`: plain-language checks; it changes nothing. */
export function doctorText(env = process.env, { platform = process.platform, f1Fixed = false } = {}) {
  const out = [];
  const folder = stateFolder(env);
  const priv = folder ? checkPrivate(folder, env) : { ok: false, reason: 'no state folder' };
  if (!priv.ok) return `State folder is not private (${priv.reason}). SmartZone reads nothing until this is fixed.`;
  out.push('State folder: private.');
  const user = readUserSettings(folder);
  out.push(`Level: ${user.level}.`);
  const all = records(folder);
  if (user.level !== 'read' && !all.some((r) => r.events?.statusLineAt)) out.push('Warning: Handover level is on, but no status line has run yet, so every session counts as headless and the guard stays off.');
  if (user.level === 'auto' && platform === 'win32' && !f1Fixed) out.push('Auto is unavailable on Windows until the GML-08 fix is accepted; sessions run in ask mode.');
  const cc = claudeCodeProfile(loadProfiles(folder));
  const versions = new Set(all.filter((r) => r.tool === 'claude-code').map((r) => r.toolVersion).filter(Boolean)); // Codex records carry Codex's version
  const plainVersion = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/; // anything else (escape codes, newlines, very long) is not printed raw
  for (const v of versions) if (!cc.testedVersions.includes(v)) out.push(`Claude Code ${typeof v === 'string' && plainVersion.test(v) ? v : '(an unrecognised version)'}: compaction point last checked on ${cc.testedVersions.join(', ')}.`);
  const roots = new Set(all.filter((r) => !r.ended).map((r) => r.projectRoot).filter(Boolean));
  for (const root of roots) {
    const p = readProjectSettings(root);
    const name = root.split(/[\\/]/).filter(Boolean).pop();
    for (const k of p.unknown) out.push(`${name}: unknown field "${k}" in .kitflint/smartzone.json is ignored.`);
    for (const b of p.bad) out.push(`${name}: ${b} in .kitflint/smartzone.json is not used.`);
    const off = pathGuardOff(user, p, root);
    if (off && user.level !== 'read') out.push(`${name}: the guard is off for this project because the handover path was refused (${off.reason}).`);
  }
  return out.join('\n');
}
