// GML-S04: the Sessions strip's data. No paths in a tile, the order, each pop-up, unknown readings, quiet and ended
// sessions, a folder that is not private or missing, and the only write: a handover request for a live session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from './helpers.mjs'; // the real path (GML-S10 CI: Windows runner TEMP is an 8.3 short path)
import { join } from 'node:path';
import { tempState } from './helpers.mjs';
import { ingest } from '../core/ingest.mjs';
import { readJsonPrivate, writeJsonAtomic } from '../core/atomic.mjs';
import { requestLive } from '../core/guard-store.mjs';
import { inFolders, localFolder, requestHandover, sessionsView } from '../ui/view.mjs';

const ids = ['aaaaaaaa-0000-4000-8000-00000000000a', 'bbbbbbbb-0000-4000-8000-00000000000b', 'cccccccc-0000-4000-8000-00000000000c', 'dddddddd-0000-4000-8000-00000000000d'];
const now = Date.now();

function setup(t, level = 'handover') {
  const { dir, env } = tempState(t);
  writeJsonAtomic(dir, 'user.json', { schema: 1, level });
  const root = mkdtempSync(join(tmpdir(), 'smartzone-view-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { dir, env, root };
}

/** A status-line reading of `tokens` with the cache expiring `minutesLeft` from now (negative: already cold). */
function reading(s, sessionId, tokens, minutesLeft, project = s.root) {
  const input = {
    session_id: sessionId, cwd: project, transcript_path: join(project, 'none.jsonl'), model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 10, cache_creation_input_tokens: 250, cache_read_input_tokens: tokens - 252 } },
    prompt_cache: { warm: minutesLeft > 0, ttl: '1h', expires_at: Math.floor((now + minutesLeft * 60000) / 1000), recache_tokens_if_cold: tokens },
    workspace: { current_dir: project, project_dir: project },
  };
  const at = new Date(now - 1000).toISOString();
  assert.equal(ingest('statusline', input, { env: s.env, now: at }).ok, true);
}

test('tiles carry no path, and the most urgent session comes first', (t) => {
  const s = setup(t);
  reading(s, ids[0], 60000, 50);   // Efficient, Warm
  reading(s, ids[1], 320000, 50);  // Hand over, Warm
  reading(s, ids[2], 350000, 50);  // Overdue: past the 337K overdue line
  const v = sessionsView({ env: s.env, now });
  assert.equal(v.ok, true);
  assert.deepEqual(v.sessions.map((x) => x.state), ['Overdue', 'Hand over', 'Efficient']);
  const text = JSON.stringify(v);
  assert.equal(text.includes(s.root), false, 'no project path');
  assert.equal(text.includes('none.jsonl'), false, 'no log path');
  const tile = v.sessions[1];
  assert.equal(tile.tool, 'Claude Code'); assert.equal(tile.model, 'Opus 5.5'); assert.equal(tile.size, '320K');
  assert.deepEqual(tile.mark, { at: Math.min(1, 240000 / 367000), label: 'Rule of thumb' });
  assert.equal(tile.cache.line, 'Warm: 50 min left');
  assert.equal(tile.popup, null, 'nothing needs a pop-up while warm');
});

test('leaving soon: a large Cooling session gets the offer, with the save button only when the guard can ask', (t) => {
  const s = setup(t);
  reading(s, ids[0], 320000, 6);
  const tile = sessionsView({ env: s.env, now }).sessions[0];
  assert.equal(tile.popup.kind, 'leaving');
  assert.equal(tile.popup.text, 'Leaving soon? Hand over now for about 1× a normal message, or pay up to about 40× after the cache expires.');
  assert.equal(tile.popup.canAsk, true);
  const read = setup(t, 'read');
  reading(read, ids[0], 320000, 6);
  const off = sessionsView({ env: read.env, now }).sessions[0].popup;
  assert.equal(off.canAsk, false);
  assert.match(off.note, /guard is off for this session/);
});

