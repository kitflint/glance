// Coverage (R078): the `smartzone` command itself, run as the person runs it, and the default state-folder rules.
// Every folder the command could read (state, Codex, Claude settings and logs, home) is a temporary one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempState, tmpdir } from './helpers.mjs';
import { ingest } from '../core/ingest.mjs';
import { writeJsonAtomic } from '../core/atomic.mjs';
import { stateFolder } from '../core/state-folder.mjs';

const bin = fileURLToPath(new URL('../bin/smartzone.mjs', import.meta.url));
const sid = '5a3c9e1d-7b2f-4c8a-9d6e-0f1b2c3d4e5f';

function setup(t) {
  const { dir, env } = tempState(t);
  const home = mkdtempSync(join(tmpdir(), 'smartzone-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const sub of ['codex', 'claude', 'project']) mkdirSync(join(home, sub));
  const all = { ...process.env, ...env, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'), HOME: home, USERPROFILE: home };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [bin, ...args], { env: all, encoding: 'utf8', timeout: 60000, windowsHide: true });
    return { status: r.status, out: (r.stdout ?? '').trim() };
  };
  return { dir, home, env: all, run, project: join(home, 'project') };
}

test('R078: the smartzone command: meter, JSON without paths, status, guard commands, watch, report, install dry run and doctor', (t) => {
  const s = setup(t);
  assert.deepEqual(s.run(), { status: 0, out: 'SmartZone: no sessions yet' });

  writeJsonAtomic(s.dir, 'user.json', { schema: 1, level: 'handover' });
  assert.equal(ingest('statusline', {
    session_id: sid, cwd: s.project, workspace: { project_dir: s.project }, model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 10, cache_creation_input_tokens: 790, cache_read_input_tokens: 117200 } },
  }, { env: s.env }).ok, true);

  const meter = s.run();
  assert.equal(meter.status, 0);
  assert.match(meter.out, /^project {2}118K /);
  const json = s.run('--json');
  assert.equal(json.status, 0);
  assert.equal(JSON.parse(json.out)[0].sessionId, sid);
  assert.equal(json.out.includes(s.project.replaceAll('\\', '\\\\')), false, 'no project path in the JSON');

  assert.deepEqual(s.run('status'), { status: 0, out: 'No guarded sessions yet.' });

  assert.deepEqual(s.run('now', sid, '--dry-run'), { status: 0, out: 'Dry run: would ask for a handover at the next end of turn. Nothing was changed.' });
  assert.equal(existsSync(join(s.dir, 'requests', `${sid}.json`)), false, 'the dry run wrote nothing');
  assert.deepEqual(s.run('pause', sid), { status: 0, out: `${sid.slice(0, 8)}: ARMED -> PAUSED` });
  const status = s.run('status');
  assert.equal(status.status, 0);
  assert.ok(status.out.includes(sid.slice(0, 8)) && status.out.includes('PAUSED'), status.out);
  assert.deepEqual(s.run('resume', sid), { status: 0, out: `${sid.slice(0, 8)}: PAUSED -> ARMED` });
  assert.equal(s.run('skip', 'ffffffff-0000-4000-8000-000000000000').status, 1, 'an unknown session is refused');

  assert.equal(s.run('watch', '--dry-run').status, 0);
  assert.equal(s.run('watch', '--once').status, 0);
  assert.equal(existsSync(join(s.dir, 'watcher.lock')), false, 'the one pass released its lock');

  const report = s.run('report', '--json', '--days', '3');
  assert.equal(report.status, 0);
  assert.equal(typeof JSON.parse(report.out), 'object');

  const settingsPath = join(s.home, 'claude', 'settings.json');
  const install = s.run('install', '--dry-run', '--level', 'handover');
  assert.equal(install.status, 0, install.out);
  assert.ok(install.out.startsWith(`Change to ${settingsPath}:`), install.out);
  assert.equal(existsSync(settingsPath), false, 'the dry run did not write the settings file');

  const doctor = s.run('doctor');
  assert.equal(doctor.status, 0);
  assert.ok(doctor.out.length > 0);
});

test('R078: the smartzone command refuses a state folder that is not private, and says so', (t) => {
  const s = setup(t);
  const bad = { ...s.env, SMARTZONE_STATE_DIR: 'relative-folder' };
  for (const args of [[], ['status'], ['install', '--dry-run']]) {
    const r = spawnSync(process.execPath, [bin, ...args], { env: bad, encoding: 'utf8', timeout: 60000, windowsHide: true, cwd: s.home });
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stdout, /State folder is not private/, args.join(' '));
  }
  assert.equal(existsSync(join(s.home, 'relative-folder')), false, 'nothing was created');
});

test('R078: the default state folder: LOCALAPPDATA on Windows, XDG_STATE_HOME or ~/.local/state elsewhere', () => {
  if (process.platform === 'win32') {
    assert.equal(stateFolder({ LOCALAPPDATA: 'D:\\Data\\Local' }), win32.join('D:\\Data\\Local', 'KitFlint', 'SmartZone'));
    assert.equal(stateFolder({}), undefined, 'no LOCALAPPDATA');
    assert.equal(stateFolder({ LOCALAPPDATA: 'relative' }), undefined, 'a relative LOCALAPPDATA');
  } else {
    assert.equal(stateFolder({ XDG_STATE_HOME: '/srv/state' }), '/srv/state/kitflint-smartzone');
    assert.equal(stateFolder({ XDG_STATE_HOME: 'relative' }), posix.join(homedir(), '.local', 'state', 'kitflint-smartzone'));
    assert.equal(stateFolder({}), posix.join(homedir(), '.local', 'state', 'kitflint-smartzone'));
  }
  assert.equal(stateFolder({ SMARTZONE_STATE_DIR: '/x', LOCALAPPDATA: 'D:\\L', XDG_STATE_HOME: '/y' }), '/x', 'the test seam comes first');
});
