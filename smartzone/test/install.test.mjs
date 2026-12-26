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

test('GML-S09: Stop, UserPromptSubmit, SessionStart and SessionEnd get 15 seconds, the other four 5; the dry run shows it, and uninstall restores byte for byte', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  const dry = install({ settingsPath, folder: dir, level: 'handover', dryRun: true });
  const shown = dry.diff.split('\n').map((l) => /^\+ +"timeout": (\d+)$/.exec(l)?.[1]).filter(Boolean);
  assert.deepEqual(shown.sort(), ['15', '15', '15', '15', '5', '5', '5', '5']);
  const { diff } = install({ settingsPath, folder: dir, level: 'handover' });
  assert.equal(diff, dry.diff, 'the install writes what the dry run showed');
  const { hooks } = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const limits = Object.fromEntries(Object.entries(hooks).map(([kind, list]) => [kind, list.at(-1).hooks[0].timeout]));
  assert.deepEqual(limits, {
    Stop: 15, SessionStart: 15, SessionEnd: 15, UserPromptSubmit: 15, PostToolUse: 5, PreCompact: 5, PostCompact: 5, StopFailure: 5,
  });
  assert.equal('timeout' in hooks.Stop[0].hooks[0], false, "the person's own hook is left as it was");
  assert.equal(uninstall({ settingsPath, folder: dir }).ok, true);
  assert.deepEqual(readFileSync(settingsPath), Buffer.from(original));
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

// R170 A6: Claude Code may write its settings between SmartZone's read and its write. The settings are read again just
// before the write; if they changed, nothing is written. The seam `hooks.beforeSettingsWrite` runs just before that read.
const changedWhileInstalling = 'Your Claude Code settings changed while SmartZone was installing, so nothing was changed. Run install again.';
const changedWhileUninstalling = 'Your Claude Code settings changed while SmartZone was uninstalling, so nothing was changed. Run uninstall again.';
const installRecords = (dir) => (existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')).filter((n) => n.startsWith('install-')) : []);

test('A6 install refuses and writes nothing when the settings change before its write', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  const theirs = original.replace('"opus"', '"sonnet"');
  const r = install({ settingsPath, folder: dir, level: 'handover', hooks: { beforeSettingsWrite: () => writeFileSync(settingsPath, theirs) } });
  assert.deepEqual(r, { ok: false, message: changedWhileInstalling });
  assert.deepEqual(readFileSync(settingsPath), Buffer.from(theirs));
  assert.deepEqual(installRecords(dir), []);
  assert.equal(existsSync(join(dir, 'user.json')), false, 'the level is not set by this call');
});

test('A6 install refuses when a settings file appears before its write, and leaves that file untouched', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t, null);
  const theirs = '{\n  "model": "fable"\n}\n';
  const r = install({ settingsPath, folder: dir, hooks: { beforeSettingsWrite: () => writeFileSync(settingsPath, theirs) } });
  assert.deepEqual(r, { ok: false, message: changedWhileInstalling });
  assert.deepEqual(readFileSync(settingsPath), Buffer.from(theirs));
  assert.deepEqual(installRecords(dir), []);
  assert.equal(existsSync(join(dir, 'user.json')), false);
});

test('A6 uninstall refuses and changes nothing when the settings change before its write', (t) => {
  const { dir } = tempState(t);
  const settingsPath = copy(t);
  assert.equal(install({ settingsPath, folder: dir, level: 'read' }).ok, true);
  const installed = readFileSync(settingsPath, 'utf8');
  const theirs = installed.replace('"opus"', '"sonnet"');
  const r = uninstall({ settingsPath, folder: dir, hooks: { beforeSettingsWrite: () => writeFileSync(settingsPath, theirs) } });
  assert.deepEqual(r, { ok: false, message: changedWhileUninstalling });
  assert.deepEqual(readFileSync(settingsPath), Buffer.from(theirs));
  assert.equal(installRecords(dir).length, 1, 'the install record stays');
  assert.equal(readdirSync(join(dir, 'backups')).filter((n) => n.startsWith('settings-')).length, 1, 'the backup stays');
  assert.equal(readUserSettings(dir).level, 'read');
  const again = uninstall({ settingsPath, folder: dir });
  assert.equal(again.ok, false);
  assert.match(again.message, /^Your settings changed after SmartZone was installed/);
});

test('A6 a normal install and uninstall are unchanged, with or without a seam that changes nothing', (t) => {
  for (const hooks of [undefined, { beforeSettingsWrite: () => {} }]) {
    const { dir } = tempState(t);
    const settingsPath = copy(t);
    let calls = 0;
    const seam = hooks && { beforeSettingsWrite: () => { calls += 1; } };
    const r = install({ settingsPath, folder: dir, level: 'read', now: Date.parse('2026-12-18T02:00:00Z'), ...(seam ? { hooks: seam } : {}) });
    assert.deepEqual(r.ok, true);
    assert.equal(r.message, 'SmartZone is installed at level read. A byte-exact copy of your old settings is in the SmartZone state folder.');
    assert.deepEqual(readFileSync(join(dir, 'backups', 'settings-2026-12-18T02-00-00.000Z.json')), Buffer.from(original));
    assert.deepEqual(installRecords(dir), ['install-2026-12-18T02-00-00.000Z.json']);
    assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).statusLine.command, `"${process.execPath}" "${statusLineScript}"`);
    assert.equal(readUserSettings(dir).level, 'read');
    const u = uninstall({ settingsPath, folder: dir, ...(seam ? { hooks: seam } : {}) });
    assert.deepEqual(u, { ok: true, message: 'SmartZone is uninstalled, and your old settings are back byte for byte.' });
    assert.deepEqual(readFileSync(settingsPath), Buffer.from(original));
    assert.deepEqual(installRecords(dir), []);
    if (seam) assert.equal(calls, 2, 'the seam runs once in install and once in uninstall');
  }
});
