#!/usr/bin/env node
// SmartZone status-line command for Claude Code. It reads Claude Code's status-line JSON on stdin, updates the
// session record and prints one line. If Claude Code had a status-line command before SmartZone was installed, that
// command (from the newest byte-exact settings backup in the state folder, contract 6.2) runs with the same input,
// and its first line is shown beside ours (S03 criterion 4). This file, not the core, is the one place that may start
// a process, and only that command.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingest } from '../core/ingest.mjs';
import { readJsonPrivate, readPrivateBytes } from '../core/atomic.mjs';
import { claudeCodeProfile, loadProfiles } from '../core/profiles.mjs';
import { defaultSettingsPath, readUserSettings } from '../core/settings.mjs';
import { guardNote, present } from '../core/format.mjs';
import { leavingSoonNote } from '../core/cold.mjs';
import { readGuard } from '../core/guard-store.mjs';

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

function runPrevious(command, raw, cwd) {
  try {
    const result = spawnSync(command, {
      shell: true, input: raw, timeout: 2000, encoding: 'utf8', windowsHide: true,
      cwd: cwd && existsSync(cwd) ? cwd : undefined, stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return undefined;
    return result.stdout.split(/\r?\n/).find((line) => line.trim())?.trim();
  } catch {
    return undefined;
  }
}

const raw = await readStdin();
let input;
try { input = JSON.parse(raw); } catch { input = undefined; }
if (!input) {
  process.stdout.write('SmartZone: No reading yet\n');
} else {
  const result = ingest('statusline', input);
  if (!result.ok) {
    process.stdout.write(`SmartZone: ${result.message ?? 'No reading yet'}\n`);
  } else {
    const profiles = loadProfiles(result.folder);
    const { coolingMinutes } = readUserSettings(result.folder);
    const shared = claudeCodeProfile(profiles).sharedPrefix;
    const ours = present(result.record, { profiles, coolingMinutes, sharedPrefix: shared, sharedPrefixUsable: false }).text
      + leavingSoonNote(result.record, { profiles, user: readUserSettings(result.folder) })
      + guardNote(readGuard(result.folder, result.record.sessionId), readUserSettings(result.folder).level);
    const previous = previousCommand(result.folder);
    const theirs = previous ? runPrevious(previous, raw, result.record.projectRoot) : undefined;
    process.stdout.write((theirs ? `${ours}  │  ${theirs}` : ours) + '\n');
  }
}
