// Terminal drivers for the watcher (contract 10.4). Each one calls its program directly, never through a shell, with
// a time limit. Screen text never leaves `inputEmpty`: it is read into memory, checked and dropped, and only a yes or
// no comes back. Any failed or unreadable call is a refusal (item 7), and nothing ever restarts a driver's server.
// The hc and herdr JSON field names were not recorded in GML-S01, so the parsers accept the likely names and treat
// anything else as unreadable (S07 design, open point 1).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const limitMs = 3000;

function call(program, args) {
  try {
    return execFileSync(program, args, {
      encoding: 'utf8', timeout: limitMs, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    });
  } catch { return undefined; }
}

const pick = (o, names) => { for (const n of names) if (o && o[n] !== undefined && o[n] !== null) return o[n]; return undefined; };
const intOf = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
const parseJson = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

/** Normalises an inspection: { live, pid, cwd, activity } or undefined when unreadable. */
export function normaliseInspect(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const fg = pick(raw, ['foreground', 'foreground_process', 'process']);
  const pid = intOf(pick(raw, ['foreground_pid', 'pid'])) ?? intOf(pick(fg, ['pid']));
  const cwd = pick(raw, ['cwd', 'working_dir', 'workingDirectory', 'folder']) ?? pick(fg, ['cwd']);
  const state = String(pick(raw, ['state', 'status', 'activity']) ?? '').toLowerCase();
  const alive = pick(raw, ['live', 'alive', 'running']);
  const dead = pick(raw, ['dead', 'exited']);
  if (!pid || typeof cwd !== 'string' || !state) return undefined;
  return { live: dead === true || dead === '1' ? false : alive !== false, pid, cwd, activity: state };
}

/** True when the last non-empty screen line is a bare prompt with nothing typed after it. */
export function promptLineEmpty(screen) {
  if (typeof screen !== 'string') return undefined;
  const lines = screen.split(/\r?\n/).map((l) => l.replace(/\s+$/, '')).filter((l) => l.length);
  const last = lines.at(-1);
  if (last === undefined) return undefined;
  return /^\s*[>❯›]\s*$/.test(last) || /^[│|]\s*[>❯›]\s*[│|]?$/.test(last.trim());
}

/** hc keys: one key name per character; a space is `space`; the line ends with `enter`. */
export const hcKeys = (text) => [...text].map((ch) => (ch === ' ' ? 'space' : ch)).concat('enter');

export function hcDriver(program = 'hc') {
  return {
    name: 'hc',
    inspect: (id) => normaliseInspect(parseJson(call(program, ['get', id, '--json']) ?? '')),
    inputEmpty: (id) => {
      const raw = parseJson(call(program, ['read', id, '--json']) ?? '');
      return promptLineEmpty(typeof raw === 'string' ? raw : pick(raw, ['screen', 'text', 'content']));
    },
    typeLine: (id, text) => call(program, ['keys', id, ...hcKeys(text)]) !== undefined,
  };
}

export function herdrDriver(program = 'herdr') {
  return {
    name: 'herdr',
    inspect: (id) => normaliseInspect(parseJson(call(program, ['pane', 'process-info', '--pane', id]) ?? '')),
    inputEmpty: (id) => promptLineEmpty(call(program, ['agent', 'read', id])),
    typeLine: (id, text) => call(program, ['pane', 'send-text', id, text]) !== undefined && call(program, ['pane', 'send-keys', id, 'Enter']) !== undefined,
  };
}

/**
 * The terminal's foreground process group for a process on it (field 8 of /proc/<pid>/stat, tpgid), or undefined.
 * It is the pid of the group's leader: the process actually in front, unlike tmux's #{pane_pid} (GML-S11 m2).
 * It proves only that the group's leader is in front: a child sharing that group (no process group of its own) passes
 * too, so the empty-prompt screen test is still needed (R075).
 */
export function foregroundGroup(pid, readStat = (p) => readFileSync(`/proc/${p}/stat`, 'utf8')) {
  const n = intOf(pid);
  if (!n) return undefined;
  try {
    const stat = readStat(n);
    return intOf(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[5]);
  } catch { return undefined; }
}

export function tmuxDriver(program = 'tmux', { platform = process.platform, readStat, run = call } = {}) {
  return {
    name: 'tmux',
    inspect: (id) => {
      // Only Linux can say which process group is in front; elsewhere the pane is unreadable, so it stays manual.
      if (platform !== 'linux') return undefined;
      const out = run(program, ['display-message', '-p', '-t', id, '#{pane_pid}\t#{pane_current_path}\t#{pane_dead}\t#{pane_current_command}']);
      if (!out) return undefined;
      const [panePid, cwd, dead] = out.trim().split('\t');
      // The foreground pid is the terminal's foreground group, read from the pane's first process (m2). The watcher
      // requires it to be Claude Code's pid, so a child job in front is refused.
      const pid = foregroundGroup(intOf(panePid), readStat);
      if (!pid) return undefined;
      // tmux has no activity state, so the pane counts as idle only when the screen shows an empty prompt.
      const idle = promptLineEmpty(run(program, ['capture-pane', '-p', '-t', id])) === true;
      return normaliseInspect({ pid, cwd, dead: dead === '1', state: idle ? 'idle' : 'working' });
    },
    inputEmpty: (id) => promptLineEmpty(run(program, ['capture-pane', '-p', '-t', id])),
    // The text and its Enter go to tmux as one command list in one process, so no second process start lies between
    // them (R170 A13). A text tmux would read as a flag or as the end of a command is refused. A real tmux server was
    // not part of the tests.
    typeLine: (id, text) => {
      if (typeof text !== 'string' || text === '' || text.endsWith(';') || text.startsWith('-')) return false;
      return run(program, ['send-keys', '-t', id, '-l', text, ';', 'send-keys', '-t', id, 'Enter']) !== undefined;
    },
  };
}

/** The manual driver types nothing: the person is told what to type in the status line and the strip. */
export const manualDriver = { name: 'manual', inspect: () => undefined, inputEmpty: () => undefined, typeLine: () => false };

/**
 * The drivers the watcher uses. hc and herdr stay out until GML-S01 records their real output fields: their parsers
 * accept likely names, and a guess must not make a session eligible for typing (branch review C3).
 */
export function defaultDrivers() {
  return { tmux: tmuxDriver(), manual: manualDriver };
}
