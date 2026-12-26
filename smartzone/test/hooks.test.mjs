// GML-S06: the hook handler against the GML-S01 hook fixtures and a full ask-mode handover cycle, the hook rules
// (end of turn only, at most two blocks, never with a background task, headless and off), linking across /clear,
// and the hook command itself. Temporary folders only; never the person's settings, a terminal or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { fixtures, tempState } from './helpers.mjs';
import { handleHook } from '../hooks/handle.mjs';
import { ingest } from '../core/ingest.mjs';
import { readGuard, writeRequest } from '../core/guard-store.mjs';
import { M10, M11, M6 } from '../core/messages.mjs';
import { nowCommand, statusText } from '../watcher/commands.mjs';
import { requestHandover, sessionsView } from '../ui/view.mjs';
import { writeJsonAtomic } from '../core/atomic.mjs';
import { readProjectSettings } from '../core/settings.mjs';

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const C = 'cccccccc-0000-4000-8000-00000000000c';
const base = Date.now() - 10 * 60000; // fake hook times sit before the real file times
const iso = (s) => new Date(base + s * 1000).toISOString();
const idle = { background_tasks: [], session_crons: [] };
// The whole output of the Stop that verifies a handover, and of the one that finds it failed for good (GML-S09, R394 choice A).
const saved = { systemMessage: 'SmartZone: handover saved: type /clear' };
const failed = { systemMessage: 'SmartZone: handover failed: handover not verified' };

function setup(t, { level = 'handover', pid = '4242', project: projectFile } = {}) {
  const { dir, env } = tempState(t);
  const root = mkdtempSync(join(tmpdir(), 'smartzone-hookproj-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (projectFile) { mkdirSync(join(root, '.kitflint')); writeFileSync(join(root, '.kitflint', 'smartzone.json'), JSON.stringify(projectFile)); }
  writeJsonAtomic(dir, 'user.json', { schema: 1, level });
  return { dir, root, env: { ...env, CLAUDE_PID: pid } };
}
const hook = (s, env, input, at) => handleHook({ cwd: s.root, transcript_path: join(s.root, 'none.jsonl'), ...input }, { env, now: iso(at), git: () => [] });
function statusLine(s, sessionId, at, tokens = 320000) {
  const input = {
    session_id: sessionId, cwd: s.root, transcript_path: join(s.root, 'none.jsonl'), model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 10, cache_creation_input_tokens: 250, cache_read_input_tokens: tokens - 252 } },
    prompt_cache: { warm: true, ttl: '1h', expires_at: Math.floor((base + at * 1000) / 1000) + 3600, recache_tokens_if_cold: tokens },
    workspace: { current_dir: s.root, project_dir: s.root },
  };
  assert.equal(ingest('statusline', input, { env: s.env, now: iso(at) }).ok, true);
}
const handover = (id, extra = '') => `handover-id: ${id}\n\n# Current state\nok\n## Next steps\n1. go\n## Uncommitted changes\nnone\n## Commands\nnpm test\n## Open questions\nnone\n${'x'.repeat(400)}${extra}\n`;

test('every GML-S01 fixture replays through the hook handler at Read and Handover level without output or fault', (t) => {
  for (const level of ['read', 'handover']) {
    const { dir, env } = tempState(t);
    writeJsonAtomic(dir, 'user.json', { schema: 1, level });
    const root = mkdtempSync(join(tmpdir(), 'smartzone-replay-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let hooks = 0;
    for (const raw of fixtures()) {
      const f = JSON.parse(JSON.stringify(raw).replaceAll(JSON.stringify('C:\\Synthetic\\s01-project').slice(1, -1), JSON.stringify(root).slice(1, -1)));
      if (f.kind === 'statusline') { ingest('statusline', f.input, { env, now: f.receivedAt }); continue; }
      const out = handleHook({ ...f.input, hook_event_name: f.input.hook_event_name ?? f.kind }, { env: { ...env, CLAUDE_PID: '777' }, now: f.receivedAt, git: () => [] });
      assert.deepEqual(out, {}, `${level} ${f.name}`); // the S01 sessions stayed far below the handover line
      hooks += 1;
    }
    assert.equal(hooks, 93);
    assert.equal(existsSync(join(dir, 'guard')), level === 'handover');
  }
});

test('a whole ask-mode cycle: request, M1, verified handover, /clear, M3 in the linked session, DONE', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base + 1000);
  const m1 = hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: false, ...idle }, 2);
  assert.equal(m1.decision, 'block');
  const id = /handover-id: ([0-9a-f]{32})/.exec(m1.reason)[1];
  assert.match(m1.reason, /^SmartZone: this session has 320K tokens in context, past its handover line of 240K \(a rule of thumb\)\. Please write the handover file at HANDOVER\.md /);
  writeFileSync(join(s.root, 'HANDOVER.md'), handover(id));
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 30), saved);
  assert.equal(readGuard(s.dir, A).state, 'CLEAR_PENDING');
  assert.equal(existsSync(join(s.dir, 'claims', `${id}.pending`)), true);
  assert.equal(readFileSync(join(s.dir, 'copies', `${id}.md`), 'utf8'), handover(id));
  hook(s, s.env, { session_id: A, hook_event_name: 'SessionEnd', reason: 'clear' }, 40);
  assert.equal(readGuard(s.dir, A).state, 'CLEARED');
  const m3 = hook(s, s.env, { session_id: B, hook_event_name: 'SessionStart', source: 'clear' }, 45);
  assert.deepEqual(m3, { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `You are continuing after a SmartZone context handover. Read HANDOVER.md (handover-id ${id}) and continue from its next steps, one item at a time, committing locally and never pushing. Keep the first line of that file as it is whenever you edit it.` } });
  assert.equal(existsSync(join(s.dir, 'claims', `${id}.claimed`)), true);
  hook(s, s.env, { session_id: B, hook_event_name: 'Stop', stop_hook_active: false, ...idle }, 90);
  assert.equal(readGuard(s.dir, A).state, 'DONE');
  assert.equal(JSON.parse(readFileSync(join(s.dir, 'sessions', `${A}.json`), 'utf8')).ended.reason, 'clear');
  assert.deepEqual(hook(s, s.env, { session_id: C, hook_event_name: 'SessionStart', source: 'clear' }, 100), {}, 'nothing left to link');
});

