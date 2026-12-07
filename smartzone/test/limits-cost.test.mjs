// Section 2 lines and state words, section 8 cache states, and the 9.2 next-message ratio and rounding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeLimits, stateWord } from '../core/limits.mjs';
import { cacheState, cacheLine } from '../core/cache.mjs';
import { nextCosts, nextMessage, roundRatio } from '../core/cost.mjs';
import { loadProfiles, modelProfile } from '../core/profiles.mjs';

const cc = { autoCompactWindow: 400000, compactBuffer: 33000, handoverReserve: 30000 };
const joshua = { handoverAt: 300000, overdueAt: 400000 };

test('1M model on Claude Code 2.1.334 with 300K and 400K lines: 300K, and 400K capped to 337K', () => {
  const r = computeLimits({ modelWindow: 1000000, ...cc, user: joshua });
  assert.equal(r.limits.compactAt, 367000);
  assert.deepEqual(r.lines.handoverAt, { value: 300000, source: 'rule-of-thumb' });
  assert.deepEqual(r.lines.overdueAt, { value: 337000, source: 'capped', cappedBy: 'compactAt', asked: 400000 });
});

test('200K model: compactAt 167K, overdue 137K, hand over 123.3K (assumes the same 33K buffer)', () => {
  const r = computeLimits({ modelWindow: 200000, ...cc, user: joshua });
  assert.equal(r.limits.compactAt, 167000);
  assert.equal(r.lines.overdueAt.value, 137000);
  assert.deepEqual(r.lines.handoverAt, { value: 123300, source: 'capped', cappedBy: 'overdueAt', asked: 300000 });
});

test('no lines set: hand over at 0.6 × the effective limit (Rule of thumb), overdue from the compaction point', () => {
  const r = computeLimits({ modelWindow: 1000000, ...cc });
  assert.deepEqual(r.lines.handoverAt, { value: 240000, source: 'rule-of-thumb' });
  assert.deepEqual(r.lines.overdueAt, { value: 337000, source: 'capped', cappedBy: 'compactAt', asked: null });
  assert.equal(computeLimits({ modelWindow: 200000, ...cc }).lines.handoverAt.value, 120000);
});

test('a small window or an unknown input gives known: false', () => {
  assert.equal(computeLimits({ modelWindow: 113000, ...cc }).known, false); // room exactly 50,000
  assert.equal(computeLimits({ modelWindow: 113001, ...cc }).known, true);
  assert.equal(computeLimits({ modelWindow: undefined, ...cc }).known, false);
  assert.equal(computeLimits({ modelWindow: 1000000, autoCompactWindow: null, compactBuffer: 33000 }).known, false);
});

test('a project file may only lower the hand-over line', () => {
  assert.equal(computeLimits({ modelWindow: 1000000, ...cc, user: joshua, projectHandoverAt: 250000 }).lines.handoverAt.value, 250000);
  assert.equal(computeLimits({ modelWindow: 1000000, ...cc, user: joshua, projectHandoverAt: 330000 }).lines.handoverAt.value, 300000);
});

test('state words at each boundary; the most severe wins; unknown T is No reading yet', () => {
  const { lines } = computeLimits({ modelWindow: 1000000, ...cc, user: joshua });
  assert.equal(stateWord(199999, lines), 'Efficient');
  assert.equal(stateWord(200000, lines), 'Getting expensive');
  assert.equal(stateWord(299999, lines), 'Getting expensive');
  assert.equal(stateWord(300000, lines), 'Hand over');
  assert.equal(stateWord(336999, lines), 'Hand over');
  assert.equal(stateWord(337000, lines), 'Overdue');
  assert.equal(stateWord(undefined, lines), 'No reading yet');
  assert.equal(stateWord(Number.NaN, lines), 'No reading yet');
  assert.equal(stateWord(100000, null), 'No reading yet');
});

