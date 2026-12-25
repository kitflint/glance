// The status-line command and the terminal meter, run as the person would run them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingest } from '../core/ingest.mjs';
import { present } from '../core/format.mjs';
import { isStale } from '../core/record.mjs';
import { meterText, jsonText } from '../bin/smartzone.mjs';
import { tempState, tmpdir } from './helpers.mjs';
import { install, uninstall } from '../hooks/install.mjs';

const statusLineBin = fileURLToPath(new URL('../bin/statusline.mjs', import.meta.url));
const sid = '5a3c9e1d-7b2f-4c8a-9d6e-0f1b2c3d4e5f';
const expires = Math.floor(Date.now() / 1000) + 3000; // 50 minutes left
const input = (project, over = {}) => ({
  session_id: sid, cwd: project, workspace: { project_dir: project }, version: '2.1.334', model: { id: 'claude-opus-5-5' },
  context_window: { context_window_size: 1000000, current_usage: { input_tokens: 10, cache_creation_input_tokens: 790, cache_read_input_tokens: 117200 } },
  prompt_cache: { ttl: '1h', expires_at: expires, warm: true, recache_tokens_if_cold: 118000 },
  rate_limits: { seven_day: { used_percentage: 22, resets_at: expires + 86400 } }, ...over,
});

function run(env, payload) {
  // The previous command gets 10 s here, not 2 s: under load cmd alone can take longer on Windows (R075 flake).
  return spawnSync(process.execPath, [statusLineBin], { input: JSON.stringify(payload), encoding: 'utf8', env: { SMARTZONE_PREVIOUS_TIMEOUT_MS: '10000', ...process.env, ...env }, timeout: 30000 });
}

test('the status line prints tokens, bar, state word, the exact countdown and next 1×', (t) => {
  const { dir, env } = tempState(t);
  const project = join(dir, 'demo-widget');
  mkdirSync(project);
  const r = run(env, input(project));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^demo-widget {2}118K ▰▰[▰▱]▱▱ Efficient · Warm: (49|50) min left · next 1×$/);
});

test('when the cache is cold the next message says up to about N×, never a cache read', (t) => {
  const { dir, env } = tempState(t);
  const old = Math.floor(Date.now() / 1000) - 60;
  const r = run(env, input(dir, { prompt_cache: { ttl: '1h', expires_at: old, warm: false, recache_tokens_if_cold: 118000 } }));
  assert.match(r.stdout, / · Cold · next up to about 40×/);
  assert.doesNotMatch(r.stdout, /cache read/i);
});

// A shell built-in that reads all of its input, not a new Node process: starting Node can take about 2 s on a cold
// Windows runner, which is the status line's own limit for the other command, and the test would race it.
const theirs = process.platform === 'win32' ? 'more >NUL & echo THEIRS' : 'cat >/dev/null; echo THEIRS';

/** A user settings folder (CLAUDE_CONFIG_DIR) holding a settings file with the person's own status line. */
function userSettings(t, command = theirs) {
  const config = mkdtempSync(join(tmpdir(), 'smartzone-config-'));
  t.after(() => rmSync(config, { recursive: true, force: true }));
  const settingsPath = join(config, 'settings.json');
  if (command !== null) writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command } }), { mode: 0o600 });
  return { config, settingsPath };
}

test('an existing status-line command is kept and shown beside ours', (t) => {
  const { dir, env } = tempState(t);
  const { config, settingsPath } = userSettings(t);
  assert.equal(install({ settingsPath, folder: dir }).ok, true);
  const r = run({ ...env, CLAUDE_CONFIG_DIR: config }, input(dir));
  assert.match(r.stdout.trim(), /Efficient · .* {2}│ {2}THEIRS$/);
});