test('the Stop hook never blocks while a background task or cron is listed, nor in a continuation', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base);
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', background_tasks: [{ id: 'bg1', status: 'running' }], session_crons: [] }, 2), {});
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', background_tasks: [] }, 3), {}, 'session_crons missing');
  assert.equal(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 4).decision, 'block');
});

test('at most two blocks per handover, the second naming the failed check, then the person is asked', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base);
  const m1 = hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2);
  const id = /handover-id: ([0-9a-f]{32})/.exec(m1.reason)[1];
  writeFileSync(join(s.root, 'HANDOVER.md'), handover(id).replace('## Commands', '## Things'));
  const m2 = hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 30);
  assert.equal(m2.reason, 'SmartZone: the handover file at HANDOVER.md did not pass one check: missing heading: Commands. Please fix that one thing and stop. The file needs "handover-id: ' + id + '" on its first line and these headings, each on its own line starting with "#": Current state, Next steps, Uncommitted changes, Commands, Open questions. This is the last automatic request; if it fails again, SmartZone will ask the person.');
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 40), failed);
  assert.equal(readGuard(s.dir, A).state, 'FAILED');
});

test('ask mode never blocks on its own at the line; Read level, a project "off" and a headless run do nothing', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2), {});
  const read = setup(t, { level: 'read' });
  statusLine(read, A, 0);
  writeRequest(read.dir, A, base);
  assert.deepEqual(hook(read, read.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2), {});
  const off = setup(t, { project: { schema: 1, mode: 'off' } });
  statusLine(off, A, 0);
  writeRequest(off.dir, A, base);
  assert.deepEqual(hook(off, off.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2), {});
  const headless = setup(t);
  writeRequest(headless.dir, A, base);
  assert.deepEqual(hook(headless, headless.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2), {}, 'no status line from this process');
  const sibling = setup(t);
  statusLine(sibling, C, 0);
  hook(sibling, sibling.env, { session_id: C, hook_event_name: 'UserPromptSubmit' }, 1); // ties C to CLAUDE_PID 4242
  writeRequest(sibling.dir, A, base);
  hook(sibling, sibling.env, { session_id: A, hook_event_name: 'UserPromptSubmit' }, 1);
  hook(sibling, sibling.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2);
  assert.equal(readGuard(sibling.dir, A).state, 'REQUESTED', 'another session of the same process ran the status line');
});

test('a project file cannot point the handover at an existing source file', (t) => {
  const s = setup(t, { project: { schema: 1, handoverPath: 'src.ts' } });
  writeFileSync(join(s.root, 'src.ts'), 'export {}');
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base);
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2), {});
});

function clearedA(t, env = {}) {
  const s = setup(t, env);
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base);
  const id = /handover-id: ([0-9a-f]{32})/.exec(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2).reason)[1];
  writeFileSync(join(s.root, 'HANDOVER.md'), handover(id));
  hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 30);
  hook(s, s.env, { session_id: A, hook_event_name: 'SessionEnd', reason: 'clear' }, 40);
  return s;
}

