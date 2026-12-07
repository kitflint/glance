// GML-S18: the guard outbox. A guard event's side effects (consume the request, mark the old session ended, write or
// withdraw a claim) are saved with the new state in one atomic write, carried out by applyEvent itself, and replayed by
// the next event if a kill came in between. Temporary folders only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempState } from './helpers.mjs';
import { newGuard } from '../core/guard.mjs';
import * as store from '../core/guard-store.mjs';
const { applyEvent, claim, readGuard, writeClaim, writeRequest } = store;
import { writeJsonAtomic } from '../core/atomic.mjs';

const A = '5a3c9e1d-7b2f-4c8a-9d6e-0f1b2c3d4e5f';
const B = '6b4d0f2e-8c3a-4d9b-8e7f-1a2b3c4d5e6f';
const hid = 'a'.repeat(32);
const at = Date.parse('2026-12-07T06:00:00Z');
const auto = { mode: 'auto' };
const killedAfterWrite = { afterWrite: () => { throw new Error('killed'); } };
const killedAfterPerform = { afterPerform: () => { throw new Error('killed'); } };

function world(t, guard) {
  const { dir } = tempState(t);
  mkdirSync(join(dir, 'guard'), { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(dir, 'guard'), `${A}.json`, { ...newGuard(A), ...guard });
  return dir;
}

/** The event as a killed hook leaves it: on the old code the seam is ignored and nobody carries the actions out. */
function killed(dir, event, ctx, hooks = killedAfterWrite) {
  try { applyEvent(dir, A, event, ctx, { hooks }); } catch (error) { assert.match(error.message, /killed/); }
}

const tick = (dir, offset = 1000) => assert.equal(applyEvent(dir, A, { type: 'tick', at: at + offset }, auto).ok, true);
const pending = (dir) => existsSync(join(dir, 'claims', `${hid}.pending`));
const record = (dir, id) => JSON.parse(readFileSync(join(dir, 'sessions', `${id}.json`), 'utf8'));
function session(dir, id) {
  mkdirSync(join(dir, 'sessions'), { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(dir, 'sessions'), `${id}.json`, { schema: 1, sessionId: id, projectRoot: null, state: 'No reading yet' });
}

test('GML-S18: a request consumed by skip is not lost when the run is killed after the guard write', (t) => {
  const dir = world(t, { state: 'ARMED' });
  writeRequest(dir, A, at);
  killed(dir, { type: 'skip', at }, auto);
  assert.deepEqual(readGuard(dir, A).outbox, [{ kind: 'consumeRequest', at }], 'saved, not yet done');
  assert.equal(existsSync(join(dir, 'requests', `${A}.json`)), true, 'not consumed before the kill');
  tick(dir);
  assert.equal(existsSync(join(dir, 'requests', `${A}.json`)), false, 'the request is consumed by the next event');
  assert.equal(readGuard(dir, A).outbox, undefined);
});

test('GML-S18: a claim withdrawn by skip is not lost when the run is killed after the guard write', (t) => {
  const dir = world(t, { state: 'CLEAR_PENDING', handoverId: hid, verifiedAt: at - 1000 });
  writeClaim(dir, hid, { sessionId: A, projectRoot: null, at });
  killed(dir, { type: 'skip', at }, auto);
  assert.equal(pending(dir), true, 'not withdrawn before the kill');
  tick(dir);
  assert.equal(pending(dir), false, 'the claim is withdrawn by the next event');
});

test('GML-S18: a claim written after verification is not lost when the run is killed after the guard write', (t) => {
  const dir = world(t, { state: 'REQUESTED', blocks: 1, handoverId: hid, requestedAt: at - 60000 });
  session(dir, A);
  const stop = { type: 'Stop', at, sessionId: A, stopHookActive: false, backgroundTasks: [], sessionCrons: [] };
  killed(dir, stop, { ...auto, verification: { ok: true } });
  assert.equal(readGuard(dir, A).state, 'CLEAR_PENDING');
  assert.equal(pending(dir), false, 'not written before the kill');
  tick(dir);
  assert.equal(pending(dir), true, 'the claim is written by the next event');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'claims', `${hid}.pending`), 'utf8')), { sessionId: A, projectRoot: null, at });
});

test('GML-S18: the old session is marked ended even when the run is killed after the guard write', (t) => {
  const dir = world(t, { state: 'RESUMED', handoverId: hid, newSessionId: B, clearedAt: at - 60000, newSessionTurnAt: at - 30000 });
  session(dir, A);
  killed(dir, { type: 'Stop', at, sessionId: B, stopHookActive: false }, auto);
  assert.equal(readGuard(dir, A).state, 'DONE');
  assert.equal(record(dir, A).ended, undefined, 'not marked before the kill');
  tick(dir);
  assert.deepEqual(record(dir, A).ended, { at: new Date(at).toISOString(), reason: 'clear' });
});

test('GML-S18: a replay after the action already ran changes nothing: a taken claim is never offered again', (t) => {
  const dir = world(t, { state: 'REQUESTED', blocks: 1, handoverId: hid, requestedAt: at - 60000 });
  session(dir, A);
  const stop = { type: 'Stop', at, sessionId: A, stopHookActive: false, backgroundTasks: [], sessionCrons: [] };
  killed(dir, stop, { ...auto, verification: { ok: true } }, killedAfterPerform);
  assert.equal(claim(dir, hid), true, 'the new session takes the claim written before the kill');
  tick(dir);
  assert.equal(pending(dir), false, 'the replay does not write the taken claim again');
  assert.equal(readGuard(dir, A).outbox, undefined, 'the outbox is cleared');
});

