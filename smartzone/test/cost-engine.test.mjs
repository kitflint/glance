// GML-S14: the contract 9.3 worked examples, the fresh-start cost, unknown models, dollars and old price data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { costReport, freshStartCost } from '../core/cost.mjs';
import { claudeCodeProfile, loadProfiles, modelProfile } from '../core/profiles.mjs';

const profiles = loadProfiles();
const opus = modelProfile(profiles, 'claude-opus-5-5');
const fable = modelProfile(profiles, 'claude-fable-5-2');
const now = Date.parse('2026-12-05T00:00:00Z');
const big = { context: 350000, recache: 350000, ttl: '1h', now };

test('9.3: Opus 5.5 and Fable 5.2, T = R = 350K, P = 0, 1-hour cache: up to about 40× and 80×', () => {
  const o = costReport({ ...big, model: opus });
  assert.equal(o.ratios.coldNext.ratio, 40);
  assert.equal(o.ratios.coldNext.text, 'up to about 40×');
  assert.equal(o.weighted.coldNext, 700000);
  assert.equal(costReport({ ...big, model: fable }).ratios.coldNext.text, 'up to about 80×');
});

test('9.3: Opus 5.5 fresh start, H = 10K and F = 54K new, is 128K against 700K: about 5× cheaper', () => {
  const fixed = claudeCodeProfile(profiles).fixed;
  assert.deepEqual(fixed, { new: 54000, cached: 0 });
  const o = costReport({ ...big, model: opus, handover: 10000, fixed });
  assert.equal(o.weighted.freshStart, 128000);
  assert.equal(o.tokens.freshStart, 64000);
  assert.equal(o.freshAgainstCold.text, 'about 5× cheaper');
  assert.equal(o.ratios.freshStart.text, 'about 7×', 'fresh start against a normal 350K message');
});

test('9.3: the GML-S01 cold resume re-writes 25,853 tokens when P = 25,711 is usable', () => {
  const o = costReport({ context: 51564, recache: 51564, sharedPrefix: 25711, sharedPrefixUsable: true, ttl: '1h', model: opus, now });
  assert.equal(o.tokens.rewrittenIfCold, 25853);
  assert.equal(o.weighted.coldNext, 2 * 25853 + 0.05 * 25711);
  assert.match(o.ratios.coldNext.text, /^about /);
  const notUsable = costReport({ context: 51564, recache: 51564, sharedPrefix: 25711, ttl: '1h', model: opus, now });
  assert.equal(notUsable.tokens.rewrittenIfCold, 51564, 'no warm session elsewhere: P = 0 and "up to"');
  assert.match(notUsable.ratios.coldNext.text, /^up to about /);
});

test('fresh start uses cached fixed content at the read price, and the price step at the new size', () => {
  assert.equal(freshStartCost({ handover: 10000, fixedNew: 20000, fixedCached: 30000, write: 2, read: 0.1, steps: [] }), 2 * 30000 + 0.1 * 30000);
  const steps = [{ aboveTokens: 100000, inputMult: 5 }];
  assert.equal(freshStartCost({ handover: 10000, fixedNew: 54000, write: 2, read: 0.1, steps }), 128000);
  assert.equal(freshStartCost({ handover: 60000, fixedNew: 54000, write: 2, read: 0.1, steps }), 5 * 2 * 114000);
});

test('an unknown model gets tokens only: no cost, ratio, dollars or cache claim', () => {
  const u = costReport({ ...big, model: undefined, showDollars: true });
  assert.deepEqual(u, { tokens: { context: 350000 }, unknownModel: true });
  assert.equal(modelProfile(profiles, 'gpt-9'), undefined);
  assert.deepEqual(costReport({ context: null, model: opus }), { tokens: null, reason: 'No reading yet' });
  assert.deepEqual(costReport({ context: 0, model: opus }), { tokens: null, reason: 'No reading yet' });
});

