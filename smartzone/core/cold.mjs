// GML-S16: the cache words for Codex, the leaving-soon offer for the status line, and the cold-resume hold (contract
// sections 8, 10.3 and 10.6). Every decision here is pure; the hook writes the one hold file. SmartZone never sends a
// message to keep a cache warm (decision C4): it only offers, warns and, where the person listed the project, holds once.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonPrivate, writeJsonAtomic } from './atomic.mjs';
import { cacheState } from './cache.mjs';
import { costReport, roundRatio } from './cost.mjs';
import { leavingSoon } from './guard.mjs';
import { M7 } from './messages.mjs';
import { claudeCodeProfile, modelProfile } from './profiles.mjs';

const hour = 3600000;
const ttlKey = (seconds) => (seconds === 3600 ? '1h' : seconds === 300 ? '5m' : undefined);

/** Codex has no exact lifetime: bands measured on the owner's test machine on 2 December 2026 (contract section 8, Q2). No clock. */
export function codexCacheWord(lastEventAt, now = Date.now()) {
  const at = Date.parse(lastEventAt ?? '');
  if (!Number.isFinite(at)) return 'Cache: not reported';
  const idle = now - at;
  return idle < hour ? 'Likely warm' : idle <= 4 * hour ? 'May be cold' : 'Likely cold';
}

/** A handover that was verified and not followed by another turn. */
export function verifiedHandover(guard) {
  return !!guard && ['CLEAR_PENDING', 'VERIFIED', 'ENDED_PENDING'].includes(guard.state)
    && typeof guard.verifiedAt === 'number' && (guard.lastTurnAt ?? -Infinity) < guard.verifiedAt;
}

/** The costs for one record, or undefined when the reading or the model is unknown. */
export function costsOf(record, { profiles, now = Date.now(), showDollars = false } = {}) {
  const tokens = record?.tokens?.context;
  if (record?.state === 'No reading yet' || typeof tokens !== 'number') return undefined;
  const c = costReport({
    context: tokens, recache: record.cache?.recacheTokensIfCold, ttl: ttlKey(record.cache?.ttlSeconds) ?? '5m',
    model: profiles ? modelProfile(profiles, record.model) : undefined, fixed: profiles ? claudeCodeProfile(profiles).fixed : undefined, showDollars, now,
  });
  return c.ratios ? c : undefined;
}

/** The status line's offer while a large session's cache is Cooling (10.3). Always an offer; '' otherwise. */
export function leavingSoonNote(record, { profiles, user, now = Date.now() } = {}) {
  const cache = cacheState(record?.cache, now, user?.coolingMinutes ?? 10);
  if (cache.state !== 'Cooling' || record?.ended) return '';
  const offer = leavingSoon({ tokens: record.tokens?.context, largeSessionTokens: user?.largeSessionTokens, cacheState: cache.state, costs: costsOf(record, { profiles, now }) });
  return offer.offer ? ` · Leaving soon: hand over now, ${offer.text}` : '';
}

/**
 * The cold-resume hold (10.6). Returns { hold: true, message, period } for the first prompt of a cold period in a
 * listed project, else { hold: false, why }. `heldPeriod` is the period already held for this session, if any.
 */
export function coldHold({ record, user, mode, guard, profiles, path, heldPeriod, now = Date.now() }) {
  if (mode === 'off') return { hold: false, why: 'guard off' };
  if (!record?.projectRoot || !(user?.holdColdResume ?? []).includes(record.projectRoot)) return { hold: false, why: 'project not listed' };
  const cache = cacheState(record.cache, now, user.coolingMinutes ?? 10);
  if (cache.state !== 'Cold') return { hold: false, why: 'not cold' };
  const tokens = record.tokens?.context;
  if (typeof tokens !== 'number' || tokens < (user.largeSessionTokens ?? 100000)) return { hold: false, why: 'not large' };
  const costs = costsOf(record, { profiles, now });
  if (!costs) return { hold: false, why: 'costs unknown' };
  const period = record.cache.expiresAt ?? record.cache.lastRequestAt ?? 'unknown';
  if (heldPeriod === period) return { hold: false, why: 'already held for this cold period' };
  const fresh = verifiedHandover(guard) && costs.freshAgainstCold.ratio >= 1 ? roundRatio(costs.freshAgainstCold.ratio).replace('×', '') : undefined;
  return {
    hold: true, period,
    message: M7({ recache: costs.tokens.rewrittenIfCold, coldRatio: roundRatio(costs.ratios.coldNext.ratio).replace('×', ''), path, freshCheaper: fresh }),
  };
}

/** The period last held for a session, from holds/<id>.json. */
export function heldPeriodOf(folder, sessionId) {
  return readJsonPrivate(join(folder, 'holds', `${sessionId}.json`))?.period;
}

export function recordHold(folder, sessionId, period, at) {
  const dir = join(folder, 'holds');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(dir, `${sessionId}.json`, { schema: 1, sessionId, period, heldAt: at });
}
