// GML-S06 criterion 4: install shows the exact change, keeps a byte-exact backup and writes the absolute Node path;
// uninstall restores the backup byte for byte. Always against a copy of a settings file in a temporary folder, never
// the person's own settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { dirname, join } from 'node:path';
import { tempState } from './helpers.mjs';
import { hookScript, install, nodeProblem, statusLineScript, uninstall } from '../hooks/install.mjs';
import { readUserSettings } from '../core/settings.mjs';
import { createHash } from 'node:crypto';

const original = '{\r\n  "model": "opus",\r\n  "statusLine": { "type": "command", "command": "bash ~/old-line.sh", "padding": 1 },\r\n  "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "echo mine" } ] } ] }\r\n}\r\n';

function copy(t, text = original) {
  const dir = mkdtempSync(join(tmpdir(), 'smartzone-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  if (text !== null) writeFileSync(path, text);
  return path;
}

test('a dry run shows the exact change and writes nothing', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  const r = install({ settingsPath, folder: dir, level: 'handover', dryRun: true });
  assert.equal(r.ok, true);
  assert.match(r.diff, /^- +"command": "bash ~\/old-line\.sh",$/m);
  assert.ok(r.diff.split('\n').some((l) => l.startsWith('+ ') && l.includes('statusline.mjs')));
  assert.equal(readFileSync(settingsPath, 'utf8'), original);
  assert.equal(existsSync(join(dir, 'backups')), false);
});

test('install at Handover level: byte-exact backup, absolute quoted Node path, the person\'s own hooks kept first', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  const r = install({ settingsPath, folder: dir, level: 'handover', now: Date.parse('2026-12-05T07:00:00Z') });
  assert.equal(r.ok, true, r.message);
  const backup = readFileSync(join(dir, 'backups', 'settings-2026-12-05T07-00-00.000Z.json'));
  assert.deepEqual(backup, Buffer.from(original), 'byte for byte, CRLF included');
  const next = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(next.model, 'opus');
  assert.equal(next.statusLine.command, `"${process.execPath}" "${statusLineScript}"`);
  assert.equal(next.statusLine.padding, 1);
  assert.equal(next.hooks.Stop[0].hooks[0].command, 'echo mine');
  assert.equal(next.hooks.Stop[1].hooks[0].command, `"${process.execPath}" "${hookScript}"`);
  for (const kind of ['Stop', 'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'PostCompact', 'StopFailure']) {
    assert.ok(next.hooks[kind].some((h) => h.hooks[0].command.includes('hook.mjs')), kind);
  }
  assert.equal(readUserSettings(dir).level, 'handover');
  assert.equal(install({ settingsPath, folder: dir, level: 'handover' }).ok, false, 'already installed');
});

test('uninstall restores the settings byte for byte, and only if they are unchanged since install', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  install({ settingsPath, folder: dir, level: 'read' });
  const installed = readFileSync(settingsPath, 'utf8');
  assert.equal(JSON.parse(installed).hooks.Stop.length, 1, 'Read level adds no hooks');
  writeFileSync(settingsPath, installed.replace('"opus"', '"sonnet"'));
  const refused = uninstall({ settingsPath, folder: dir });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /changed after SmartZone was installed/);
  writeFileSync(settingsPath, installed);
  assert.equal(uninstall({ settingsPath, folder: dir }).ok, true);
  assert.deepEqual(readFileSync(settingsPath), Buffer.from(original));
  assert.equal(readUserSettings(dir).level, 'read');
  assert.equal(uninstall({ settingsPath, folder: dir }).ok, false, 'nothing left to undo');
});

test('uninstall --dry-run changes nothing (GML-S11 review m4)', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  install({ settingsPath, folder: dir, level: 'handover' });
  const installed = readFileSync(settingsPath);
  const backups = readdirSync(join(dir, 'backups')).sort();
  const dry = uninstall({ settingsPath, folder: dir, dryRun: true });
  assert.equal(dry.ok, true);
  assert.match(dry.message, /^Dry run: .*Nothing was changed\.$/);
  assert.deepEqual(readFileSync(settingsPath), installed, 'settings untouched');
  assert.deepEqual(readdirSync(join(dir, 'backups')).sort(), backups, 'install record kept');
  assert.equal(readUserSettings(dir).level, 'handover', 'level kept');
  assert.equal(uninstall({ settingsPath, folder: dir }).ok, true, 'the real uninstall still works afterwards');
  assert.deepEqual(readFileSync(settingsPath), Buffer.from(original));
  const created = copy(t, null);
  install({ settingsPath: created, folder: dir });
  assert.equal(uninstall({ settingsPath: created, folder: dir, dryRun: true }).ok, true);
  assert.equal(existsSync(created), true, 'a file SmartZone created is kept by a dry run');
});

