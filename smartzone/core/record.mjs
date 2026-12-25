// Session records, schema version 1 (contract section 4): building, deriving the lines and state, and the life of a
// record. A record holds no prompt, reply, tool or summary text. Three additive fields, `events`, `cache.coldReason`
// and `cache.exactFrom`, carry what the stale rule, the cache resets and the exact countdown need between separate
// hook processes (S03 design, open point 4).
import { computeLimits, noReading, stateWord } from './limits.mjs';
import { cacheState } from './cache.mjs';

export const writer = 'smartzone-core/0.1.0';
const minute = 60000;

/**
 * The folder name only, for Windows or POSIX paths alike: the only place name shown on screen. Control, bidi and
 * invisible format characters become "?", so a folder name cannot send terminal escapes or disguise itself, and it is
 * cut to 80 characters (R078 review).
 */
export const nameOf = (root) => {
  const name = root.split(/[\\/]/).filter(Boolean).pop();
  return name === undefined ? null : [...name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?')].slice(0, 80).join('');
};

export function newRecord({ sessionId, projectRoot, transcriptPath, now }) {
  return {
    schema: 1, writer, tool: 'claude-code', toolVersion: null, sessionId,
    projectName: projectRoot ? nameOf(projectRoot) : null, projectRoot: projectRoot ?? null,
    transcriptPath: transcriptPath ?? null, model: null, headless: null,
    reading: { known: false, source: null, reason: 'no reply yet', at: null },
    tokens: null, limits: null, lines: null, state: noReading,
    cache: { kind: 'none', ttlSeconds: null, lastRequestAt: null, expiresAt: null, warmReported: null, recacheTokensIfCold: null, coldReason: null, exactFrom: null },
    planLimits: { sevenDayPct: null, sevenDayResetsAt: null, fiveHourPct: null, fiveHourResetsAt: null },
    process: { claudePid: null, claudeStartedAt: null, claudePidSeenAt: null }, terminal: { driver: null, id: null },
    events: { lastPromptAt: null, lastStopAt: null, compactedAt: null, fastMode: null },
    updatedAt: now, ended: null,
  };
}

const time = (iso) => (iso ? Date.parse(iso) : NaN);

/**
 * Stale (contract 3.3, as read in the S03 design, open point 3): a turn finished, its Stop arriving after the
 * prompt, and no reading newer than that prompt was captured. A reply line in the session log written at or after the
 * prompt is this turn's own reading, even when ingest.mjs takes it for the status line's last request and leaves
 * cache.lastRequestAt at that older time, as it does in a short turn (GML-S09 finding c).
 */
export function isStale(record) {
  const prompt = time(record.events?.lastPromptAt), stop = time(record.events?.lastStopAt);
  if (record.reading?.known === true && record.reading.source === 'log' && time(record.reading.at) >= prompt) return false;
  const requested = time(record.cache?.lastRequestAt ?? record.reading?.at);
  return record.tokens != null && stop > prompt && requested < prompt;
}

/** Works out limits, lines and the state word from the record, the profiles and the person's settings. */
export function derive(record, { modelProfile, claudeCode, user, projectHandoverAt, modelWindow }) {
  const window = modelWindow ?? record.limits?.modelWindow ?? modelProfile?.window;
  const result = computeLimits({
    modelWindow: window, autoCompactWindow: claudeCode.autoCompactWindow, compactBuffer: claudeCode.compactBuffer,
    handoverReserve: claudeCode.handoverReserve, user: user.lines, projectHandoverAt,
  });
  record.limits = result.limits ?? (window ? { modelWindow: window, autoCompactWindow: null, compactBuffer: null, compactAt: null } : null);
  record.lines = result.known ? result.lines : null;
  // `tokens` holds the raw reading; ingest sets it to null whenever there is no current reading.
  if (record.tokens) {
    const note = result.known && record.toolVersion && !claudeCode.testedVersions.includes(record.toolVersion)
      ? `compaction point last checked on ${claudeCode.testedVersions.join(', ')}` : null;
    record.reading = { ...record.reading, known: result.known, reason: result.known ? note : result.reason };
  }
  const usable = record.tokens && result.known && !isStale(record);
  record.state = usable ? stateWord(record.tokens.context, record.lines) : noReading;
  return record;
}

/** Quiet after 30 minutes without an update; hidden after 24 hours; removable 7 days after it ended. */
export function lifeOf(record, now = Date.now()) {
  const idle = now - time(record.updatedAt);
  return {
    quiet: !record.ended && idle >= 30 * minute,
    hidden: idle >= 24 * 60 * minute,
    removable: !!record.ended && now - time(record.ended.at) >= 7 * 24 * 60 * minute,
  };
}

/** The view the status line and the meter show, computed from a record and the clock. */
export function viewOf(record, now = Date.now(), coolingMinutes = 10) {
  return {
    record, cache: cacheState(record.cache, now, coolingMinutes), stale: isStale(record),
    ...lifeOf(record, now),
  };
}