test('10.7 linking needs the same CLAUDE_PID, the same folder and at most 120 seconds', (t) => {
  const otherPid = clearedA(t);
  assert.deepEqual(hook(otherPid, { ...otherPid.env, CLAUDE_PID: '5555' }, { session_id: B, hook_event_name: 'SessionStart', source: 'clear' }, 45), {});
  const late = clearedA(t);
  assert.deepEqual(hook(late, late.env, { session_id: B, hook_event_name: 'SessionStart', source: 'clear' }, 40 + 121), {});
  assert.equal(readGuard(late.dir, A).state, 'FAILED', 'row 26 after 120 s');
  const otherFolder = clearedA(t);
  const elsewhere = mkdtempSync(join(tmpdir(), 'smartzone-else-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  assert.deepEqual(handleHook({ session_id: B, hook_event_name: 'SessionStart', source: 'clear', cwd: elsewhere }, { env: otherFolder.env, now: iso(45), git: () => [] }), {});
});

test('a clear before verification gives M4 to the linked session', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base);
  hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2);
  hook(s, s.env, { session_id: A, hook_event_name: 'SessionEnd', reason: 'clear' }, 10);
  const m4 = hook(s, s.env, { session_id: B, hook_event_name: 'SessionStart', source: 'clear' }, 15);
  assert.equal(m4.hookSpecificOutput.additionalContext, `SmartZone: the previous session was cleared before a handover was verified. The last handover file is HANDOVER.md, and the old conversation can be reopened with: claude --resume ${A}. Ask the person before continuing.`);
});

test('M5 is added once from PostToolUse past the overdue line', (t) => {
  const s = setup(t);
  statusLine(s, A, 0, 350000);
  const m5 = hook(s, s.env, { session_id: A, hook_event_name: 'PostToolUse', tool_name: 'Bash' }, 2);
  assert.match(m5.hookSpecificOutput.additionalContext, /^SmartZone: this session is past its overdue line\./);
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'PostToolUse', tool_name: 'Bash' }, 3), {});
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'PostToolUse', tool_name: 'Agent', agent_id: 'a1' }, 4), {}, 'helpers are skipped');
});

test('the hook command reads UTF-8 bytes, prints at most one JSON object and always exits 0', (t) => {
  const s = setup(t);
  const bin = join(import.meta.dirname, '..', 'bin', 'hook.mjs');
  const env = { ...process.env, ...s.env };
  const good = spawnSync(process.execPath, [bin], { input: Buffer.from(JSON.stringify({ session_id: A, hook_event_name: 'UserPromptSubmit', cwd: join(s.root), prompt: '한국어 텍스트' }), 'utf8'), env, windowsHide: true });
  assert.equal(good.status, 0);
  assert.equal(good.stdout.toString(), '');
  assert.equal(JSON.stringify(JSON.parse(readFileSync(join(s.dir, 'sessions', `${A}.json`), 'utf8'))).includes('한국어'), false, 'no prompt text stored');
  const bad = spawnSync(process.execPath, [bin], { input: Buffer.from([0xff, 0xfe, 0x7b]), env, windowsHide: true });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout.toString(), '');
});

test('GML-S06 criterion 1: the hook command ends itself inside its budget when its input never ends, and ignores input over 1 MB', async (t) => {
  const s = setup(t);
  const bin = join(import.meta.dirname, '..', 'bin', 'hook.mjs');
  const env = { ...process.env, ...s.env };
  // stdin is left open with half an object: without its 1.8 s guard the command would wait for ever.
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [bin], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const cap = setTimeout(() => child.kill('SIGKILL'), 30000); // only if the guard failed
    child.on('exit', (code, signal) => { clearTimeout(cap); resolve({ code, signal, out }); });
    child.stdin.write('{"session_id":"' + A + '","hook_event_name":"Stop"');
  });
  assert.deepEqual(result, { code: 0, signal: null, out: '' }, 'ended by its own guard, with no output');
  // A valid event that writes a session record; padded past 1 MB it must be ignored (R078 review: spaces alone fail to parse anyway).
  const event = JSON.stringify({ session_id: A, cwd: s.root, transcript_path: join(s.root, 'none.jsonl'), hook_event_name: 'SessionStart', source: 'startup' });
  const recordFile = join(s.dir, 'sessions', `${A}.json`);
  const big = spawnSync(process.execPath, [bin], { input: event + ' '.repeat(1024 * 1024 + 10), env, windowsHide: true, timeout: 60000 });
  assert.equal(big.status, 0);
  assert.equal(big.stdout.toString(), '');
  assert.equal(existsSync(recordFile), false, 'the padded event was not handled');
  const small = spawnSync(process.execPath, [bin], { input: event, env, windowsHide: true, timeout: 60000 });
  assert.equal(small.status, 0);
  assert.equal(existsSync(recordFile), true, 'positive control: the same event unpadded writes the record');
});

test('R078 review: a session resumed after it ended is live again, not ended for good', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  hook(s, s.env, { session_id: A, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }, 10);
  const recordOf = () => JSON.parse(readFileSync(join(s.dir, 'sessions', `${A}.json`), 'utf8'));
  assert.equal(recordOf().ended.reason, 'prompt_input_exit');
  hook(s, s.env, { session_id: A, hook_event_name: 'SessionStart', source: 'resume' }, 20);
  assert.equal(recordOf().ended ?? null, null, 'claude --resume brings it back');
});