test('cold and large: the re-caching cost, the fresh-start saving and the manual instruction', (t) => {
  const s = setup(t);
  reading(s, ids[0], 320000, -5);
  const tile = sessionsView({ env: s.env, now }).sessions[0];
  assert.equal(tile.cache.line, 'Cold');
  assert.equal(tile.popup.kind, 'cold');
  assert.equal(tile.popup.text, 'Cold. Your next message will re-cache all 320K tokens: up to about 40× a normal message. A fresh start from a handover is about 5× cheaper.');
  assert.match(tile.popup.fresh, /^This session has no current handover\. A fresh session can start from HANDOVER\.md/);
});

test('a verified handover makes "Start fresh" say to type /clear', (t) => {
  const s = setup(t);
  reading(s, ids[0], 320000, -5);
  const guardDir = join(s.dir, 'guard');
  mkdirSync(guardDir, { mode: 0o700 });
  writeJsonAtomic(guardDir, `${ids[0]}.json`, { schema: 1, sessionId: ids[0], state: 'CLEAR_PENDING', verifiedAt: now - 1000, lastTurnAt: now - 5000 });
  const tile = sessionsView({ env: s.env, now }).sessions[0];
  assert.match(tile.popup.fresh, /^Type \/clear in smartzone-view-\w+\. The saved handover is picked up automatically\.$/);
  assert.equal(tile.guard, 'CLEAR_PENDING');
});

test('unknown readings, quiet and ended sessions are shown truthfully and sorted last', (t) => {
  const s = setup(t);
  reading(s, ids[0], 60000, 50);
  assert.equal(ingest('SessionStart', { session_id: ids[1], cwd: s.root, source: 'startup' }, { env: s.env, now: new Date(now).toISOString() }).ok, true);
  reading(s, ids[2], 60000, 50);
  assert.equal(ingest('SessionEnd', { session_id: ids[2], cwd: s.root, reason: 'prompt_input_exit' }, { env: s.env, now: new Date(now).toISOString() }).ok, true);
  const v = sessionsView({ env: s.env, now }).sessions;
  assert.deepEqual(v.map((x) => [x.id, x.state, x.size, x.ended]), [
    [ids[0], 'Efficient', '60K', false], [ids[1], 'No reading yet', 'No reading yet', false], [ids[2], 'Efficient', '60K', true],
  ]);
  assert.equal(v[1].fill, null, 'no bar for an unknown reading, never 0');
  const later = sessionsView({ env: s.env, now: now + 31 * 60000 }).sessions;
  assert.equal(later[0].quiet, true);
});

test('no state folder: no sessions, and nothing is created; a folder that is not private is refused', (t) => {
  const missing = join(tmpdir(), `smartzone-none-${process.pid}-${Date.now()}`);
  assert.deepEqual(sessionsView({ env: { SMARTZONE_STATE_DIR: missing, LOCALAPPDATA: process.env.LOCALAPPDATA } }), { ok: true, sessions: [] });
  assert.equal(existsSync(missing), false);
  if (process.platform !== 'win32') {
    const s = setup(t);
    chmodSync(s.dir, 0o755);
    assert.deepEqual(sessionsView({ env: s.env }), { ok: false, message: 'State folder is not private' });
    chmodSync(s.dir, 0o700);
  }
});

test('GML-S17: desktop notices are off unless user.json turns them on', (t) => {
  const s = setup(t);
  reading(s, ids[0], 60000, 50);
  assert.equal(sessionsView({ env: s.env, now }).notices, false);
  writeJsonAtomic(s.dir, 'user.json', { schema: 1, level: 'handover', notices: true });
  assert.equal(sessionsView({ env: s.env, now }).notices, true);
});

test('GML-U10: folder matching is exact or nested, never a sibling with the same prefix', () => {
  assert.equal(inFolders('D:\\Work\\app', ['d:/work/app/'], 'win32'), true, 'case and separators on Windows');
  assert.equal(inFolders('D:\\Work\\app\\sub', ['D:\\Work\\app'], 'win32'), true, 'nested');
  assert.equal(inFolders('D:\\Work\\app-two', ['D:\\Work\\app'], 'win32'), false, 'same prefix, other folder');
  assert.equal(inFolders('/home/me/App', ['/home/me/app'], 'linux'), false, 'case matters on Linux');
  assert.equal(inFolders('/home/me/app/x', ['/home/me/app'], 'linux'), true);
  assert.equal(inFolders(undefined, ['/home/me/app'], 'linux'), false);
});