test('dollars are off by default, API-equivalent when on, and absent without a known price', () => {
  assert.equal(costReport({ ...big, model: opus }).dollars, undefined);
  const d = costReport({ ...big, model: opus, showDollars: true }).dollars;
  assert.deepEqual(d, {
    warmNext: 'about $0.07 API-equivalent', coldNext: 'about $2.80 API-equivalent', freshStart: 'about $0.51 API-equivalent',
  });
  const haiku = modelProfile(profiles, 'claude-haiku-5-5');
  assert.equal(haiku.inputPricePerMTok, undefined);
  const h = costReport({ ...big, model: haiku, showDollars: true });
  assert.equal(h.dollars, undefined);
  assert.equal(h.ratios.coldNext.text, 'up to about 20×', 'ratios still shown without a price');
});

test('GML-S09: Sonnet 5.5 has its input price, $2, with its own date, and its other figures are as before', () => {
  const sonnet = modelProfile(profiles, 'claude-sonnet-5-5');
  assert.deepEqual(sonnet, {
    family: 'Sonnet 5.5', window: undefined, write: { '5m': 1.25, '1h': 2 }, read: 0.05, steps: [], inputPricePerMTok: 2, checkedOn: '2026-12-02', priceCheckedOn: '2026-12-26',
  });
  assert.equal(costReport({ ...big, model: sonnet }).dollars, undefined, 'still off by default');
  assert.equal(costReport({ ...big, model: sonnet, showDollars: true }).dollars.coldNext, 'about $1.40 API-equivalent');
});

test('price data older than 120 days carries "price data from <date>"', () => {
  assert.equal(costReport({ ...big, model: opus }).priceDataNote, undefined);
  const later = costReport({ ...big, model: opus, now: Date.parse('2027-05-01T00:00:00Z') });
  assert.equal(later.priceDataNote, 'price data from 2026-12-02');
});

test('every model value in the shipped profile has a source, and a date when it has a value', () => {
  const shipped = JSON.parse(readFileSync(new URL('../profiles.json', import.meta.url), 'utf8'));
  for (const m of shipped.models) {
    for (const key of ['windowTokens', 'inputPricePerMTok', 'cacheWriteMult', 'cacheReadMult', 'priceSteps']) {
      assert.equal(typeof m[key]?.source, 'string', `${m.family} ${key} source`);
      if (m[key].value !== null) assert.match(m[key].checkedOn ?? '', /^\d{4}-\d{2}-\d{2}$/, `${m.family} ${key} date`);
    }
  }
  const f = shipped.tools['claude-code'].fixedFirstRequestTokens;
  assert.equal(typeof f.source, 'string');
});

test('GML-S09: Opus 5.6 and Sonnet 5.6 have their own profiles, and the older ones are as before', () => {
  const looked = (family, inputPricePerMTok, day) => ({
    family, window: undefined, write: { '5m': 1.25, '1h': 2 }, read: 0.05, steps: [], inputPricePerMTok, checkedOn: day, priceCheckedOn: day,
  });
  const opus56 = looked('Opus 5.6', 4, '2026-12-26');
  assert.deepEqual(modelProfile(profiles, 'claude-opus-5-6'), opus56);
  assert.deepEqual(modelProfile(profiles, 'claude-opus-5-6-20261201'), opus56, 'a longer id matches the same entry');
  assert.deepEqual(modelProfile(profiles, 'claude-opus-5-6[1m]'), opus56);
  assert.deepEqual(modelProfile(profiles, 'claude-sonnet-5-6'), looked('Sonnet 5.6', 2, '2026-12-26'));
  assert.deepEqual(modelProfile(profiles, 'claude-opus-5-5'), looked('Opus 5.5', 4, '2026-12-02'));
  assert.equal(modelProfile(profiles, 'claude-opus-5-7'), undefined, 'a model no entry matches');
  assert.equal(modelProfile(profiles, 'x-claude-opus-5-6'), undefined, 'the pattern is anchored');
  assert.equal(costReport({ ...big, model: modelProfile(profiles, 'claude-opus-5-6') }).ratios.coldNext.text, 'up to about 40×');
});
