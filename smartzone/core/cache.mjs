// Cache states for Claude Code (contract section 8). The state is never stored: it is worked out from the record and
// the clock each time. SmartZone never sends a message to keep a cache warm (decision C4).
export const ttlSecondsOf = (ttl) => (ttl === '1h' ? 3600 : ttl === '5m' ? 300 : undefined);

const hour = 3600000;
/** Codex has no exact lifetime: bands measured on the owner's test machine on 2 December 2026 (contract section 8, Q2). No clock. */
export function codexCacheWord(lastEventAt, now = Date.now()) {
  const at = Date.parse(lastEventAt ?? '');
  if (!Number.isFinite(at)) return 'Cache: not reported';
  const idle = now - at;
  return idle < hour ? 'Likely warm' : idle <= 4 * hour ? 'May be cold' : 'Likely cold';
}

/**
 * Returns { state, minutesLeft?, reason? }. state is Warm, Cooling, Cold or "not reported" for an exact cache, and
 * Likely warm, May be cold or Likely cold for an estimate (Codex).
 */
export function cacheState(cache, now = Date.now(), coolingMinutes = 10) {
  if (cache?.kind === 'estimate') {
    const word = codexCacheWord(cache.lastRequestAt, now);
    return word === 'Cache: not reported' ? { state: 'not reported' } : { state: word };
  }
  if (!cache || cache.kind !== 'exact' || !cache.expiresAt) return { state: 'not reported' };
  if (cache.coldReason) return { state: 'Cold', reason: cache.coldReason };
  const left = Date.parse(cache.expiresAt) - now;
  if (!(left > 0)) return { state: 'Cold', reason: 'the cache lifetime has passed' };
  const minutesLeft = Math.ceil(left / 60000);
  return { state: minutesLeft > coolingMinutes ? 'Warm' : 'Cooling', minutesLeft };
}

/** The words for the status line and the meter. A minute clock appears only for an exact countdown. */
export function cacheLine(result) {
  if (result.state === 'Warm' || result.state === 'Cooling') return `${result.state}: ${result.minutesLeft} min left`;
  if (result.state === 'Cold') return 'Cold';
  if (['Likely warm', 'May be cold', 'Likely cold'].includes(result.state)) return result.state;
  return 'Cache: not reported';
}