test('GML-U10: this board\'s live sessions come first, marked, with no folder path in the reply', (t) => {
  const s = setup(t);
  const mine = join(s.root, 'mine');
  mkdirSync(mine);
  reading(s, ids[0], 350000, 50);       // Overdue, elsewhere
  reading(s, ids[1], 60000, 50, mine);  // Efficient, this board
  const v = sessionsView({ env: s.env, now, boardFolders: [mine] });
  assert.deepEqual(v.sessions.map((x) => [x.id, x.thisBoard]), [[ids[1], true], [ids[0], false]]);
  assert.equal(JSON.stringify(v).includes(mine), false);
  assert.deepEqual(sessionsView({ env: s.env, now }).sessions.map((x) => x.thisBoard), [false, false]);
});

test('GML-U10: a board folder typed through a link or short name still matches its sessions (real path)', (t) => {
  const s = setup(t);
  const mine = join(s.root, 'mine');
  mkdirSync(mine);
  const link = join(s.root, 'link-to-mine');
  symlinkSync(mine, link, process.platform === 'win32' ? 'junction' : 'dir');
  reading(s, ids[0], 350000, 50);
  reading(s, ids[1], 60000, 50, mine);
  const v = sessionsView({ env: s.env, now, boardFolders: [link] });
  assert.deepEqual(v.sessions.map((x) => [x.id, x.thisBoard]), [[ids[1], true], [ids[0], false]]);
  assert.equal(JSON.stringify(v).includes(link), false);
  assert.equal(sessionsView({ env: s.env, now, boardFolders: [join(s.root, 'missing')] }).sessions.some((x) => x.thisBoard), false);
});

test('requestHandover writes only the request file, for an existing, live session where the guard can ask', (t) => {
  const s = setup(t);
  reading(s, ids[0], 320000, 6);
  assert.equal(requestHandover({ env: s.env, sessionId: '../x' }).status, 400);
  assert.equal(requestHandover({ env: s.env, sessionId: ids[3] }).status, 404);
  const r = requestHandover({ env: s.env, sessionId: ids[0] });
  assert.equal(r.ok, true);
  assert.match(r.message, /asks for the handover when the current turn ends/);
  assert.equal(requestLive(s.dir, ids[0], Date.now()), true);
  const read = setup(t, 'read');
  reading(read, ids[0], 320000, 6);
  assert.equal(requestHandover({ env: read.env, sessionId: ids[0] }).status, 409);
});

test('branch review H1: network and device folders are never resolved or matched; local ones are', () => {
  for (const f of ['\\\\host\\share', '\\\\.\\pipe\\x', '\\\\?\\C:\\x', '//host/share', '\\/host/x', '/\\host\\x', 'relative', 'C:x', 42, null]) {
    assert.equal(localFolder(f), false, String(f));
  }
  for (const f of ['C:\\Users\\me\\app', 'd:/work', '/home/me/app']) assert.equal(localFolder(f), true, f);
});

test('branch review C4: a tampered record is skipped; the other sessions still show', (t) => {
  const s = setup(t);
  reading(s, ids[0], 60000, 50);
  reading(s, ids[1], 320000, 50);
  const path = join(s.dir, 'sessions', `${ids[1]}.json`);
  const record = readJsonPrivate(path);
  delete record.cache;
  writeJsonAtomic(join(s.dir, 'sessions'), `${ids[1]}.json`, record);
  const v = sessionsView({ env: s.env, now });
  assert.equal(v.ok, true);
  assert.equal(v.sessions.length, 1, 'the good session still shows');
});

test('branch review C3: hc and herdr are not default drivers until their output is recorded', async () => {
  const { defaultDrivers } = await import('../watcher/drivers.mjs');
  assert.deepEqual(Object.keys(defaultDrivers()).sort(), ['manual', 'tmux']);
});