test('GML-S09 repair a: M1 names the five default headings, or the project file\'s own', (t) => {
  const m1 = (project) => {
    const s = setup(t, { project });
    statusLine(s, A, 0);
    writeRequest(s.dir, A, base);
    return hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2).reason;
  };
  assert.ok(m1().includes('Use these headings, each on its own line starting with "#": Current state, Next steps, Uncommitted changes, Commands, Open questions. Put "handover-id: '));
  const own = m1({ schema: 1, requiredHeadings: ['Stand', 'Next steps 2'] });
  assert.ok(own.includes('starting with "#": Stand, Next steps 2. Put '), own);
  assert.equal(own.includes('Open questions'), false, 'only the project\'s own list');
});

test('GML-S09 repair a: one M2 names all three missing headings, and the corrected file verifies on the next Stop', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base);
  const id = /handover-id: ([0-9a-f]{32})/.exec(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2).reason)[1];
  writeFileSync(join(s.root, 'HANDOVER.md'), handover(id).replace('## Next steps', '## Plan').replace('## Commands', '## Things').replace('## Open questions', '## Else'));
  const m2 = hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 30);
  assert.equal(m2.reason, 'SmartZone: the handover file at HANDOVER.md did not pass: missing headings: Next steps; Commands; Open questions. Please fix this and stop. The file needs "handover-id: ' + id + '" on its first line and these headings, each on its own line starting with "#": Current state, Next steps, Uncommitted changes, Commands, Open questions. This is the last automatic request; if it fails again, SmartZone will ask the person.');
  writeFileSync(join(s.root, 'HANDOVER.md'), handover(id));
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 40), saved);
  assert.equal(readGuard(s.dir, A).state, 'CLEAR_PENDING');
});

const lastRequest = ' This is the last automatic request; if it fails again, SmartZone will ask the person.';
const journalOf = (s) => readdirSync(join(s.dir, 'journal')).flatMap((n) => readFileSync(join(s.dir, 'journal', n), 'utf8').trim().split('\n').map((l) => JSON.parse(l).trigger));

test('GML-S09, a lost M1: the correction is the whole request again with the same id, and a file written from it verifies', (t) => {
  for (const old of [undefined, `handover-id: ${'e'.repeat(32)}\n\nfrom an earlier handover\n`]) {
    const s = setup(t);
    const file = join(s.root, 'HANDOVER.md');
    if (old) { writeFileSync(file, old); utimesSync(file, new Date(base - 3600000), new Date(base - 3600000)); }
    statusLine(s, A, 0);
    writeRequest(s.dir, A, base);
    const lost = hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2); // cancelled: Claude Code never uses this output
    const { handoverId, requestedAt } = readGuard(s.dir, A);
    hook(s, s.env, { session_id: A, hook_event_name: 'UserPromptSubmit', prompt: 'go on' }, 60);
    statusLine(s, A, 65, 331000);
    const again = hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 70);
    assert.deepEqual(again, { decision: 'block', reason: lost.reason.replace('320K', '331K') + lastRequest });
    assert.ok(again.reason.includes(`Put "handover-id: ${handoverId}" on the first line.`));
    const g = readGuard(s.dir, A);
    assert.deepEqual([g.state, g.blocks, g.handoverId, g.requestedAt], ['REQUESTED', 2, handoverId, requestedAt]);
    writeFileSync(file, handover(/handover-id: ([0-9a-f]{32})/.exec(again.reason)[1]));
    assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 80), saved);
    assert.equal(readGuard(s.dir, A).state, 'CLEAR_PENDING');
    assert.deepEqual(journalOf(s), ['request file', 'M1 sent', 'M1 sent again', 'handover verified', 'claim written']);
  }
});

test('GML-S09, a lost M1: the hook command itself prints the block with the whole request, and a third failed Stop asks the person', (t) => {
  const s = setup(t);
  const bin = join(import.meta.dirname, '..', 'bin', 'hook.mjs');
  const nowS = () => Math.ceil((Date.now() - base) / 1000);
  const print = (input) => {
    const r = spawnSync(process.execPath, [bin], { input: JSON.stringify({ session_id: A, cwd: s.root, transcript_path: join(s.root, 'none.jsonl'), ...input }), env: { ...process.env, ...s.env }, windowsHide: true, timeout: 60000 });
    assert.equal(r.status, 0);
    return r.stdout.toString();
  };
  statusLine(s, A, nowS());
  writeRequest(s.dir, A, Date.now());
  const lost = JSON.parse(print({ hook_event_name: 'Stop', ...idle }));
  statusLine(s, A, nowS() + 1);
  const again = JSON.parse(print({ hook_event_name: 'Stop', ...idle }));
  assert.deepEqual(again, { decision: 'block', reason: lost.reason + lastRequest });
  assert.equal(print({ hook_event_name: 'Stop', stop_hook_active: true, ...idle }), `${JSON.stringify(failed)}\n`, 'no third block, only the line for the person');
  assert.equal(readGuard(s.dir, A).failedReason, 'handover not verified');
});

