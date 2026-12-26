// Where a project's handover file is, and whether that path switches the guard off (contract 7.1). The hooks, `now`,
// `status`, `doctor`, the status line and the strip all ask here, so they cannot disagree (GML-S09 repair d). Nothing is
// stored: each call reads the first 12 bytes of the file again.
import { lstatSync } from 'node:fs';
import { effectiveMode } from './guard.mjs';
import { projectPathAllowed, resolveHandoverPath } from './verify.mjs';

const otherFile = 'the handover path holds another file';

/** The handover path for this project (7.1): the person's own path is trusted; any other must be new or ours. */
export function handoverPathFor(user, project, projectRoot) {
  if (!projectRoot) return { ok: false, reason: 'project root unknown' };
  const personal = typeof user.handoverPaths?.[projectRoot] === 'string' ? user.handoverPaths[projectRoot] : undefined;
  const rel = personal ?? project.handoverPath ?? 'HANDOVER.md';
  const where = resolveHandoverPath(projectRoot, rel);
  if (!where.ok) return { ok: false, reason: where.reason };
  if (!personal && !projectPathAllowed(where.path)) return { ok: false, reason: otherFile, firstLine: isFile(where.path) };
  return { ok: true, rel, full: where.path };
}

const isFile = (path) => { try { return lstatSync(path).isFile(); } catch { return false; } };

/**
 * Is the guard off for this project because of its handover path? undefined when it is not, else { reason, firstLine }.
 * `firstLine` is true when the file is there but does not start with `handover-id:`.
 */
export function pathGuardOff(user, project, projectRoot) {
  const path = handoverPathFor(user, project, projectRoot);
  return path.ok ? undefined : { reason: path.reason, firstLine: path.firstLine === true };
}

/** The same for one session on a screen: undefined when its guard is off anyway (level, project, Codex, headless, ended). */
export function sessionGuardOff(user, project, record) {
  const mode = effectiveMode({ level: user.level, tool: record.tool, headless: !record.events?.statusLineAt, projectMode: project.mode });
  return mode === 'off' || record.ended ? undefined : pathGuardOff(user, project, record.projectRoot);
}

/** What a refused handover request says. No path and no file text. */
export const requestRefused = (off) => (off.firstLine
  ? 'The guard is off for this project: its handover file does not start with "handover-id:". If SmartZone wrote this file, put that first line back and ask again. If it is your own file, SmartZone never writes over it: set another path in .kitflint/smartzone.json, for example { "schema": 1, "handoverPath": "docs/HANDOVER.md" }. No request was written.'
  : `The guard is off for this project: the handover path was refused (${off.reason}). No request was written.`);