test('GML-S18: a replayed end keeps its first time', (t) => {
  const dir = world(t, { state: 'RESUMED', handoverId: hid, newSessionId: B, clearedAt: at - 60000, newSessionTurnAt: at - 30000 });
  session(dir, A);
  killed(dir, { type: 'Stop', at, sessionId: B, stopHookActive: false }, auto, killedAfterPerform);
  assert.equal(record(dir, A).ended.at, new Date(at).toISOString(), 'ran before the kill');
  tick(dir, 5000);
  assert.equal(record(dir, A).ended.at, new Date(at).toISOString(), 'the replay keeps the first time');
});

test('GML-S18: the watcher tick that fails an unlinked clear (row 26) withdraws the claim with no help from its caller', (t) => {
  const dir = world(t, { state: 'CLEARED', handoverId: hid, clearedAt: at - 3600000, verifiedAt: at - 3700000 });
  writeClaim(dir, hid, { sessionId: A, projectRoot: null, at });
  tick(dir, 0);
  assert.equal(readGuard(dir, A).state, 'FAILED');
  assert.equal(pending(dir), false);
});

test('GML-S18: a tampered outbox runs only valid actions on checked ids, and is cleared', (t) => {
  const other = 'b'.repeat(32);
  const dir = world(t, { state: 'ARMED', outbox: [
    { kind: 'withdrawClaim', id: '../../user' }, { kind: 'rm', id: hid }, { kind: 'markOldEnded', sessionId: '..' },
    'not an object', { kind: 'withdrawClaim', id: other }, ...Array.from({ length: 20 }, () => ({ kind: 'consumeRequest' })),
  ] });
  writeClaim(dir, hid, { sessionId: A, projectRoot: null, at });
  writeClaim(dir, other, { sessionId: A, projectRoot: null, at });
  tick(dir);
  assert.equal(pending(dir), true, 'an unknown kind does nothing');
  assert.equal(existsSync(join(dir, 'claims', `${other}.pending`)), false, 'the valid entry ran');
  assert.equal(readGuard(dir, A).outbox, undefined);
});

test('GML-S18: an event with side effects leaves no outbox and raises rev by one; one without writes once as before', (t) => {
  const dir = world(t, { state: 'ARMED' });
  writeRequest(dir, A, at);
  assert.equal(applyEvent(dir, A, { type: 'skip', at }, auto).ok, true);
  const g = readGuard(dir, A);
  assert.equal(g.outbox, undefined);
  assert.equal(g.rev, 1);
  assert.equal(existsSync(join(dir, 'requests', `${A}.json`)), false);
  assert.equal(applyEvent(dir, A, { type: 'pause', at: at + 1000 }, auto).ok, true);
  assert.equal(readGuard(dir, A).rev, 2);
});

test('R078 review: a replayed consume never deletes a request written after the kill', (t) => {
  const dir = world(t, { state: 'ARMED' });
  writeRequest(dir, A, at);
  killed(dir, { type: 'skip', at }, auto);
  writeRequest(dir, A, at + 500); // the person asks again before the next event
  tick(dir);
  assert.equal(existsSync(join(dir, 'requests', `${A}.json`)), true, 'the newer request stays');
  assert.equal(readGuard(dir, A).outbox, undefined, 'the old action is done with');
});

test('R078 review: a full outbox keeps the newest actions, not the oldest', (t) => {
  const ids = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(32, 'c'));
  const dir = world(t, { state: 'ARMED', outbox: ids.map((id) => ({ kind: 'withdrawClaim', id, at })) });
  const last = ids.at(-1);
  writeClaim(dir, last, { sessionId: A, projectRoot: null, at });
  tick(dir);
  assert.equal(existsSync(join(dir, 'claims', `${last}.pending`)), false, 'the newest action ran');
});

test('R078 review: an end time out of range is not retried for ever', (t) => {
  const dir = world(t, { state: 'ARMED', outbox: [{ kind: 'markOldEnded', sessionId: B, at: 1e300 }] });
  session(dir, B);
  tick(dir);
  assert.equal(readGuard(dir, A).outbox, undefined, 'cleared');
  assert.ok(Number.isFinite(Date.parse(record(dir, B).ended.at)), 'marked with a usable time');
});

test('R078 review: flushOutbox writes a claim a killed run left in the outbox, with no transition', (t) => {
  const dir = world(t, { state: 'REQUESTED', blocks: 1, handoverId: hid, requestedAt: at - 60000 });
  session(dir, A);
  const stop = { type: 'Stop', at, sessionId: A, stopHookActive: false, backgroundTasks: [], sessionCrons: [] };
  killed(dir, stop, { ...auto, verification: { ok: true } });
  assert.equal(typeof store.flushOutbox, 'function');
  const rev = readGuard(dir, A).rev;
  assert.equal(store.flushOutbox(dir, A), true);
  assert.equal(pending(dir), true, 'the claim is there for the new session to take');
  const g = readGuard(dir, A);
  assert.equal(g.outbox, undefined);
  assert.equal(g.state, 'CLEAR_PENDING');
  assert.equal(g.rev, rev, 'bookkeeping only');
  assert.equal(claim(dir, hid), true);
});