test('GML-S09: every other failed check gives the correction with the handover id and the headings, each text whole', (t) => {
  const file = (id) => handover(id);
  const cases = [
    ['too short', (id) => `handover-id: ${id}\nshort\n`, ' one check: too short. Please fix that one thing and stop.'],
    ['first line', () => handover('d'.repeat(32)), ' one check: first line is not the handover id. Please fix that one thing and stop.'],
    ['one heading', (id) => file(id).replace('## Commands', '## Things'), ' one check: missing heading: Commands. Please fix that one thing and stop.'],
    ['two headings', (id) => file(id).replace('## Commands', '## Things').replace('## Next steps', '## Plan'), ': missing headings: Next steps; Commands. Please fix this and stop.'],
    ['git', file, ' one check: git operation in progress. Please fix that one thing and stop.', true],
  ];
  for (const [name, text, words, git] of cases) {
    const s = setup(t);
    statusLine(s, A, 0);
    writeRequest(s.dir, A, base);
    const id = /handover-id: ([0-9a-f]{32})/.exec(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2).reason)[1];
    if (git) { mkdirSync(join(s.root, '.git')); writeFileSync(join(s.root, '.git', 'index.lock'), ''); }
    writeFileSync(join(s.root, 'HANDOVER.md'), text(id));
    const m2 = hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 30);
    assert.equal(m2.reason, `SmartZone: the handover file at HANDOVER.md did not pass${words} The file needs "handover-id: ${id}" on its first line and these headings, each on its own line starting with "#": Current state, Next steps, Uncommitted changes, Commands, Open questions.${lastRequest}`, name);
    assert.deepEqual(journalOf(s), ['request file', 'M1 sent', 'M2 sent'], name);
  }
});

/** A Stop of session A: a continuation after a block unless `over` says otherwise. */
const stopAt = (s, at, over = {}) => hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle, ...over }, at);
const askedAndStopped = (s) => { statusLine(s, A, 0); writeRequest(s.dir, A, base); return stopAt(s, 2, { stop_hook_active: false }); };

test('GML-S09 "type /clear": the line comes once, at the Stop that verifies, with the status line\'s own words', (t) => {
  for (const level of ['handover', 'auto']) {
    const s = setup(t, { level });
    const m1 = askedAndStopped(s);
    assert.deepEqual(Object.keys(m1), ['decision', 'reason'], 'M1: a block and no line');
    const id = /handover-id: ([0-9a-f]{32})/.exec(m1.reason)[1];
    writeFileSync(join(s.root, 'HANDOVER.md'), handover(id).replace('## Commands', '## Things'));
    assert.deepEqual(Object.keys(stopAt(s, 20)), ['decision', 'reason'], 'M2: a block and no line');
    writeFileSync(join(s.root, 'HANDOVER.md'), handover(id));
    assert.deepEqual(stopAt(s, 30), saved);
    assert.equal(saved.systemMessage, `SmartZone: ${tileOf(s, A, 31).guardText}`, 'the strip says the same words');
    assert.deepEqual(stopAt(s, 40), {}, 'a later Stop of the same turn');
    assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'UserPromptSubmit' }, 50), {});
    assert.deepEqual(stopAt(s, 60, { stop_hook_active: false }), {}, 'a Stop of the next turn');
  }
});

test('GML-S09 "type /clear": a handover that failed for good gives its line once', (t) => {
  const s = setup(t);
  askedAndStopped(s);
  assert.equal(stopAt(s, 20).decision, 'block', 'nothing written: the request once more');
  assert.deepEqual(stopAt(s, 30), failed);
  assert.equal(failed.systemMessage, `SmartZone: ${tileOf(s, A, 31).guardText}`);
  assert.deepEqual(stopAt(s, 40), {});
});

test('GML-S09 "type /clear": no line at Read level, with the project off or for a headless session, even with a passing file', (t) => {
  // The guard already waits for its file; then the level, the project file or the session's kind switches the guard off.
  const ready = () => {
    const s = setup(t);
    writeFileSync(join(s.root, 'HANDOVER.md'), handover(/handover-id: ([0-9a-f]{32})/.exec(askedAndStopped(s).reason)[1]));
    return s;
  };
  const read = ready();
  writeJsonAtomic(read.dir, 'user.json', { schema: 1, level: 'read' });
  assert.deepEqual(stopAt(read, 30), {});
  const off = ready();
  mkdirSync(join(off.root, '.kitflint'));
  writeFileSync(join(off.root, '.kitflint', 'smartzone.json'), JSON.stringify({ schema: 1, mode: 'off' }));
  assert.deepEqual(stopAt(off, 30), {});
  const headless = ready();
  const record = recordIn(headless);
  delete record.events.statusLineAt;
  writeJsonAtomic(join(headless.dir, 'sessions'), `${A}.json`, record);
  assert.deepEqual(stopAt(headless, 30), {});
  assert.deepEqual(stopAt(ready(), 30), saved, 'the same steps with the guard on give the line');
});

