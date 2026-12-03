// Cache states for Claude Code (contract section 8). The state is never stored: it is worked out from the record and
// the clock each time. SmartZone never sends a message to keep a cache warm (decision C4).
export const ttlSecondsOf = (ttl) => (ttl === '1h' ? 3600 : ttl === '5m' ? 300 : undefined);

/** Returns { state, minutesLeft?, reason? }. state is Warm, Cooling, Cold or "not reported". */
export function cacheState(cache, now = Date.now(), coolingMinutes = 10) {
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
  return 'Cache: not reported';
}
