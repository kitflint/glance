// The words on screen (contract sections 12 and 13). Cost and cache warmth come first; a fixed token line always says
// Rule of thumb; an unknown value is "No reading yet", never zero; the cold cost is re-caching, never a cache read.
import { cacheLine, cacheState } from './cache.mjs';
import { nextMessage } from './cost.mjs';
import { waitReasons } from './guard.mjs';
import { fill, noReading } from './limits.mjs';
import { isStale } from './record.mjs';
import { modelProfile } from './profiles.mjs';

const k = (tokens) => `${Math.round(tokens / 1000)}K`;
const ttlKey = (seconds) => (seconds === 3600 ? '1h' : seconds === 300 ? '5m' : undefined);

export function bar(fraction, cells = 5) {
  const on = Math.max(0, Math.min(cells, Math.round(fraction * cells)));
  return '▰'.repeat(on) + '▱'.repeat(cells - on);
}

const ageOf = (iso, now) => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
};

/** Everything both surfaces show for one record. */
export function present(record, { now = Date.now(), coolingMinutes = 10, profiles, sharedPrefix = null, sharedPrefixUsable = false } = {}) {
  const cache = cacheState(record.cache, now, coolingMinutes);
  const project = record.projectName ?? 'session';
  const usable = record.state !== noReading && record.tokens && record.limits?.compactAt;
  if (!usable) {
    let why = noReading;
    if (record.tokens && isStale(record) && record.cache?.lastRequestAt) why += ` (last reading ${ageOf(record.cache.lastRequestAt, now)} old)`;
    return { project, text: `${project}  ${why} · ${cacheLine(cache)}`, cache, known: false };
  }
  const model = profiles ? modelProfile(profiles, record.model) : undefined;
  const next = nextMessage({
    state: cache.state, context: record.tokens.context, recache: record.cache.recacheTokensIfCold,
    ttl: ttlKey(record.cache.ttlSeconds), model, sharedPrefix, sharedPrefixUsable,
  });
  const parts = [`${project}  ${k(record.tokens.context)} ${bar(fill(record.tokens.context, record.limits.compactAt))} ${record.state}`, cacheLine(cache)];
  if (next) parts.push(`next ${next.text}`);
  return { project, text: parts.join(' · '), cache, next, known: true };
}

/** The lines and where they come from, for the meter's detail line. */
export function linesText(record) {
  if (!record.lines) return '';
  const { handoverAt, overdueAt } = record.lines;
  const describe = (line) => {
    if (line.source === 'rule-of-thumb') return `${k(line.value)} (Rule of thumb)`;
    if (line.source === 'calculated') return `${k(line.value)} (calculated)`;
    const by = line.cappedBy === 'compactAt' ? "Claude Code's compaction point" : 'the overdue line';
    return line.asked ? `${k(line.asked)}, capped to ${k(line.value)} by ${by}` : `${k(line.value)}, from ${by}`;
  };
  return `hand over at ${describe(handoverAt)} · overdue at ${describe(overdueAt)}`;
}

/** Plan limits show only the windows the tool reports; a missing window is hidden, never 0% (rule 9). */
export function planText(record) {
  const parts = [];
  if (typeof record.planLimits?.fiveHourPct === 'number') parts.push(`5-hour ${record.planLimits.fiveHourPct}%`);
  if (typeof record.planLimits?.sevenDayPct === 'number') parts.push(`week ${record.planLimits.sevenDayPct}%`);
  return parts.join(' · ');
}

export const guardOffNote = (off) => (off.firstLine ? ' · guard off: the handover file does not start with "handover-id:"' : ' · guard off: handover path refused');

/** A request that waits at the end of a turn, and why (row 6). Only the four fixed reasons are ever shown. */
export function waitNote(guard) {
  return guard?.state === 'REQUESTED' && guard.blocks === 0 && waitReasons.includes(guard.waitReason) ? ` · handover asked: waiting, ${guard.waitReason}` : '';
}

const failReasons = new Set(['handover not verified', 'clear not confirmed', 'no new session linked', 'ended before the clear', 'cleared before a handover was verified']);

/**
 * The guard's part of the status line (GML-S07): the manual driver's instruction, or a failure from the fixed list.
 * Auto reads the same as Handover: the watcher often cannot type (Windows until the GML-08 fix, macOS, no watcher
 * running, a busy terminal), so the person is always told what to type; if the watcher types first, the line goes
 * sooner (branch review C1).
 *
 * `off` comes from sessionGuardOff: the handover path has switched the guard off. It replaces every other note, because
 * no hook acts for the project until it is put right (GML-S09 repair d). It carries no path and no file text.
 */
export function guardNote(guard, level, off) {
  if (off && (level === 'handover' || level === 'auto')) return guardOffNote(off);
  if (!guard) return '';
  if (guard.state === 'CLEAR_PENDING') return ' · handover saved: type /clear';
  if (guard.state === 'ENDED_PENDING') return ' · handover saved';
  if (guard.state === 'FAILED' && failReasons.has(guard.failedReason)) return ` · handover failed: ${guard.failedReason}`;
  if (guard.state === 'PAUSED') return ' · guard paused';
  return waitNote(guard);
}

/** The same words as one line for the person, which the Stop hook gives back when a handover is saved or has failed. */
export const handoverLine = (guard, level) => `SmartZone: ${guardNote(guard, level).replace(/^ · /, '')}`;