const lostLine = 'guard off: the handover file does not start with "handover-id:"';
const refusedNow = 'The guard is off for this project: its handover file does not start with "handover-id:". If SmartZone wrote this file, put that first line back and ask again. If it is your own file, SmartZone never writes over it: set another path in .kitflint/smartzone.json, for example { "schema": 1, "handoverPath": "docs/HANDOVER.md" }. No request was written.';
const tileOf = (s, sessionId, at) => sessionsView({ env: s.env, now: base + at * 1000 }).sessions.find((x) => x.id === sessionId);
const requestFile = (s) => existsSync(join(s.dir, 'requests', `${A}.json`));

test('GML-S09 repair d: a handover file without its first line: now, status and the strip say the guard is off, and no request is written', (t) => {
  const s = setup(t);
  writeFileSync(join(s.root, 'HANDOVER.md'), '# My own notes\n');
  statusLine(s, A, 0);
  for (const dryRun of [false, true]) assert.deepEqual(nowCommand(s.dir, A, { now: base + 1000, dryRun }), { ok: false, message: refusedNow });
  assert.deepEqual(requestHandover({ env: s.env, sessionId: A, now: base + 1000 }), { ok: false, status: 409, message: refusedNow }, 'the strip button too');
  assert.equal(requestFile(s), false);
  assert.equal(tileOf(s, A, 1).guardText, lostLine);
  assert.equal(tileOf(s, A, 1).canAsk, false);
  // The first line is back: the words are gone at once, now works and the next Stop sends M1.
  writeFileSync(join(s.root, 'HANDOVER.md'), handover('f'.repeat(32)));
  assert.equal(tileOf(s, A, 2).guardText, null);
  assert.equal(tileOf(s, A, 2).canAsk, true);
  assert.equal(nowCommand(s.dir, A, { now: base + 2000 }).ok, true);
  assert.equal(requestFile(s), true);
  assert.equal(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 3).decision, 'block');
  assert.equal(statusText(s.dir).includes('guard off'), false);
  // Lost again after M1: the hooks stay silent (rule 7.1), and the surfaces say why.
  writeFileSync(join(s.root, 'HANDOVER.md'), '# Rewritten for my own task\n');
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', stop_hook_active: true, ...idle }, 30), {});
  assert.ok(statusText(s.dir).endsWith(` · ${lostLine}`), statusText(s.dir));
  assert.equal(tileOf(s, A, 31).guardText, lostLine);
});

test('GML-S09: the example in the refusal works: written as it stands into the project file, it switches the guard on', (t) => {
  const s = setup(t, { project: JSON.parse(/for example (\{.*?\})\./.exec(refusedNow)[1]) });
  writeFileSync(join(s.root, 'HANDOVER.md'), '# My own notes\n');
  statusLine(s, A, 0);
  assert.equal(tileOf(s, A, 1).guardText, null);
  assert.equal(nowCommand(s.dir, A, { now: base + 1000 }).ok, true);
  assert.match(stopAt(s, 2, { stop_hook_active: false }).reason, /Please write the handover file at docs\/HANDOVER\.md /);
});

test('GML-S09 repair d: no guard-off words at level read, with the project off, for a headless session, or for a trusted personal path', (t) => {
  const at = (options, user) => {
    const s = setup(t, options);
    if (user) writeJsonAtomic(s.dir, 'user.json', user(s));
    writeFileSync(join(s.root, 'HANDOVER.md'), '# My own notes\n');
    statusLine(s, A, 0);
    return s;
  };
  for (const s of [at({ level: 'read' }), at({ project: { schema: 1, mode: 'off' } })]) {
    assert.equal(tileOf(s, A, 1).guardText, null);
    assert.match(nowCommand(s.dir, A, { now: base + 1000 }).message, /^The guard is off for this session \(Read level/);
  }
  const headless = setup(t);
  writeFileSync(join(headless.root, 'HANDOVER.md'), '# My own notes\n');
  hook(headless, headless.env, { session_id: A, hook_event_name: 'UserPromptSubmit' }, 0);
  assert.equal(tileOf(headless, A, 1).guardText, null, 'no status line ran: headless');
  const personal = at({}, (s) => ({ schema: 1, level: 'handover', handoverPaths: { [realpathSync.native(s.root)]: 'HANDOVER.md' } }));
  assert.equal(tileOf(personal, A, 1).guardText, null, 'the person set this path');
  assert.equal(nowCommand(personal.dir, A, { now: base + 1000 }).ok, true);
  assert.equal(hook(personal, personal.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 2).decision, 'block');
});

test('GML-S09 repair d: any other refused path gives its reason to now and the short words to the strip', (t) => {
  const s = setup(t, { project: { schema: 1, handoverPath: 'notes' } });
  mkdirSync(join(s.root, 'notes'));
  statusLine(s, A, 0);
  assert.deepEqual(nowCommand(s.dir, A, { now: base + 1000 }), { ok: false, message: 'The guard is off for this project: the handover path was refused (the handover path holds another file). No request was written.' });
  assert.equal(tileOf(s, A, 1).guardText, 'guard off: handover path refused');
});

test('GML-S09 repair c: through the hooks, a waiting request shows its reason on the strip and in status, and M1 follows', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  writeRequest(s.dir, A, base);
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', background_tasks: [{ id: 'bg1' }], session_crons: [] }, 2), {});
  assert.equal(tileOf(s, A, 3).guardText, 'handover asked: waiting, background work is running');
  assert.ok(statusText(s.dir).endsWith('REQUESTED · handover asked: waiting, background work is running'), statusText(s.dir));
  assert.equal(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 4).decision, 'block');
  assert.equal(tileOf(s, A, 5).guardText, null);
  assert.equal(statusText(s.dir).includes('waiting'), false);
});