test('GML-S11 m6: the previous command runs only for the current install in the user settings file', (t) => {
  const { dir, env } = tempState(t);
  const user = userSettings(t);
  const other = userSettings(t);
  // Installed into another settings file (say a project's): its command never runs for the user's sessions.
  assert.equal(install({ settingsPath: other.settingsPath, folder: dir }).ok, true);
  assert.doesNotMatch(run({ ...env, CLAUDE_CONFIG_DIR: user.config }, input(dir)).stdout, /│/, 'another settings file');
  assert.equal(uninstall({ settingsPath: other.settingsPath, folder: dir }).ok, true);
  // After uninstall, an old settings backup is left behind but no install record: nothing runs.
  assert.doesNotMatch(run({ ...env, CLAUDE_CONFIG_DIR: other.config }, input(dir)).stdout, /│/, 'after uninstall');
  // A fresh install into a user settings file that did not exist yet has no previous command, whatever old backup is left.
  const fresh = userSettings(t, null);
  assert.equal(install({ settingsPath: fresh.settingsPath, folder: dir }).ok, true);
  assert.doesNotMatch(run({ ...env, CLAUDE_CONFIG_DIR: fresh.config }, input(dir)).stdout, /│/, 'stale backup');
  assert.equal(uninstall({ settingsPath: fresh.settingsPath, folder: dir }).ok, true);
  // A backup that no longer matches its checksum is not run.
  assert.equal(install({ settingsPath: user.settingsPath, folder: dir }).ok, true);
  const backup = readdirSync(join(dir, 'backups')).filter((n) => n.startsWith('settings-')).sort().pop();
  assert.match(run({ ...env, CLAUDE_CONFIG_DIR: user.config }, input(dir)).stdout, /│ {2}THEIRS/, 'the matching case runs');
  writeFileSync(join(dir, 'backups', backup), JSON.stringify({ statusLine: { type: 'command', command: theirs + ' changed' } }), { mode: 0o600 });
  assert.doesNotMatch(run({ ...env, CLAUDE_CONFIG_DIR: user.config }, input(dir)).stdout, /│/, 'changed backup');
});

test("branch review: a reading SmartZone cannot use never blanks the line, and the person's own command still shows", (t) => {
  const { dir, env } = tempState(t);
  const user = userSettings(t);
  assert.equal(install({ settingsPath: user.settingsPath, folder: dir }).ok, true);
  const broken = { ...input(dir), prompt_cache: { warm: true, ttl: '1h', expires_at: 1e20, recache_tokens_if_cold: 1 } };
  const r = run({ ...env, CLAUDE_CONFIG_DIR: user.config }, broken);
  assert.equal(r.status, 0);
  assert.match(r.stdout.trim(), /^SmartZone: .+ {2}│ {2}THEIRS$/);
  assert.doesNotMatch(r.stdout, /Efficient/);
});

// R076 C7: a slow previous command that starts a second process. Shell built-ins and system tools only, since starting
// Node can take many seconds on a loaded Windows machine. POSIX: a background sleep writes its pid. Windows: two pings
// carry a random packet size as a marker, and a process query counts them afterwards.
const marker = 1000 + Math.floor(Math.random() * 8000);
const slowTree = (pidFile) => process.platform === 'win32'
  ? `start "" /b ping -n 60 -l ${marker} 127.0.0.1 >NUL & echo started> "${pidFile}" & ping -n 60 -l ${marker} 127.0.0.1 >NUL`
  : `sleep 60 & echo $! > '${pidFile}'; sleep 60`;
function leftOver(pidFile, m = marker) {
  if (process.platform === 'win32') {
    const q = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `@(Get-CimInstance Win32_Process -Filter "Name = 'PING.EXE' AND CommandLine LIKE '%-l ${m} %'").Count`], { encoding: 'utf8', timeout: 60000 });
    // A failed or empty query is not a count of 0 (R078 review): it fails the test instead of passing it.
    const text = (q.stdout ?? '').trim();
    if (q.status !== 0 || !/^\d+$/.test(text)) throw new Error(`process query failed (status ${q.status})`);
    return Number(text);
  }
  const pid = Number(readFileSync(pidFile, 'utf8'));
  try { process.kill(pid, 0); return 1; } catch { return 0; }
}
function endLeftOver(pidFile, m = marker) {
  if (process.platform === 'win32') {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name = 'PING.EXE' AND CommandLine LIKE '%-l ${m} %'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { timeout: 120000 });
  } else if (pidFile && existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ } }
}

test('R076 C7: a previous command past its time limit is ended with every process it started', async (t) => {
  // Registered first so it runs first: a process left in the temporary folder would make removing it fail on Windows,
  // and the hooks after a failed one do not run.
  let pidFile;
  t.after(() => endLeftOver(pidFile));
  const { dir, env } = tempState(t);
  pidFile = join(dir, 'sleep.pid');
  const { config, settingsPath } = userSettings(t, slowTree(pidFile));
  assert.equal(install({ settingsPath, folder: dir }).ok, true);
  const r = run({ ...env, CLAUDE_CONFIG_DIR: config, SMARTZONE_PREVIOUS_TIMEOUT_MS: '3000' }, input(dir));
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /│/, 'nothing shown from a command that ran out of time');
  assert.ok(existsSync(pidFile), 'the slow command got as far as starting its second process');
  let left = leftOver(pidFile);
  for (const until = Date.now() + 5000; left && Date.now() < until; left = leftOver(pidFile)) await new Promise((res) => setTimeout(res, 200));
  assert.equal(left, 0, 'no process of the slow command is left');
});

