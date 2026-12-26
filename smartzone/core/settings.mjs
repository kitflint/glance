// Settings that S03 needs (contract section 7): the person's lines and cooling minutes from user.json, and a project
// file's handoverAt line, which may only lower the person's line. Modes are read by the guard (GML-S05), not here.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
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
    level: ['read', 'handover', 'auto'].includes(usable.level) ? usable.level : 'read',
    autoProjects: roots(usable.autoProjects),
    holdColdResume: roots(usable.holdColdResume),
    largeSessionTokens: isCount(usable.largeSessionTokens) ? usable.largeSessionTokens : 100000,
    notices: usable.notices === true,
    showDollars: usable.showDollars === true,
    preCompactNote: usable.preCompactNote === true, // M6 on PreCompact: off unless the person sets the JSON value true
    noteAtHandoverLine: usable.noteAtHandoverLine === true, // M11 (row 29): the same; a project file cannot set it
    // A handover path the person sets for a project root is trusted (7.1); keys are canonical project roots.
    handoverPaths: usable.handoverPaths && typeof usable.handoverPaths === 'object' ? usable.handoverPaths : {},
  };
}

const roots = (v) => (Array.isArray(v) ? v.filter((r) => typeof r === 'string' && r.length > 0 && r.length < 1024) : []);

function readProjectFile(projectRoot) {
  if (typeof projectRoot !== 'string') return undefined;
  const path = join(projectRoot, '.kitflint', 'smartzone.json');
  let fd;
  try {
    if (!lstatSync(path).isFile()) return undefined;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const size = fstatSync(fd).size;
    if (size > 64 * 1024) return { bad: ['file over 64 KB'] };
    const buffer = Buffer.alloc(size);
    readSync(fd, buffer, 0, size, 0);
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return fd === undefined ? undefined : { bad: ['not valid JSON'] };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A handover path a project file may set: segments of letters, digits, dot, dash and underscore, separated by `/`, at
 * most 100 characters, with no `.` or `..` segment and no `.git` or `.claude` folder (any case).
 */
export function projectPathOk(path) {
  if (typeof path !== 'string' || path.length > 100 || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path)) return false;
  return path.split('/').every((part) => part !== '.' && part !== '..' && !['.git', '.claude'].includes(part.toLowerCase()));
}

/**
 * One required heading: one to four words of letters and digits, at most 40 characters. The same rule guards the project
 * file here and the messages to Claude (messages.mjs), so no other text can stand where a heading does.
 */
export function headingOk(h) {
  return typeof h === 'string' && h.length <= 40 && /^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+){0,3}$/u.test(h);
}

const projectFields = new Set(['schema', 'mode', 'handoverPath', 'requiredHeadings', 'minHandoverBytes', 'lines']);

/**
 * The project's own file (7.1), which may only lower behaviour. A bad value falls back to the default and is
 * reported, never half-used; unknown fields are reported. `mode` "auto" is ignored and reported.
 */
export function readProjectSettings(projectRoot) {
  const raw = readProjectFile(projectRoot);
  const out = { mode: undefined, handoverPath: undefined, requiredHeadings: undefined, minHandoverBytes: undefined, unknown: [], bad: [] };
  if (!raw) return out;
  if (raw.bad) { out.bad.push(...raw.bad); return out; }
  if (raw.schema !== 1) { out.bad.push('schema is not 1'); return out; }
  for (const key of Object.keys(raw)) if (!projectFields.has(key)) out.unknown.push(key);
  if (raw.mode !== undefined) {
    if (raw.mode === 'off' || raw.mode === 'ask') out.mode = raw.mode;
    else out.bad.push(raw.mode === 'auto' ? 'mode "auto" is ignored in a project file' : 'mode');
  }
  // The project file comes from the repository, and these two values are shown to Claude inside SmartZone's own
  // messages. So they must look like a plain path and plain headings, never a sentence (R078 review).
  if (raw.handoverPath !== undefined) {
    if (projectPathOk(raw.handoverPath)) out.handoverPath = raw.handoverPath; else out.bad.push('handoverPath');
  }
  if (raw.requiredHeadings !== undefined) {
    const ok = Array.isArray(raw.requiredHeadings) && raw.requiredHeadings.length > 0 && raw.requiredHeadings.length <= 20
      && raw.requiredHeadings.every(headingOk);
    if (ok) out.requiredHeadings = raw.requiredHeadings; else out.bad.push('requiredHeadings');
  }
  if (raw.minHandoverBytes !== undefined) {
    if (Number.isInteger(raw.minHandoverBytes) && raw.minHandoverBytes >= 100 && raw.minHandoverBytes <= 65536) out.minHandoverBytes = raw.minHandoverBytes;
    else out.bad.push('minHandoverBytes');
  }
  return out;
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

/** Claude Code's user settings file: CLAUDE_CONFIG_DIR when it is absolute, else ~/.claude (the file install targets). */
export function defaultSettingsPath(env = process.env) {
  const base = env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(homedir(), '.claude');
  return join(base, 'settings.json');
}