/** A quick turn without a tool: status line at 0 (300K), prompt at 10, the log's newest reply line (320K) at `reply`, Stop at 13. */
function quickTurn(t, reply) {
  const s = setup(t);
  statusLine(s, A, 0, 300000);
  writeRequest(s.dir, A, base);
  hook(s, s.env, { session_id: A, hook_event_name: 'UserPromptSubmit' }, 10);
  const cache = recordIn(s).cache;
  writeFileSync(join(s.root, 'none.jsonl'), JSON.stringify({ type: 'assistant', timestamp: iso(reply), message: { model: 'claude-opus-5-5', usage: { input_tokens: 2, cache_creation_input_tokens: 250, cache_read_input_tokens: 319748 } } }) + '\n');
  return { s, cache, out: hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 13) };
}
const recordIn = (s) => JSON.parse(readFileSync(join(s.dir, 'sessions', `${A}.json`), 'utf8'));
const triggers = (s) => readdirSync(join(s.dir, 'journal')).flatMap((n) => readFileSync(join(s.dir, 'journal', n), 'utf8').trim().split('\n')).map((l) => JSON.parse(l).trigger);

test('GML-S09 finding c: a quick turn without a tool counts its own reply in the log as its reading, so M1 goes at its Stop', (t) => {
  const { s, out } = quickTurn(t, 12);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /^SmartZone: this session has 320K tokens in context, /, 'the log line\'s count, not the status line\'s 300K');
  assert.deepEqual(triggers(s), ['request file', 'M1 sent'], 'no waiting line');
  assert.equal(tileOf(s, A, 14).state, 'Hand over', 'the strip shows the reading at once');
});

test('GML-S09 finding c: a log whose newest reply is older than the prompt is not this turn\'s reading: the guard still waits', (t) => {
  const { s, out } = quickTurn(t, 8);
  assert.deepEqual(out, {});
  assert.equal(tileOf(s, A, 14).guardText, 'handover asked: waiting, no token count yet');
});

test('GML-S09 finding c: the quick turn leaves the status line\'s cache times and the Cold reason as they were', (t) => {
  const { s, cache } = quickTurn(t, 12);
  const after = recordIn(s);
  assert.equal(after.reading.source, 'log');
  assert.equal(cache.lastRequestAt, new Date(Math.floor(base / 1000) * 1000).toISOString());
  for (const field of ['lastRequestAt', 'expiresAt', 'coldReason', 'exactFrom']) assert.equal(after.cache[field], cache[field], field);
});

test('GML-S09 finding b: a tool call of a session past the line with a live request returns M10 once, and helpers get nothing', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  const tool = (at, over = {}) => hook(s, s.env, { session_id: A, hook_event_name: 'PostToolUse', tool_name: 'Bash', ...over }, at);
  assert.deepEqual(tool(1), {}, 'no request');
  assert.equal(nowCommand(s.dir, A, { now: base + 2000 }).ok, true);
  assert.deepEqual(tool(3, { agent_id: 'a1' }), {}, 'helpers are skipped');
  assert.deepEqual(tool(4), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: M10() } });
  assert.deepEqual(tool(5), {}, 'once per request');
  assert.equal(hook(s, s.env, { session_id: A, hook_event_name: 'Stop', ...idle }, 6).decision, 'block', 'M1 follows at the end of the turn');
  assert.deepEqual(triggers(s), ['M10 sent', 'request file', 'M1 sent']);
});

