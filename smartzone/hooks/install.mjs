// Install and uninstall (GML-S06 criterion 4). Install shows the exact settings change, saves a byte-exact backup in
// the state folder and writes the absolute path to Node into each command, refusing in plain words if Node cannot be
// found there. Uninstall puts the backup back byte for byte, and only if the settings are still exactly what install
// wrote, so a later change by the person is never thrown away.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonPrivate, readPrivateBytes, writeJsonAtomic } from '../core/atomic.mjs';
import { hookKinds } from './handle.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const hookScript = join(here, '..', 'bin', 'hook.mjs');
export const statusLineScript = join(here, '..', 'bin', 'statusline.mjs');
const ours = /smartzone[\\/]+bin[\\/]+(hook|statusline)\.mjs/;
/** Our commands, found by the scripts' real paths (the folder may have any name) or by the usual folder name. */
const escaped = (p) => JSON.stringify(p).slice(1, -1);
const isOurs = (settingsText) => settingsText.includes(escaped(hookScript)) || settingsText.includes(escaped(statusLineScript)) || ours.test(settingsText);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stamp = (at) => new Date(at).toISOString().replace(/:/g, '-');

export { defaultSettingsPath } from '../core/settings.mjs';

/** A settings file that is a link is refused, so the rename never replaces a link with a plain file (GML-S11 m5). */
function linkProblem(settingsPath) {
  let info;
  try { info = lstatSync(settingsPath); } catch { return undefined; }
  return info.isSymbolicLink()
    ? 'Your Claude Code settings file is a link, so SmartZone changed nothing. Run the command again with --settings <the file it points to>.'
    : undefined;
}

/** Node must be an absolute path to a real file that a hook can start without a shell lookup (GML-S01 fact 8). */
export function nodeProblem(nodePath) {
  if (typeof nodePath !== 'string' || !isAbsolute(nodePath)) return 'SmartZone needs the full path to Node, and was not given one.';
  if (unsafeInCommand(nodePath)) return 'The path to Node contains a character SmartZone cannot put in a command safely.';
  try { if (!statSync(nodePath).isFile()) throw new Error(); } catch {
    return `SmartZone could not find Node at ${nodePath}. Install Node, then run the install again with that Node.`;
  }
  return undefined;
}

/**
 * Claude Code runs these commands through a shell, which still expands $, backticks and (cmd) % and ! inside double
 * quotes; a backslash is a path separator only on Windows (R078 review).
 */
function unsafeInCommand(path) {
  return /["\r\n$`%!]/.test(path) || (process.platform !== 'win32' && path.includes('\\'));
}

const quote = (p) => `"${p}"`;

/**
 * Claude Code's time limit for each hook, in seconds. A cancelled run at one of these four can lose a request, a check
 * or a resume, so they get 15; the others run often or carry little, and a stuck one would hold every tool call, so
 * they get 5 (GML-S09, R370 decision 8). SmartZone's own aim is far shorter (bin/hook.mjs).
 */
const longLimit = new Set(['Stop', 'UserPromptSubmit', 'SessionStart', 'SessionEnd']);
export const hookTimeout = (kind) => (longLimit.has(kind) ? 15 : 5);

/** A plain line diff of two texts, enough to show the exact settings change. */
export function lineDiff(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  const n = a.length, m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push(`  ${a[i]}`); i++; j++; } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push(`- ${a[i++]}`); else out.push(`+ ${b[j++]}`);
  }
  while (i < n) out.push(`- ${a[i++]}`);
  while (j < m) out.push(`+ ${b[j++]}`);
  return out.join('\n');
}

/** The settings with SmartZone added: our status line, and at Handover level our hook after the person's own hooks. */
export function withSmartZone(settings, { level, nodePath }) {
  const next = structuredClone(settings);
  next.statusLine = { ...(settings.statusLine && typeof settings.statusLine === 'object' ? settings.statusLine : {}), type: 'command', command: `${quote(nodePath)} ${quote(statusLineScript)}` };
  if (level === 'handover' || level === 'auto') {
    next.hooks = settings.hooks && typeof settings.hooks === 'object' ? structuredClone(settings.hooks) : {};
    for (const kind of hookKinds) {
      const list = Array.isArray(next.hooks[kind]) ? next.hooks[kind] : [];
      list.push({ hooks: [{ type: 'command', command: `${quote(nodePath)} ${quote(hookScript)}`, timeout: hookTimeout(kind) }] });
      next.hooks[kind] = list;
    }
  }
  return next;
}

