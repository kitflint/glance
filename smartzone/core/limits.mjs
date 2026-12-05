// Limits, lines and state words (contract section 2). Every line carries its source: rule-of-thumb, calculated or
// capped, and a capped line names what capped it. Any unknown input gives known: false, and the guard then does nothing.
const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

export const noReading = 'No reading yet';

export function computeLimits({ modelWindow, autoCompactWindow, compactBuffer, handoverReserve = 30000, user = {}, projectHandoverAt }) {
  if (!isCount(modelWindow)) return { known: false, reason: 'model window unknown' };
  // A buffer of 0 is allowed for Codex, whose reported window is its usable window (GML-S13); Claude Code uses 33K.
  if (!isCount(autoCompactWindow) || !(isCount(compactBuffer) || compactBuffer === 0)) return { known: false, reason: 'compaction point unknown' };
  const effectiveLimit = Math.min(modelWindow, autoCompactWindow);
  const compactAt = effectiveLimit - compactBuffer;
  const room = compactAt - handoverReserve;
  const limits = { modelWindow, autoCompactWindow, compactBuffer, compactAt };
  if (room <= 50000) return { known: false, reason: 'window too small for a handover', limits };

  const userOverdue = isCount(user.overdueAt) ? user.overdueAt : undefined;
  const overdueAt = userOverdue !== undefined && userOverdue <= room
    ? { value: userOverdue, source: 'rule-of-thumb' }
    : { value: room, source: 'capped', cappedBy: 'compactAt', asked: userOverdue ?? null };

  let asked = isCount(user.handoverAt) ? user.handoverAt : Math.floor(0.6 * effectiveLimit);
  if (isCount(projectHandoverAt) && projectHandoverAt < asked) asked = projectHandoverAt; // a project may only lower it
  const cap = Math.floor(0.9 * overdueAt.value);
  const handoverAt = asked <= cap
    ? { value: asked, source: 'rule-of-thumb' }
    : { value: cap, source: 'capped', cappedBy: 'overdueAt', asked };

  return { known: true, limits, lines: { handoverAt, overdueAt } };
}

/** The state word for T. The most severe matching word wins; an unknown T is "No reading yet" and never triggers. */
export function stateWord(context, lines) {
  if (!lines || typeof context !== 'number' || !Number.isFinite(context)) return noReading;
  if (context >= lines.overdueAt.value) return 'Overdue';
  if (context >= lines.handoverAt.value) return 'Hand over';
  if (context >= (2 / 3) * lines.handoverAt.value) return 'Getting expensive';
  return 'Efficient';
}

/** Fill is T against the compaction point, never Claude Code's used_percentage (contract section 2). */
export const fill = (context, compactAt) => Math.max(0, Math.min(1, context / compactAt));
