// GML-S08 test kit: a simulated Claude Code session that calls the real hook handler, and a scripted terminal driver
// for the real watcher. Temporary folders only; never the person's settings, a real terminal or the network.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempState } from '../helpers.mjs';
import { handleHook } from '../../hooks/handle.mjs';
import { ingest } from '../../core/ingest.mjs';
import { writeJsonAtomic } from '../../core/atomic.mjs';
import { readGuard, writeRequest } from '../../core/guard-store.mjs';
import { watchOnce } from '../../watcher/watch.mjs';
import { manualDriver } from '../../watcher/drivers.mjs';
import { sessionsView } from '../../ui/view.mjs';

export const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
export const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
export const C = 'cccccccc-0000-4000-8000-00000000000c';
export const idle = { background_tasks: [], session_crons: [] };
export const handoverText = (id, extra = '') => `handover-id: ${id}\n\n# Current state\nok\n## Next steps\n1. go\n## Uncommitted changes\nnone\n## Commands\nnpm test\n## Open questions\nnone\n${'x'.repeat(400)}${extra}\n`;
export const idOf = (block) => /handover-id: ([0-9a-f]{32})/.exec(block?.reason ?? '')?.[1];

/**
 * A world: user level (`auto` by default, with this project allowed), a project folder, one Claude Code process
 * (CLAUDE_PID 4242) in hc terminal t1, and a scripted driver whose screen the test changes.
 */
export function sim(t, { level = 'auto', allow = true, pid = '4242', terminal = 't1', terminalVar = 'HC_TERMINAL_ID', project } = {}) {
  const { dir, env } = tempState(t);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'smartzone-sim-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (project) { mkdirSync(join(root, '.kitflint')); writeFileSync(join(root, '.kitflint', 'smartzone.json'), JSON.stringify(project)); }
  writeJsonAtomic(dir, 'user.json', { schema: 1, level, autoProjects: allow ? [root] : [] });
  const base = Date.now() - 10 * 60000; // fake hook times sit before the real file times
  const at = (s) => base + s * 1000;
  const hookEnv = { ...env, CLAUDE_PID: pid, ...(terminal ? { [terminalVar]: terminal } : {}) };
  const typed = [];
  const screen = { inspect: { live: true, pid: Number(pid), cwd: root, activity: 'idle' }, empty: true, type: true };
  const fake = {
    name: 'hc',
    inspect: () => (screen.inspect ? { ...screen.inspect } : undefined),
    inputEmpty: () => screen.empty,
    typeLine: (id, text) => { typed.push([id, text]); return screen.type; },
  };
  const w = {
    dir, env, hookEnv, root, base, at, typed, screen,
    /** A status-line reading of `tokens` at second `s`, with a one-hour cache. */
    statusLine(sessionId, s, tokens = 320000, extra = {}) {
      return ingest('statusline', {
        session_id: sessionId, cwd: root, transcript_path: join(root, `${sessionId}.jsonl`), model: { id: 'claude-opus-5-5' }, version: '2.1.334',
        context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 10, cache_creation_input_tokens: 250, cache_read_input_tokens: tokens - 252 } },
        prompt_cache: { warm: true, ttl: '1h', expires_at: Math.floor(at(s) / 1000) + 3600, recache_tokens_if_cold: tokens },
        workspace: { current_dir: root, project_dir: root }, ...extra,
      }, { env, now: new Date(at(s)).toISOString() });
    },
    /** One hook call from the simulated session at second `s`. */
    hook(sessionId, kind, extra, s, envExtra = {}) {
      return handleHook({ session_id: sessionId, cwd: root, transcript_path: join(root, `${sessionId}.jsonl`), hook_event_name: kind, ...extra }, { env: { ...hookEnv, ...envExtra }, now: new Date(at(s)).toISOString(), git: () => [] });
    },
    stop(sessionId, s, extra = {}) { return w.hook(sessionId, 'Stop', { stop_hook_active: false, ...idle, ...extra }, s); },
    request(sessionId, s) { writeRequest(dir, sessionId, at(s)); },
    writeHandover(id, text = handoverText(id), rel = 'HANDOVER.md') { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text); },
    /** One watcher pass at second `s` with the scripted driver. */
    watch(s, extra = {}) { return watchOnce({ folder: dir, drivers: { hc: fake, manual: manualDriver }, now: at(s), platform: 'linux', startTimeOf: () => ({ key: 'st1', at: base - 1000 }), ...extra }); },
    guard: (sessionId) => readGuard(dir, sessionId),
    tile: (sessionId, s) => sessionsView({ env, now: at(s) }).sessions.find((x) => x.id === sessionId),
    copyExists: (id) => existsSync(join(dir, 'copies', `${id}.md`)) && existsSync(join(dir, 'copies', `${id}.sha256`)),
    copyText: (id) => readFileSync(join(dir, 'copies', `${id}.md`), 'utf8'),
    record: (sessionId) => JSON.parse(readFileSync(join(dir, 'sessions', `${sessionId}.json`), 'utf8')),
    /** Request, M1, a good handover and the verifying Stop: returns the handover id, guard in CLEAR_PENDING. */
    verified(sessionId = A, s = 0) {
      w.statusLine(sessionId, s);
      w.request(sessionId, s + 1);
      const id = idOf(w.stop(sessionId, s + 2));
      if (!id) throw new Error('no M1');
      w.writeHandover(id);
      w.stop(sessionId, s + 30, { stop_hook_active: true });
      return id;
    },
  };
  return w;
}