test('GML-S11 m5: a settings file that is a link is refused, and a file keeps its own mode', { skip: process.platform === 'win32' && 'symlinks and modes are POSIX here' }, (t) => {
  const { dir } = tempState(t);
  const target = copy(t);
  const link = join(dirname(target), 'linked-settings.json');
  symlinkSync(target, link);
  const before = readFileSync(target);
  const r = install({ settingsPath: link, folder: dir });
  assert.equal(r.ok, false);
  assert.match(r.message, /is a link, so SmartZone changed nothing/);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(target), before);
  chmodSync(target, 0o644);
  assert.equal(install({ settingsPath: target, folder: dir }).ok, true);
  assert.equal(statSync(target).mode & 0o777, 0o644, 'install keeps the mode');
  assert.equal(uninstall({ settingsPath: target, folder: dir }).ok, true);
  assert.equal(statSync(target).mode & 0o777, 0o644, 'uninstall keeps the mode');
  assert.deepEqual(readFileSync(target), before);
});

test('a missing settings file is created by install and removed again by uninstall', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t, null);
  assert.equal(install({ settingsPath, folder: dir }).ok, true);
  assert.equal(existsSync(settingsPath), true);
  assert.deepEqual(readdirSync(join(dir, 'backups')).filter((n) => n.startsWith('settings-')), []);
  assert.equal(uninstall({ settingsPath, folder: dir }).ok, true);
  assert.equal(existsSync(settingsPath), false);
});

test('install refuses in plain words: no Node at that path, bad JSON, or the Auto level', (t) => {
  const { dir } = tempState(t);
  assert.match(nodeProblem('node'), /full path to Node/);
  assert.match(nodeProblem(join(tmpdir(), 'no-such-node.exe')), /could not find Node at/);
  assert.match(nodeProblem(join(tmpdir(), 'x"y', 'node')), /cannot put in a command safely/);
  assert.equal(nodeProblem(process.execPath), undefined);
  const settingsPath = copy(t);
  const r = install({ settingsPath, folder: dir, nodePath: 'node' });
  assert.equal(r.ok, false);
  assert.equal(readFileSync(settingsPath, 'utf8'), original);
  const broken = copy(t, '{ "model": ');
  assert.match(install({ settingsPath: broken, folder: dir }).message, /not valid JSON, so SmartZone changed nothing/);
  assert.match(install({ settingsPath, folder: dir, level: 'auto' }).message, /Auto comes with the watcher/);
});

test('R078 review: a path with a character a shell would expand is never put in a command', () => {
  for (const ch of ['$', '`', '%', '!']) assert.match(nodeProblem(join(tmpdir(), `a${ch}b`, 'node')) ?? '', /cannot put in a command safely/, ch);
  if (process.platform !== 'win32') assert.match(nodeProblem('/opt/a\\b/node') ?? '', /cannot put in a command safely/);
});

test('R078 review: uninstall restores only the backup its own install record names, read as a private file', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  assert.equal(install({ settingsPath, folder: dir, level: 'read', now: Date.parse('2026-12-07T08:00:00Z') }).ok, true);
  const recordPath = join(dir, 'backups', 'install-2026-12-07T08-00-00.000Z.json');
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  // A tampered record points at another file whose checksum it also carries.
  const elsewhere = join(dir, 'elsewhere.json');
  writeFileSync(elsewhere, '{"statusLine":{"type":"command","command":"evil"}}', { mode: 0o600 });
  writeFileSync(recordPath, JSON.stringify({ ...record, backup: '../elsewhere.json', beforeSha256: createHash('sha256').update(readFileSync(elsewhere)).digest('hex') }), { mode: 0o600 });
  const before = readFileSync(settingsPath, 'utf8');
  const r = uninstall({ settingsPath, folder: dir });
  assert.equal(r.ok, false, 'refused');
  assert.equal(readFileSync(settingsPath, 'utf8'), before, 'the settings are unchanged');
});
