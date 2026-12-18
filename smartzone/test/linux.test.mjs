// GML-S10: SmartZone on Linux. The state folder rules after a whole cycle, and the real tmux driver against a scripted
// stand-in for `tmux` (the container has no tmux, and this session may not download one). Linux only: elsewhere each
// test is skipped with its platform reason printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { A, B, sim } from './kit/sim.mjs';
import { foregroundGroup, manualDriver, tmuxDriver as realTmuxDriver } from '../watcher/drivers.mjs';
import { spawn } from 'node:child_process';

const linux = process.platform === 'linux';
const skip = !linux && 'Linux only (GML-S10)';

/** A stand-in for tmux: answers from a JSON screen file and logs each call's arguments, one JSON line each. */
function fakeTmux(t, screen) {
  const dir = mkdtempSync(join(tmpdir(), 'smartzone-faketmux-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'screen.json');
  const log = join(dir, 'calls.jsonl');
  writeFileSync(state, JSON.stringify(screen));
  const program = join(dir, 'tmux');
  writeFileSync(program, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
if (args[0] === 'display-message') process.stdout.write([s.pid, s.cwd, s.dead ? '1' : '0', 'claude'].join('\\t') + '\\n');
else if (args[0] === 'capture-pane') process.stdout.write(s.screen);
else if (args[0] === 'send-keys') { if (s.refuse) process.exit(1); }
else process.exit(1);
`);
  chmodSync(program, 0o755);
  return {
    program,
    set: (change) => writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), ...change })),
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  };
}

const typedLines = (calls) => calls.filter((c) => c[0] === 'send-keys');

/** The tmux driver with a stand-in /proc stat: the pane's foreground group is the screen file's `tpgid`, else its pid. */
function tmuxDriver(program) {
  const statePath = join(program, '..', 'screen.json');
  return realTmuxDriver(program, { platform: 'linux', readStat: (pid) => {
    const s = JSON.parse(readFileSync(statePath, 'utf8'));
    return `${pid} (claude) S 1 ${pid} ${pid} 34816 ${s.tpgid ?? s.pid} 4194560`;
  } });
}

test('Linux: after a whole cycle every state folder entry is 0700 or 0600, ours, and not a link', { skip }, (t) => {
  const w = sim(t);
  w.verified(A, 0);
  w.watch(35);
  w.hook(A, 'SessionEnd', { reason: 'clear' }, 36);
  w.hook(B, 'SessionStart', { source: 'clear' }, 37);
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      assert.equal(st.isSymbolicLink(), false, path);
      assert.equal(st.uid, process.getuid(), path);
      if (st.isDirectory()) { assert.equal(st.mode & 0o777, 0o700, path); walk(path); } else assert.equal(st.mode & 0o777, 0o600, path);
    }
  };
  assert.equal(lstatSync(w.dir).mode & 0o777, 0o700);
  walk(w.dir);
});

test('Linux tmux driver: the whole cycle types /clear with send-keys -l and Enter into the session\'s own pane', { skip }, (t) => {
  const w = sim(t, { terminal: '%3', terminalVar: 'TMUX_PANE' });
  const tmux = fakeTmux(t, { pid: 4242, cwd: w.root, dead: false, screen: 'some output\n❯ \n' });
  const drivers = { tmux: tmuxDriver(tmux.program), manual: manualDriver };
  w.verified(A, 0);
  assert.deepEqual(w.record(A).terminal, { driver: 'tmux', id: '%3' });
  assert.deepEqual(w.watch(35, { drivers }), [{ sessionId: A, decision: 'typed /clear' }]);
  assert.deepEqual(typedLines(tmux.calls()), [['send-keys', '-t', '%3', '-l', '/clear', ';', 'send-keys', '-t', '%3', 'Enter']]);
  assert.ok(tmux.calls().every((c) => c.includes('-t') && c[c.indexOf('-t') + 1] === '%3'), 'only the session\'s own pane');
  w.watch(40, { drivers });
  assert.equal(typedLines(tmux.calls()).length, 1, 'never typed twice');
});

test('Linux tmux driver refusals: a draft, a dead pane, another pane process, a refused send', { skip }, (t) => {
  const cases = [
    ['a draft on the prompt line', { screen: '❯ half a sentence\n' }, 'terminal is not idle'],
    ['a dead pane', { dead: true }, 'terminal not live'],
    ['another process owns the pane', { pid: 999 }, 'another process is in the foreground'],
    ['a child job is in front of Claude Code (m2)', { tpgid: 5150 }, 'another process is in the foreground'],
  ];
  for (const [name, change, reason] of cases) {
    const w = sim(t, { terminal: '%3', terminalVar: 'TMUX_PANE' });
    const tmux = fakeTmux(t, { pid: 4242, cwd: w.root, dead: false, screen: '❯ \n', ...change });
    w.verified(A, 0);
    const log = w.watch(35, { drivers: { tmux: tmuxDriver(tmux.program), manual: manualDriver } });
    assert.equal(log[0].reason, reason, name);
    assert.equal(typedLines(tmux.calls()).length, 0, `${name}: nothing typed`);
  }
  const w = sim(t, { terminal: '%3', terminalVar: 'TMUX_PANE' });
  const tmux = fakeTmux(t, { pid: 4242, cwd: w.root, dead: false, screen: '❯ \n', refuse: true });
  w.verified(A, 0);
  assert.equal(w.watch(35, { drivers: { tmux: tmuxDriver(tmux.program), manual: manualDriver } })[0].decision, 'refused /clear');
});

test('Linux manual driver: nothing is typed, and the strip says what to type', { skip }, (t) => {
  const w = sim(t, { level: 'handover', terminal: null });
  w.verified(A, 0);
  assert.equal(w.watch(35)[0].decision, 'manual');
  assert.equal(w.typed.length, 0);
  assert.equal(w.tile(A, 36).guardText, 'handover saved: type /clear');
});

test('GML-S11 m2: the foreground group comes from tpgid, not the pane\'s first process, and only on Linux', (t) => {
  const stat = (tpgid) => () => `77 (sh) S 1 77 77 34816 ${tpgid} 4194560`;
  assert.equal(foregroundGroup(77, stat(77)), 77);
  assert.equal(foregroundGroup(77, stat(91)), 91, 'a job in front is reported');
  assert.equal(foregroundGroup(77, stat(-1)), undefined, 'no controlling terminal');
  assert.equal(foregroundGroup(77, () => 'garbage'), undefined);
  assert.equal(foregroundGroup(77, () => { throw new Error('gone'); }), undefined);
  assert.equal(foregroundGroup('x', stat(77)), undefined);
  assert.equal(realTmuxDriver('tmux-not-called', { platform: 'darwin' }).inspect('%1'), undefined, 'elsewhere: unreadable');
  assert.equal(realTmuxDriver('tmux-not-called', { platform: 'win32' }).inspect('%1'), undefined);
});

test('GML-S11 m2, real pty: a shell\'s foreground job is in front of the shell (script from the base image)', { skip: skip || (!existsSync('/usr/bin/script') && 'needs script(1)') }, async (t) => {
  const child = spawn('/usr/bin/script', ['-qec', 'sh -ic "sleep 30 & sleep 20"', '/dev/null'], { stdio: 'ignore' });
  const found = new Set();
  // Cleanup kills every process this test found, so a failed assertion leaves nothing running (R075).
  t.after(() => { for (const p of [...found].reverse()) { try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ } } child.kill('SIGKILL'); });
  // Only this test's own processes: descendants of its script process, never another process on the machine (R075).
  const ppid = (p) => { try { const s = readFileSync(`/proc/${p}/stat`, 'utf8'); return Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[1]); } catch { return undefined; } };
  const ours = () => {
    const all = readdirSync('/proc').filter((p) => /^\d+$/.test(p));
    const mine = new Set([String(child.pid)]);
    for (let grew = true; grew;) { grew = false; for (const p of all) if (!mine.has(p) && mine.has(String(ppid(p)))) { mine.add(p); grew = true; } }
    mine.delete(String(child.pid));
    return [...mine];
  };
  const find = (cmd) => ours().find((p) => { try { return readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() === cmd; } catch { return false; } });
  let shell, front, back;
  for (let i = 0; i < 50 && !(shell && front && back); i++) {
    await new Promise((r) => setTimeout(r, 100));
    shell = find('sh -ic sleep 30 & sleep 20'); front = find('sleep 20'); back = find('sleep 30');
    for (const p of ours()) found.add(p);
  }
  assert.ok(shell && front && back, 'the pty processes started');
  assert.equal(foregroundGroup(Number(shell)), Number(front), 'the shell (the pane\'s first process) is not in front');
  assert.equal(foregroundGroup(Number(front)), Number(front), 'the foreground job leads its own group');
  assert.notEqual(foregroundGroup(Number(back)), Number(back), 'a background job is not in front');
});