// R146 item 5: a previous command that prints its line, exits 0 at once and leaves a background process holding its
// output. The proof is the output, not the clock (Fable c36 decision 1): the background process lives about 30 s, far
// past the previous command's 5000 ms time limit, so finishing on 'close' (the old behaviour) would always hit the time
// limit and show nothing, while finishing on exit shows the line. A wall-clock limit measured how busy the PC was and
// failed under full suite runs. Windows: ping with its own random packet size as a marker and no output redirect, so it
// still holds the output. POSIX: a background sleep writes its pid to the test's temp folder.
const markerA = 1000 + ((marker - 1000 + 1 + Math.floor(Math.random() * 7998)) % 8000);
const leavesChild = (pidFile) => process.platform === 'win32'
  ? `more >NUL & echo THEIRS & start "" /b ping -n 30 -l ${markerA} 127.0.0.1`
  : `cat >/dev/null; echo THEIRS; sleep 30 & echo $! > '${pidFile}'`;

test('R146 item 5 a: a previous command that exits while a background process holds its output is shown at once', async (t) => {
  // Registered first so it runs before the temporary folder is removed (the background process uses it as its current
  // folder). Ends only the process this test started (its own marker or pid), then waits until it is gone.
  let pidFile;
  t.after(async () => {
    endLeftOver(pidFile, markerA);
    const left = () => (process.platform === 'win32' || (pidFile && existsSync(pidFile)) ? leftOver(pidFile, markerA) : 0);
    let n = left();
    for (const until = Date.now() + 10000; n && Date.now() < until; n = left()) await new Promise((res) => setTimeout(res, 200));
    assert.equal(n, 0, 'the background process of this test is gone');
  });
  const { dir, env } = tempState(t);
  pidFile = join(dir, 'sleep-5a.pid');
  const { config, settingsPath } = userSettings(t, leavesChild(pidFile));
  assert.equal(install({ settingsPath, folder: dir }).ok, true);
  const r = run({ ...env, CLAUDE_CONFIG_DIR: config, SMARTZONE_PREVIOUS_TIMEOUT_MS: '5000' }, input(dir));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /Efficient · .* {2}│ {2}THEIRS$/, 'the line is shown although the background process outlives the time limit');
});

test('R146 item 5 b: the line of an ordinary previous command that exits at once is not lost', (t) => {
  const { dir, env } = tempState(t);
  const last = process.platform === 'win32' ? 'more >NUL & echo LAST' : "cat >/dev/null; printf 'LAST'";
  const { config, settingsPath } = userSettings(t, last);
  assert.equal(install({ settingsPath, folder: dir }).ok, true);
  const r = run({ ...env, CLAUDE_CONFIG_DIR: config }, input(dir));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /Efficient · .* {2}│ {2}LAST$/);
});

test('R078 review: the status line never runs taskkill from a path relative to the current folder', () => {
  const src = readFileSync(fileURLToPath(new URL('../bin/statusline.mjs', import.meta.url)), 'utf8');
  assert.equal(src.includes("'C:\\Windows'"), false, 'a single backslash would make C:Windows, a drive-relative path');
  assert.ok(src.includes("'C:\\\\Windows'"));
  assert.match(src, /win32\.isAbsolute\(process\.env\.SystemRoot\)/, 'a relative SystemRoot is not used either');
});

test("SmartZone's own command in the backup is not run again", (t) => {
  const { dir, env } = tempState(t);
  mkdirSync(join(dir, 'backups'), { mode: 0o700 });
  writeFileSync(join(dir, 'backups', 'settings-2026-12-04T01-00-00Z.json'), JSON.stringify({ statusLine: { command: `node ${statusLineBin}` } }), { mode: 0o600 });
  assert.doesNotMatch(run(env, input(dir)).stdout, /│/);
});

