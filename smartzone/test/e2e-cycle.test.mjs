// GML-S08 criterion 1: a simulated session and a scripted driver run the whole cycle end to end, in auto mode on
// Linux rules: request, M1, handover, verification, the watcher types /clear, the linked session gets M3, DONE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { A, B, C, handoverText, idOf, sim } from './kit/sim.mjs';

test('end to end: request, M1, verified handover, watcher /clear, M3 in the linked session, DONE, nothing typed twice', (t) => {
  const w = sim(t);
  assert.equal(w.statusLine(A, 0).ok, true);
  assert.equal(w.tile(A, 1).state, 'Hand over');
  w.request(A, 1);
  const m1 = w.stop(A, 2);
  assert.equal(m1.decision, 'block');
  const id = idOf(m1);
  assert.match(m1.reason, /past its handover line of 240K \(a rule of thumb\)\. Please write the handover file at HANDOVER\.md/);

  w.writeHandover(id);
  assert.deepEqual(w.stop(A, 30, { stop_hook_active: true }), { systemMessage: 'SmartZone: handover saved: type /clear' });
  assert.equal(w.guard(A).state, 'CLEAR_PENDING');
  assert.equal(w.copyText(id), handoverText(id));
  assert.equal(w.tile(A, 31).guardText, 'handover saved: type /clear', 'at Auto too (branch review C1)');

  assert.deepEqual(w.watch(35), [{ sessionId: A, decision: 'typed /clear' }]);
  assert.deepEqual(w.typed, [['t1', '/clear']]);
  assert.equal(w.guard(A).state, 'CLEAR_SENT');

  // Claude Code carries out the /clear: the old session ends, a new one starts in the same process and folder.
  w.hook(A, 'SessionEnd', { reason: 'clear' }, 36);
  assert.equal(w.guard(A).state, 'CLEARED');
  const m3 = w.hook(B, 'SessionStart', { source: 'clear' }, 37);
  assert.equal(m3.hookSpecificOutput.additionalContext, `You are continuing after a SmartZone context handover. Read HANDOVER.md (handover-id ${id}) and continue from its next steps, one item at a time, committing locally and never pushing. Keep the first line of that file as it is whenever you edit it.`);
  assert.equal(existsSync(join(w.dir, 'claims', `${id}.claimed`)), true);
  assert.equal(w.guard(A).state, 'RESUMED');

  w.hook(B, 'UserPromptSubmit', { prompt: 'x' }, 38);
  w.stop(B, 60);
  assert.equal(w.guard(A).state, 'DONE');
  assert.equal(w.record(A).ended.reason, 'clear');
  assert.deepEqual(w.watch(200), [], 'nothing left for the watcher');
  assert.equal(w.typed.length, 1, '/clear typed exactly once in the whole cycle; M8 never needed');
  assert.deepEqual(w.hook(C, 'SessionStart', { source: 'clear' }, 210), {}, 'nothing left to link');
});

test('end to end, stalled: the new session does nothing for 3 minutes, the watcher types M8 once', (t) => {
  const w = sim(t);
  const id = w.verified(A, 0);
  w.watch(35);
  w.hook(A, 'SessionEnd', { reason: 'clear' }, 36);
  w.hook(B, 'SessionStart', { source: 'clear' }, 37);
  assert.equal(w.guard(A).state, 'RESUMED');
  assert.deepEqual(w.watch(37 + 181), [{ sessionId: A, decision: 'typed M8' }]);
  assert.deepEqual(w.typed, [['t1', '/clear'], ['t1', 'Continue from the handover.']]);
  w.watch(37 + 300);
  assert.equal(w.typed.length, 2, 'M8 only once');
  assert.ok(w.copyExists(id));
});