test('cache: Warm above the cooling minutes, Cooling to zero, Cold after; a reset reason wins', () => {
  const expiresAt = '2026-12-02T06:44:20.000Z';
  const at = (s) => Date.parse(expiresAt) - s * 1000;
  const c = { kind: 'exact', expiresAt };
  assert.deepEqual(cacheState(c, at(11 * 60)), { state: 'Warm', minutesLeft: 11 });
  assert.deepEqual(cacheState(c, at(10 * 60)), { state: 'Cooling', minutesLeft: 10 });
  assert.deepEqual(cacheState(c, at(1)), { state: 'Cooling', minutesLeft: 1 });
  assert.equal(cacheState(c, at(0)).state, 'Cold');
  assert.equal(cacheState({ ...c, coldReason: 'the model changed' }, at(3000)).reason, 'the model changed');
  assert.equal(cacheLine(cacheState({ kind: 'none' })), 'Cache: not reported');
  assert.equal(cacheLine(cacheState(c, at(1500))), 'Warm: 25 min left');
});

test('cold/warm ratio: Opus 5.5 40×, Fable 5.2 80× (contract 9.3); P = 0 says up to about', () => {
  const profiles = loadProfiles();
  const opus = modelProfile(profiles, 'claude-opus-5-5');
  const fable = modelProfile(profiles, 'claude-fable-5-2');
  const base = { state: 'Cold', context: 350000, recache: 350000, ttl: '1h' };
  assert.deepEqual(nextMessage({ ...base, model: opus }), { ratio: 40, text: 'up to about 40×' });
  assert.equal(nextMessage({ ...base, model: fable }).text, 'up to about 80×');
  assert.equal(nextMessage({ ...base, model: opus, sharedPrefix: 25711, sharedPrefixUsable: true }).text.startsWith('about '), true);
  assert.deepEqual(nextMessage({ ...base, state: 'Warm', model: opus }), { ratio: 1, text: '1×' });
  assert.equal(nextMessage({ ...base, model: undefined }), undefined, 'unknown model: tokens only');
});

test('the GML-S01 cold resume re-writes 25,853 tokens with P = 25,711', () => {
  const { coldNext } = nextCosts({ context: 51564, recache: 51564, sharedPrefix: 25711, write: 2, read: 0.1, steps: [] });
  assert.equal(Math.round((coldNext - 0.1 * 25711) / 2), 25853);
});

test('Haiku 5.5 price step multiplies both terms, so the ratio is unchanged', () => {
  const haiku = modelProfile(loadProfiles(), 'claude-haiku-5-5');
  const below = nextCosts({ context: 90000, write: 2, read: 0.1, steps: haiku.steps });
  const above = nextCosts({ context: 110000, write: 2, read: 0.1, steps: haiku.steps });
  assert.equal(above.warmNext, 0.1 * 110000 * 5);
  assert.equal(below.coldNext / below.warmNext, above.coldNext / above.warmNext);
});

test('rounding: under 1×, whole numbers up to 10, two significant figures from 10', () => {
  assert.equal(roundRatio(0.4), 'under 1×');
  assert.equal(roundRatio(1.4), '1×');
  assert.equal(roundRatio(9.4), '9×');
  assert.equal(roundRatio(40), '40×');
  assert.equal(roundRatio(123.4), '120×');
});

test('R078 review: an asked overdue line inside the room is used as asked; a hand-over line equal to the cap is not capped', () => {
  const r = computeLimits({ modelWindow: 1000000, ...cc, user: { overdueAt: 300000 } });
  assert.deepEqual(r.lines.overdueAt, { value: 300000, source: 'rule-of-thumb' });
  const atCap = computeLimits({ modelWindow: 1000000, ...cc, user: { overdueAt: 300000, handoverAt: 270000 } });
  assert.deepEqual(atCap.lines.handoverAt, { value: 270000, source: 'rule-of-thumb' }, '0.9 x 300000 exactly');
  const over = computeLimits({ modelWindow: 1000000, ...cc, user: { overdueAt: 300000, handoverAt: 270001 } });
  assert.deepEqual(over.lines.handoverAt, { value: 270000, source: 'capped', cappedBy: 'overdueAt', asked: 270001 });
});

test('R078 review: the cold cost reads the part of the context past the re-cached part at the read price', () => {
  const { coldNext } = nextCosts({ context: 300000, recache: 200000, write: 2, read: 0.1, steps: [] });
  assert.equal(coldNext, 2 * 200000 + 0.1 * 100000);
  const shared = nextCosts({ context: 300000, recache: 200000, sharedPrefix: 250000, write: 2, read: 0.1, steps: [] });
  assert.equal(shared.coldNext, 0.1 * 200000 + 0.1 * 100000, 'a shared prefix longer than the re-cached part costs reads only');
});