function writeAtomicBytes(path, bytes) {
  const temporary = join(dirname(path), `.${randomBytes(6).toString('hex')}.smartzone.tmp`);
  let mode = 0o600; // a new file is private; an existing one keeps its own permission bits (GML-S11 m5)
  try { mode = statSync(path).mode & 0o777; } catch { /* no file yet */ }
  writeFileSync(temporary, bytes, { flag: 'wx', mode });
  try { renameSync(temporary, path); } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

/**
 * R170 A6: the settings read again just before a write. Unchanged means: still absent if it was absent, or the same
 * bytes (SHA-256) as the first read. Claude Code may write its settings at any time; a change since then wins.
 */
function stillAsRead(path, bytes) {
  let now;
  try { now = readFileSync(path); } catch (error) { return bytes === null && error?.code === 'ENOENT'; }
  return bytes !== null && sha(now) === sha(bytes);
}

/** Sets `level` in user.json, keeping every other field. */
function setLevel(folder, level) {
  const current = readJsonPrivate(join(folder, 'user.json'), 64 * 1024);
  const next = current?.schema === 1 ? { ...current, level } : { schema: 1, level };
  writeJsonAtomic(folder, 'user.json', next, { limit: 64 * 1024 });
}

/**
 * Returns { ok, message, diff }. `dryRun` shows the change and writes nothing. `level` is "read" (status line only)
 * or "handover" (status line and hooks); "auto" also needs the watcher (GML-S07) and is refused here.
 */
export function install({ settingsPath, folder, level = 'read', nodePath = process.execPath, dryRun = false, now = Date.now(), hooks = {} }) {
  if (!['read', 'handover'].includes(level)) return { ok: false, message: 'Install supports the levels "read" and "handover". Auto comes with the watcher.' };
  const scripts = [hookScript, statusLineScript].some(unsafeInCommand)
    ? 'SmartZone is in a folder whose path contains a character it cannot put in a command safely. Move it to a plain folder and install again.'
    : undefined;
  const problem = nodeProblem(nodePath) ?? scripts ?? linkProblem(settingsPath);
  if (problem) return { ok: false, message: problem };
  const exists = existsSync(settingsPath);
  const bytes = exists ? readFileSync(settingsPath) : null;
  let settings = {};
  if (exists) {
    try { settings = JSON.parse(bytes.toString('utf8')); } catch { return { ok: false, message: 'Your Claude Code settings file is not valid JSON, so SmartZone changed nothing.' }; }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { ok: false, message: 'Your Claude Code settings file is not a JSON object, so SmartZone changed nothing.' };
  }
  if (isOurs(JSON.stringify(settings))) return { ok: false, message: 'SmartZone is already installed in these settings. Run uninstall first.' };
  const next = withSmartZone(settings, { level, nodePath });
  const text = JSON.stringify(next, null, 2) + '\n';
  const diff = lineDiff(exists ? JSON.stringify(settings, null, 2) : '', JSON.stringify(next, null, 2));
  if (dryRun) return { ok: true, dryRun: true, diff, message: 'Dry run: nothing was written.' };

  const backups = join(folder, 'backups');
  mkdirPrivate(backups);
  const name = stamp(now);
  if (exists) writeJsonAtomic(backups, `settings-${name}.json`, null, { raw: bytes, limit: 4 * 1024 * 1024 });
  writeJsonAtomic(backups, `install-${name}.json`, { schema: 1, settingsPath, existed: exists, backup: exists ? `settings-${name}.json` : null, beforeSha256: exists ? sha(bytes) : null, installedSha256: sha(Buffer.from(text)), level });
  hooks.beforeSettingsWrite?.(); // a test seam; no caller passes it in the product
  if (!stillAsRead(settingsPath, bytes)) {
    rmSync(join(backups, `install-${name}.json`), { force: true }); // so a later uninstall does not act on it
    return { ok: false, message: 'Your Claude Code settings changed while SmartZone was installing, so nothing was changed. Run install again.' };
  }
  writeAtomicBytes(settingsPath, text);
  setLevel(folder, level);
  return { ok: true, diff, message: `SmartZone is installed at level ${level}. A byte-exact copy of your old settings is in the SmartZone state folder.` };
}

const mkdirPrivate = (p) => mkdirSync(p, { recursive: true, mode: 0o700 });
const changedWhileUninstalling = 'Your Claude Code settings changed while SmartZone was uninstalling, so nothing was changed. Run uninstall again.';

/** Restores the newest install's backup, byte for byte, if the settings are still exactly what that install wrote. */
export function uninstall({ settingsPath, folder, dryRun = false, hooks = {} }) {
  const backups = join(folder, 'backups');
  const newest = existsSync(backups) ? readdirSync(backups).filter((n) => /^install-[0-9TZ.-]+\.json$/.test(n)).sort().pop() : undefined;
  const record = newest ? readJsonPrivate(join(backups, newest)) : undefined;
  if (!record || record.settingsPath !== settingsPath) return { ok: false, message: 'There is no SmartZone install to undo for these settings.' };
  const link = linkProblem(settingsPath);
  if (link) return { ok: false, message: link };
  const current = existsSync(settingsPath) ? readFileSync(settingsPath) : null;
  if (!current || sha(current) !== record.installedSha256) {
    return { ok: false, message: 'Your settings changed after SmartZone was installed, so uninstall changed nothing. Remove the SmartZone statusLine and hook entries by hand; your old settings are kept in the SmartZone state folder.' };
  }
  if (record.existed) {
    // Only the backup this install record's own name points to, read as a private file (R078 review).
    const original = record.backup === newest.replace(/^install-/, 'settings-')
      ? readPrivateBytes(join(backups, record.backup), 4 * 1024 * 1024) : undefined;
    if (!original || sha(original) !== record.beforeSha256) return { ok: false, message: 'The saved copy of your old settings does not match its checksum, so uninstall changed nothing.' };
    if (dryRun) return { ok: true, message: 'Dry run: uninstall would put your old settings back byte for byte. Nothing was changed.' };
    hooks.beforeSettingsWrite?.(); // a test seam; no caller passes it in the product
    if (!stillAsRead(settingsPath, current)) return { ok: false, message: changedWhileUninstalling };
    writeAtomicBytes(settingsPath, original);
  } else {
    if (dryRun) return { ok: true, message: 'Dry run: uninstall would remove the settings file SmartZone created. Nothing was changed.' };
    hooks.beforeSettingsWrite?.(); // a test seam; no caller passes it in the product
    if (!stillAsRead(settingsPath, current)) return { ok: false, message: changedWhileUninstalling };
    rmSync(settingsPath, { force: true });
  }
  rmSync(join(backups, newest), { force: true });
  setLevel(folder, 'read');
  return { ok: true, message: 'SmartZone is uninstalled, and your old settings are back byte for byte.' };
}