test('bad input or an unknown format says No reading yet, never 0', (t) => {
  const { env } = tempState(t);
  const bad = spawnSync(process.execPath, [statusLineBin], { input: 'not json', encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(bad.stdout.trim(), 'SmartZone: No reading yet');
  const r = run(env, { session_id: sid, cwd: env.SMARTZONE_STATE_DIR });
  assert.match(r.stdout, /No reading yet/);
  assert.doesNotMatch(r.stdout, /\b0K\b/);
});

test('the meter lists sessions with their lines (Rule of thumb, capped) and the reported plan window only', (t) => {
  const { dir, env } = tempState(t);
  writeFileSync(join(dir, 'user.json'), JSON.stringify({ schema: 1, lines: { handoverAt: 300000, overdueAt: 400000 } }), { mode: 0o600 });
  ingest('statusline', input(join(dir)), { env });
  const m = meterText(env);
  assert.equal(m.ok, true);
  const [first, detail] = m.text.split('\n');
  assert.match(first, /118K .* Efficient · Warm: \d+ min left · next 1×/);
  assert.equal(detail, "    hand over at 300K (Rule of thumb) · overdue at 400K, capped to 337K by Claude Code's compaction point · week 22%");
  assert.doesNotMatch(m.text, /5-hour/);
});

test('the meter JSON leaves out project and log paths', (t) => {
  const { dir, env } = tempState(t);
  ingest('statusline', { ...input(dir), transcript_path: join(dir, 'x.jsonl') }, { env });
  const records = JSON.parse(jsonText(env).text);
  assert.equal(records.length, 1);
  assert.equal('projectRoot' in records[0], false);
  assert.equal('transcriptPath' in records[0], false);
});

test('a stale reading is shown as No reading yet with its age', (t) => {
  const { dir, env } = tempState(t);
  const base = Date.now() - 5 * 60000;
  const at = (m) => new Date(base + m * 60000).toISOString();
  const statusline = input(dir, { prompt_cache: { ttl: '1h', expires_at: Math.floor(base / 1000) + 3600, warm: true } });
  ingest('statusline', statusline, { env, now: at(0) });
  ingest('UserPromptSubmit', { session_id: sid, cwd: dir }, { env, now: at(1) });
  const r = ingest('Stop', { session_id: sid, cwd: dir }, { env, now: at(2) });
  assert.equal(r.record.state, 'No reading yet');
  assert.match(present(r.record, { now: base + 5 * 60000 }).text, /No reading yet \(last reading 5 min old\)/);
});

test('GML-S09 finding c: isStale takes a log reading by its own line time, and a status-line reading by the last request', () => {
  const at = (n) => new Date(Date.UTC(2026, 11, 25) + n * 1000).toISOString();
  const stale = ({ source, line, stop = 13, known = true }) => isStale({
    tokens: { context: 320000 }, reading: { known, source, at: at(line) }, cache: { lastRequestAt: at(0) }, events: { lastPromptAt: at(10), lastStopAt: at(stop) },
  });
  assert.equal(stale({ source: 'log', line: 12 }), false, 'log line after the prompt');
  assert.equal(stale({ source: 'log', line: 10 }), false, 'log line at the prompt');
  assert.equal(stale({ source: 'log', line: 8 }), true, 'log line before the prompt');
  assert.equal(stale({ source: 'log', line: 12, known: false }), true, 'an unknown reading is judged as before');
  assert.equal(stale({ source: 'statusline', line: 12 }), true, 'a status-line reading goes by cache.lastRequestAt');
  assert.equal(stale({ source: 'statusline', line: 0, stop: 5 }), false, 'no Stop after the prompt');
});

test('a stale reading dated a little in the future shows 0 min old, never a negative age', (t) => {
  const { dir, env } = tempState(t);
  const base = Date.now() - 5 * 60000;
  const at = (m) => new Date(base + m * 60000).toISOString();
  const statusline = input(dir, { prompt_cache: { ttl: '1h', expires_at: Math.floor(base / 1000) + 3600, warm: true } });
  ingest('statusline', statusline, { env, now: at(0) });
  ingest('UserPromptSubmit', { session_id: sid, cwd: dir }, { env, now: at(1) });
  const r = ingest('Stop', { session_id: sid, cwd: dir }, { env, now: at(2) });
  assert.equal(r.record.state, 'No reading yet');
  const last = Date.parse(r.record.cache.lastRequestAt);
  for (const early of [30000, 5 * 60000]) {
    const text = present(r.record, { now: last - early }).text;
    assert.ok(text.includes('(last reading 0 min old)'), text);
    assert.doesNotMatch(text, /-\d+ min/);
  }
});

test('GML-S09 repair d: the status line says the guard is off while the handover file lacks its first line, and stops when it is back', (t) => {
  const { dir, env } = tempState(t);
  const project = join(dir, 'demo-widget');
  mkdirSync(project);
  const line = (level) => {
    writeFileSync(join(dir, 'user.json'), JSON.stringify({ schema: 1, level }), { mode: 0o600 });
    return run(env, input(project)).stdout.trim();
  };
  const words = ' · guard off: the handover file does not start with "handover-id:"';
  writeFileSync(join(project, 'HANDOVER.md'), '# My own notes\n');
  const off = line('handover');
  assert.ok(off.endsWith(words), off);
  assert.equal(line('read').includes('guard off'), false);
  writeFileSync(join(project, 'HANDOVER.md'), 'handover-id: 0123456789abcdef0123456789abcdef\n');
  assert.equal(line('handover').includes('guard off'), false);
});
