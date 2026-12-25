#!/usr/bin/env node
// SmartZone status-line command for Claude Code. It reads Claude Code's status-line JSON on stdin, updates the
// session record and prints one line. If Claude Code had a status-line command before SmartZone was installed, that
// command (from the newest byte-exact settings backup in the state folder, contract 6.2) runs with the same input,
// and its first line is shown beside ours (S03 criterion 4). This file, not the core, is the one place that may start
// a process, and only that command.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingest } from '../core/ingest.mjs';
import { readJsonPrivate, readPrivateBytes } from '../core/atomic.mjs';
import { claudeCodeProfile, loadProfiles } from '../core/profiles.mjs';
import { defaultSettingsPath, readProjectSettings, readUserSettings } from '../core/settings.mjs';
import { guardNote, present } from '../core/format.mjs';
import { leavingSoonNote } from '../core/cold.mjs';
import { readGuard } from '../core/guard-store.mjs';
import { sessionGuardOff } from '../core/handover-path.mjs';
import { checkPrivate, stateFolder } from '../core/state-folder.mjs';

const ownCommand = /smartzone[\\/]+bin[\\/]+statusline\.mjs/;
const ownPath = fileURLToPath(import.meta.url); // the folder may have any name

function readStdin(limit = 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    process.stdin.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(size <= limit ? Buffer.concat(chunks).toString('utf8') : ''));
    process.stdin.on('error', () => resolve(''));
  });
}

/**
 * The person's previous status-line command, kept from before install, unless it is SmartZone's own. It comes only
 * from the current install (the newest install record, which uninstall removes), only when that install is in the user
 * settings file, and only from the backup that record names with a matching checksum: never from another settings
 * file or an old backup (GML-S11 review m6). Anything else means no previous command.
 */
export function previousCommand(folder, env = process.env) {
  const backups = join(folder, 'backups');
  if (!existsSync(backups)) return undefined;
  const newest = readdirSync(backups).filter((n) => /^install-[0-9TZ.-]+\.json$/.test(n)).sort().pop();
  const record = newest ? readJsonPrivate(join(backups, newest)) : undefined;
  if (record?.schema !== 1 || record.settingsPath !== defaultSettingsPath(env) || record.existed !== true) return undefined;
  if (typeof record.backup !== 'string' || !/^settings-[0-9TZ:.-]+\.json$/.test(record.backup)) return undefined;
  const bytes = readPrivateBytes(join(backups, record.backup), 4 * 1024 * 1024);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== record.beforeSha256) return undefined;
  let command;
  try { command = JSON.parse(bytes.toString('utf8'))?.statusLine?.command; } catch { return undefined; }
  return typeof command === 'string' && command.trim() && !ownCommand.test(command) && !command.includes(ownPath) ? command : undefined;
}

/** The previous command's time limit: 2 s, or SMARTZONE_PREVIOUS_TIMEOUT_MS between 500 and 10000 (a test seam for slow CI). */
const previousTimeoutMs = (() => {
  const v = Number(process.env.SMARTZONE_PREVIOUS_TIMEOUT_MS);
  return Number.isInteger(v) && v >= 500 && v <= 10000 ? v : 2000;
})();

const previousOutputLimit = 64 * 1024;

/** After the previous command exits, output still in the pipe gets at most this long (R146 item 5). */
const previousSettleMs = 100;

/**
 * Runs the person's previous command with the same input and returns its first non-empty line, or undefined. On the
 * time limit the whole process tree is ended, not just the shell: on Linux and macOS the command leads its own process
 * group, on Windows taskkill ends the tree (branch review C7). A command that finishes in time is left alone.
 */
function runPrevious(command, raw, cwd) {
  const windows = process.platform === 'win32';
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, {
        shell: true, windowsHide: true, detached: !windows,
        cwd: cwd && existsSync(cwd) ? cwd : undefined, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch { resolve(undefined); return; }
    let out = '';
    let done = false;
    let settle;
    const finish = (value) => { if (!done) { done = true; clearTimeout(timer); clearTimeout(settle); resolve(value); } };
    const timer = setTimeout(() => {
      finish(undefined);
      endTree(child.pid, windows);
      // Its pipes are let go, so a process taskkill missed cannot keep the status line running (R078 review).
      child.stdout.destroy(); child.stdin.destroy(); child.unref();
    }, previousTimeoutMs);
    child.on('error', () => finish(undefined));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (out.length < previousOutputLimit) out += chunk; });
    // Finished when the command exits, not on 'close': 'close' waits for every process holding its output, and a
    // background process the command left behind could hold it until the time limit (R146 item 5). Output still in the
    // pipe gets a short wait; then the pipes are let go, as on the time limit. The command itself is not ended.
    child.on('exit', (code) => {
      if (done) return;
      const settled = () => {
        if (done) return;
        finish(code === 0 ? out.split(/\r?\n/).find((line) => line.trim())?.trim() : undefined);
        child.stdout.destroy(); child.stdin.destroy(); child.unref();
      };
      settle = setTimeout(settled, previousSettleMs);
      child.once('close', settled);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(raw);
  });
}

function endTree(pid, windows) {
  if (!pid) return;
  if (windows) {
    // Never a path relative to the current folder; started and not waited for, so a slow taskkill is not itself cut short.
    const root = process.env.SystemRoot && win32.isAbsolute(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\Windows';
    const taskkill = win32.join(root, 'System32', 'taskkill.exe');
    try { spawn(taskkill, ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* best effort */ }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

const raw = await readStdin();
let input;
try { input = JSON.parse(raw); } catch { input = undefined; }
if (!input) {
  process.stdout.write('SmartZone: No reading yet\n');
} else {
  let result;
  try { result = ingest('statusline', input); } catch { result = { ok: false }; } // never a blank line (branch review)
  if (!result.ok) {
    // The person's own previous command still shows when only SmartZone's reading failed, as long as the state folder
    // is usable, since that is where the install record is (branch review core 7c and C7).
    const ours = `SmartZone: ${result.message ?? 'No reading yet'}`;
    let theirs;
    try {
      const folder = stateFolder();
      const previous = folder && checkPrivate(folder).ok ? previousCommand(folder) : undefined;
      const cwd = input.workspace?.project_dir ?? input.cwd;
      theirs = previous ? await runPrevious(previous, raw, typeof cwd === 'string' ? cwd : undefined) : undefined;
    } catch { theirs = undefined; }
    process.stdout.write((theirs ? `${ours}  │  ${theirs}` : ours) + '\n');
  } else {
    let ours;
    try {
      const profiles = loadProfiles(result.folder);
      const user = readUserSettings(result.folder);
      const shared = claudeCodeProfile(profiles).sharedPrefix;
      ours = present(result.record, { profiles, coolingMinutes: user.coolingMinutes, sharedPrefix: shared, sharedPrefixUsable: false }).text
        + leavingSoonNote(result.record, { profiles, user })
        + guardNote(readGuard(result.folder, result.record.sessionId), user.level, sessionGuardOff(user, readProjectSettings(result.record.projectRoot), result.record));
    } catch { ours = 'SmartZone: No reading yet'; } // a bad state file never blanks the line (branch review)
    const previous = previousCommand(result.folder);
    const theirs = previous ? await runPrevious(previous, raw, result.record.projectRoot) : undefined;
    process.stdout.write((theirs ? `${ours}  │  ${theirs}` : ours) + '\n');
  }
}