test('GML-S09 note at the line: through the hook, once, only with the person\'s own setting; a project file with it changes nothing', (t) => {
  const field = { noteAtHandoverLine: true };
  const start = (user, project, tokens = 249959) => {
    const s = setup(t, project ? { project: { schema: 1, ...project } } : {});
    writeJsonAtomic(s.dir, 'user.json', { schema: 1, level: 'handover', ...user });
    statusLine(s, A, 0, tokens);
    return s;
  };
  const tool = (s, at, over = {}) => hook(s, s.env, { session_id: A, hook_event_name: 'PostToolUse', tool_name: 'Bash', ...over }, at);
  const note = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: M11() } };
  for (const level of ['handover', 'auto']) {
    const s = start({ ...field, level });
    assert.deepEqual(tool(s, 1, { agent_id: 'a1' }), {}, 'helpers are skipped');
    assert.deepEqual(tool(s, 2), note, level);
    assert.deepEqual(tool(s, 3), {}, 'once');
    assert.deepEqual(triggers(s), ['M11 sent']);
  }
  assert.deepEqual(tool(start(field, null, 239000), 1), {}, 'below the line');
  assert.deepEqual(tool(start({}), 1), {}, 'off by default');
  assert.deepEqual(tool(start({ noteAtHandoverLine: 'true' }), 1), {}, 'only the JSON value true');
  const byProject = start({}, field);
  assert.deepEqual(tool(byProject, 1), {}, 'a project file cannot turn it on');
  assert.deepEqual(readProjectSettings(byProject.root).unknown, ['noteAtHandoverLine'], 'and doctor names the field as ignored');
  assert.deepEqual(tool(start(field, { noteAtHandoverLine: false }), 1), note, 'nor off: the field is ignored');
  assert.deepEqual(tool(start({ ...field, level: 'read' }), 1), {}, 'Read level');
  const headless = setup(t);
  writeJsonAtomic(headless.dir, 'user.json', { schema: 1, level: 'handover', ...field });
  writeFileSync(join(headless.root, 'none.jsonl'), JSON.stringify({ type: 'assistant', timestamp: iso(1), message: { model: 'claude-opus-5-5', usage: { input_tokens: 2, cache_creation_input_tokens: 250, cache_read_input_tokens: 249707 } } }) + '\n');
  assert.deepEqual(tool(headless, 2), {}, 'headless');
});

// M6 on PreCompact (GML-S09 line 6): only with the personal setting preCompactNote, and as plain text, which Claude Code
// uses as instructions for the summary. Every value but the JSON value true leaves it off.
const withNote = (s, preCompactNote) => writeJsonAtomic(s.dir, 'user.json', { schema: 1, level: 'handover', preCompactNote });
const compact = (s, trigger, at) => hook(s, s.env, { session_id: A, hook_event_name: 'PreCompact', trigger, custom_instructions: null }, at);

test('GML-S09 M6: with preCompactNote on, PreCompact gives back M6 as plain text with the project\'s handover path, auto and manual', (t) => {
  const s = setup(t, { project: { schema: 1, handoverPath: 'docs/HANDOVER.md' } });
  statusLine(s, A, 0);
  withNote(s, true);
  const words = 'Keep in the summary: the handover file path docs/HANDOVER.md, the current task and its next step.';
  assert.equal(M6({ path: 'docs/HANDOVER.md' }), words);
  assert.equal(compact(s, 'auto', 1), words);
  assert.equal(compact(s, 'manual', 2), words);
  assert.deepEqual(hook(s, s.env, { session_id: A, hook_event_name: 'PostCompact', trigger: 'manual' }, 3), {}, 'no other event gives it');
});

test('GML-S09 M6: the hook command prints exactly M6 with the setting on, and nothing with it off', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  const bin = join(import.meta.dirname, '..', 'bin', 'hook.mjs');
  const secret = 'SECRET-SESSION-TEXT';
  const run = () => spawnSync(process.execPath, [bin], { input: JSON.stringify({ session_id: A, cwd: s.root, hook_event_name: 'PreCompact', trigger: 'manual', custom_instructions: secret }), env: { ...process.env, ...s.env }, encoding: 'utf8' });
  const off = run();
  assert.deepEqual([off.status, off.stdout, off.stderr], [0, '', '']);
  withNote(s, true);
  const on = run();
  assert.deepEqual([on.status, on.stdout, on.stderr], [0, M6({ path: 'HANDOVER.md' }), '']);
  for (const hidden of [s.dir, s.root, secret, 'SmartZone\\', A]) assert.equal(on.stdout.includes(hidden), false, 'no state folder, project folder, session text or id');
});

test('GML-S09 M6: with preCompactNote on and a refused handover path, PreCompact gives back nothing', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  withNote(s, true);
  writeFileSync(join(s.root, 'HANDOVER.md'), '# My own notes\n');
  assert.deepEqual(compact(s, 'auto', 1), {});
  assert.deepEqual(compact(s, 'manual', 2), {});
});

test('GML-S09 M6: a preCompactNote that is not the JSON value true leaves it off', (t) => {
  const s = setup(t);
  statusLine(s, A, 0);
  for (const value of [undefined, false, null, 'true', 1, {}, [true]]) {
    withNote(s, value);
    assert.deepEqual(compact(s, 'auto', 1), {}, JSON.stringify(value));
  }
});
