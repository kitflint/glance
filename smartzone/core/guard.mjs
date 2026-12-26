// The guard core: the handover state machine of contract section 10. It is pure: no clock, timers, terminal or file
// access. Each event carries its own time `at` (ms); the caller does all input and output, carries out the returned
// actions, and writes the new guard under the session lock (guard-store.mjs). Mode `off` changes nothing.

export const states = Object.freeze([
  'ARMED', 'REQUESTED', 'VERIFIED', 'CLEAR_PENDING', 'CLEAR_SENT', 'CLEARED', 'RESUMED', 'DONE', 'PAUSED', 'FAILED', 'ENDED_PENDING',
]);

const minute = 60000;
const clearConfirmMs = 60000;          // row 13
const linkWaitMs = 120000;             // row 26
const stallMs = 3 * minute;            // row 17
const freshMs = 15 * minute;           // 10.4 item 5
const endedPendingMs = 24 * 60 * minute; // row 27
/** Row 6: why a request waits at the end of a turn. Exactly these words reach the journal and the screens. */
export const waitReasons = Object.freeze([
  'no token count yet', 'Claude Code did not report its background lists', 'background work is running', 'scheduled items are set',
]);
/** Row 8: with these two checks nothing was written since the request, so the whole request is sent once more. */
const nothingWritten = new Set(['missing file', 'not modified after the request']);
const typing = new Set(['block', 'typeClear', 'typeM8', 'typeM9']);

/** Section 5: the effective mode for one session at one hook call. Unknown levels are treated as Read. */
export function effectiveMode({ level, tool = 'claude-code', headless = false, projectMode, autoAllowed = false, driverVerified = false, platform = process.platform, f1Fixed = false }) {
  if (level !== 'handover' && level !== 'auto') return 'off';
  if (tool === 'codex' || headless || projectMode === 'off') return 'off';
  if (level === 'auto' && autoAllowed && projectMode !== 'ask' && driverVerified && !(platform === 'win32' && !f1Fixed)) return 'auto';
  return 'ask';
}

/**
 * Row 24: the usage-limit event for a session's plan readings, or undefined. Sent only when a reported window is at
 * 100% and every window at 100% has a known reset time still ahead, so the pause always ends by itself; without a
 * reset time the watcher still refuses to type (10.4 item 5), and nothing is paused (GML-S11 review m7).
 */
export function usageEvent(planLimits, at) {
  const limit = usageLimitEvent(planLimits, at);
  if (limit) return limit;
  // The limit has lifted: some window has a reading and every reading is below 100% (second review m3).
  const p = planLimits ?? {};
  const pcts = [p.sevenDayPct, p.fiveHourPct].filter((x) => typeof x === 'number');
  return pcts.length && pcts.every((x) => x < 100) ? { type: 'usageOk', at } : undefined;
}

export function usageLimitEvent(planLimits, at) {
  const p = planLimits ?? {};
  const full = [[p.sevenDayPct, p.sevenDayResetsAt], [p.fiveHourPct, p.fiveHourResetsAt]].filter(([pct]) => typeof pct === 'number' && pct >= 100);
  if (!full.length) return undefined;
  const resets = full.map(([, iso]) => (typeof iso === 'string' ? Date.parse(iso) : NaN));
  if (resets.some((r) => !Number.isFinite(r) || r <= at)) return undefined;
  return { type: 'usageLimit', at, resetAt: Math.max(...resets) };
}

export function newGuard(sessionId) {
  return {
    schema: 1, sessionId, state: 'ARMED', rev: 0,
    handoverId: null, requestedAt: null, verifiedAt: null, clearSentAt: null, clearedAt: null, endedAt: null,
    lastTurnAt: null, blocks: 0, m5Sent: false, m8SentAt: null, m8StallShown: false, clearTypedFor: null,
    claudePid: null, newSessionId: null, newSessionTurnAt: null, unverified: false, failedReason: null,
    pausedFrom: null, pauseUntil: null, pauseReason: null, skipped: false, lastStopFailureAt: null,
    askedAt: null, m10For: null, // the person's request under way (its own time), and the last request M10 was sent for
    lineNoted: false, // M5, M10 or M11 has gone out since the last compaction, so M11 does not
  };
}

function resetHandover(g) {
  Object.assign(g, {
    handoverId: null, requestedAt: null, verifiedAt: null, clearSentAt: null, clearedAt: null, endedAt: null, blocks: 0,
    m8SentAt: null, m8StallShown: false, newSessionId: null, newSessionTurnAt: null, unverified: false, failedReason: null,
    askedAt: null, // m10For stays: it names one request by its time, so a later request is noted again
  });
  delete g.waitReason; // a later request names its reason again
}

/** True when the caller must run the 10.5 check before calling transition with this Stop (rows 7 to 9). */
export function needsVerification(guard, event) {
  return event?.type === 'Stop' && guard.state === 'REQUESTED' && guard.blocks >= 1;
}

const emptyList = (v) => Array.isArray(v) && v.length === 0;

/**
 * Row 6: the reason M1 cannot be sent at this Stop, or undefined when it can. The first that holds, in the order of
 * waitReasons. A missing list is never read as empty (R170 A8). "no token count yet" holds when this turn has given no
 * reading by the Stop: neither a status line for a request made since the prompt, nor a reply line in the session log
 * written since the prompt. A turn that used no tool usually has only the log line, and isStale (record.mjs) counts it
 * as this turn's reading. The two lists come only from Claude Code's Stop input: whether they are missing or filled in
 * such a turn cannot be told from this code.
 */
function waitReasonOf(event, tokens) {
  if (typeof tokens !== 'number') return waitReasons[0];
  if (!Array.isArray(event.backgroundTasks) || !Array.isArray(event.sessionCrons)) return waitReasons[1];
  if (!emptyList(event.backgroundTasks)) return waitReasons[2];
  return emptyList(event.sessionCrons) ? undefined : waitReasons[3];
}

/**
 * The person's own request (its time) that the session has not been told of yet, or undefined: a live request file while
 * ARMED, or one already taken up that waits under row 6. An automatic ask at the line (row 2) is not one.
 */
function openRequest(g, ctx) {
  const live = ctx.requestLive && typeof ctx.requestAt === 'number' ? ctx.requestAt : undefined;
  if (g.state === 'ARMED') return live;
  return g.state === 'REQUESTED' && g.blocks === 0 ? g.askedAt ?? live : undefined;
}

const before = (a, b) => (a ?? -Infinity) < (b ?? -Infinity);

/**
 * ctx: { mode: 'off'|'ask'|'auto', tokens, handoverAt, overdueAt, requestLive, requestAt, noteAtLine, newId(), verification }.
 * `requestAt` is the live request's own time (ms). `noteAtLine` is the person's setting noteAtHandoverLine (row 29).
 * `verification` is { ok } or { ok: false, check, missing? } or { wait: true } and is needed only when needsVerification().
 * Returns { guard, actions, journal } with a new guard object; the input is never changed.
 */
export function transition(guard, event, ctx = {}) {
  const g = structuredClone(guard);
  const actions = [];
  const journal = [];
  const at = event.at;
  if (ctx.mode !== 'ask' && ctx.mode !== 'auto') return { guard: g, actions, journal };

  const go = (to, trigger) => {
    if (to !== g.state) journal.push({ at, from: g.state, to, trigger, handoverId: g.handoverId });
    g.state = to;
  };
  const fail = (reason) => {
    go('FAILED', reason);
    g.failedReason = reason;
    actions.push({ kind: 'show', text: reason });
  };
  const withdraw = () => { if (g.handoverId) actions.push({ kind: 'withdrawClaim', id: g.handoverId }); };

  // Pauses: a person's pause or a usage limit at 100% (row 24). Nothing is asked for or typed while paused.
  if (g.state === 'PAUSED') {
    const restore = () => {
      const to = g.pausedFrom === 'FAILED' || !g.pausedFrom ? 'ARMED' : g.pausedFrom;
      if (g.pausedFrom === 'FAILED') resetHandover(g);
      go(to, 'pause ended');
      g.pausedFrom = null; g.pauseUntil = null; g.pauseReason = null;
    };
    if (event.type === 'resume') {
      // The person can end any pause. Ending a usage-limit pause early holds off a new one until its reset (m3).
      const until = g.pauseReason === 'usage limit' && g.pauseUntil && at < g.pauseUntil ? g.pauseUntil : null;
      restore();
      if (until) g.limitOverriddenUntil = until;
    } else if (event.type === 'usageOk') { if (g.pauseReason === 'usage limit') restore(); }
    else if (event.type === 'tick' && g.pauseUntil && at >= g.pauseUntil) restore();
    // A person's pause during a usage-limit pause becomes theirs: no end time, only they resume it (second review M1).
    else if (event.type === 'pause') { g.pauseReason = 'person'; g.pauseUntil = null; }
    // A usage limit never sets an end time on a pause the person made: only they resume it (GML-S11 m7).
    else if (event.type === 'usageLimit') { if (g.pauseReason !== 'person') g.pauseUntil = Math.max(g.pauseUntil ?? 0, event.resetAt ?? 0) || null; }
    else if (!['Stop', 'watcher', 'PostToolUse', 'pause', 'resume', 'skip', 'tick'].includes(event.type)
      || (event.type === 'tick' && g.pausedFrom !== 'RESUMED')) {
      // Session facts still move the remembered state; any typing or block is dropped.
      const inner = transition({ ...g, state: g.pausedFrom }, event, ctx);
      const pausedFrom = inner.guard.state;
      Object.assign(g, inner.guard, { state: 'PAUSED', pausedFrom });
      actions.push(...inner.actions.filter((a) => !typing.has(a.kind)));
      journal.push(...inner.journal.map((j) => ({ ...j, whilePaused: true })));
    }
    return { guard: g, actions, journal };
  }

  switch (event.type) {
    case 'pause':
    case 'usageLimit': {
      // A usage limit pauses only a guard with no handover under way: pausing one would break the link across /clear
      // and M8, and a FAILED guard must wait for the person (second review M2, m4). The watcher still types nothing.
      if (event.type === 'usageLimit' && (g.state !== 'ARMED' || (g.limitOverriddenUntil && at < g.limitOverriddenUntil))) break;
      const from = g.state;
      go('PAUSED', event.type === 'pause' ? 'person paused' : 'usage limit');
      g.pausedFrom = from;
      g.pauseReason = event.type === 'pause' ? 'person' : 'usage limit';
      g.pauseUntil = event.type === 'usageLimit' ? event.resetAt ?? null : null;
      break;
    }
    case 'usageOk':
      if (g.limitOverriddenUntil) g.limitOverriddenUntil = null;
      break;
    case 'resume':
      if (g.state === 'FAILED') { resetHandover(g); go('ARMED', 'person resumed'); }
      break;
    case 'skip':
      if (['ARMED', 'REQUESTED', 'VERIFIED', 'CLEAR_PENDING', 'ENDED_PENDING'].includes(g.state)) {
        if (['VERIFIED', 'CLEAR_PENDING', 'ENDED_PENDING'].includes(g.state)) withdraw();
        go('ARMED', 'person skipped');
        resetHandover(g);
        g.skipped = true;
        actions.push({ kind: 'consumeRequest' });
      }
      break;

    case 'Stop': {
      if (g.state === 'RESUMED' && event.sessionId && event.sessionId === g.newSessionId) { // row 16
        go('DONE', 'new session finished a turn');
        actions.push({ kind: 'markOldEnded', sessionId: g.sessionId });
        break;
      }
      if (g.state === 'ARMED') {
        if (event.stopHookActive) break; // row 1
        if (ctx.requestLive) { go('REQUESTED', 'request file'); g.askedAt = ctx.requestAt ?? null; actions.push({ kind: 'consumeRequest' }); } // row 4
        else if (ctx.mode === 'auto' && typeof ctx.tokens === 'number' && ctx.tokens >= ctx.handoverAt && !g.skipped) go('REQUESTED', 'handover line'); // row 2
        else break; // row 3: in ask, no block on its own
      }
      if (g.state === 'REQUESTED' && g.blocks === 0) {
        if (event.stopHookActive) break; // row 1
        const reason = waitReasonOf(event, ctx.tokens);
        if (reason) { // row 6: wait, and say why: one journal line until the reason changes (GML-S09 repair c)
          if (g.waitReason !== reason) journal.push({ at, from: 'REQUESTED', to: 'REQUESTED', trigger: `waiting: ${reason}`, handoverId: g.handoverId });
          g.waitReason = reason;
          break;
        }
        delete g.waitReason;
        g.handoverId = ctx.newId(); // row 5
        g.requestedAt = at;
        g.blocks = 1;
        journal.push({ at, from: 'REQUESTED', to: 'REQUESTED', trigger: 'M1 sent', handoverId: g.handoverId });
        actions.push({ kind: 'block', message: 'M1', id: g.handoverId, tokens: ctx.tokens, handoverAt: ctx.handoverAt });
        break;
      }
      if (g.state === 'REQUESTED' && g.blocks >= 1) {
        const v = ctx.verification;
        if (!v) throw new Error('verification result needed for this Stop');
        if (v.wait) break;
        if (v.ok) { // row 7
          g.verifiedAt = at;
          go('VERIFIED', 'handover verified');
          go('CLEAR_PENDING', 'claim written');
          actions.push({ kind: 'writeClaim', id: g.handoverId });
        } else if (g.blocks === 1) { // row 8
          g.blocks = 2;
          const again = nothingWritten.has(v.check) && typeof ctx.tokens === 'number' && typeof ctx.handoverAt === 'number';
          journal.push({ at, from: 'REQUESTED', to: 'REQUESTED', trigger: again ? 'M1 sent again' : 'M2 sent', handoverId: g.handoverId });
          actions.push(again
            ? { kind: 'block', message: 'M1', again, id: g.handoverId, tokens: ctx.tokens, handoverAt: ctx.handoverAt }
            : { kind: 'block', message: 'M2', check: v.check, ...(v.missing ? { missing: v.missing } : {}) });
        } else fail('handover not verified'); // row 9
      }
      break;
    }

    case 'UserPromptSubmit':
      if (g.state === 'RESUMED' && event.sessionId && event.sessionId === g.newSessionId) { g.newSessionTurnAt = at; break; }
      g.lastTurnAt = at;
      if (['VERIFIED', 'CLEAR_PENDING', 'ENDED_PENDING'].includes(g.state)) { // row 10
        withdraw();
        go('ARMED', 'new turn after verification');
        resetHandover(g);
      }
      break;

    case 'watcher': // row 11; the caller has checked every 10.4 condition
      if (g.state === 'CLEAR_PENDING' && ctx.mode === 'auto' && event.conditionsHold === true
        && before(g.lastTurnAt, g.verifiedAt) && at - g.verifiedAt < freshMs && g.clearTypedFor !== g.handoverId) {
        g.clearSentAt = at;
        g.clearTypedFor = g.handoverId;
        go('CLEAR_SENT', 'watcher typed /clear');
        actions.push({ kind: 'typeClear', id: g.handoverId });
      }
      break;

    case 'SessionEnd':
      if (event.reason === 'clear') {
        if (g.state === 'CLEAR_PENDING' || g.state === 'CLEAR_SENT') { g.clearedAt = at; go('CLEARED', 'cleared'); } // row 12
        else if (g.state === 'REQUESTED' || (g.state === 'ARMED' && ctx.requestLive)) { // row 15
          g.clearedAt = at; g.unverified = true; go('CLEARED', 'cleared before verification');
        }
      } else if (event.reason === 'prompt_input_exit' || event.reason === 'other') {
        if (g.state === 'CLEAR_PENDING' || g.state === 'CLEAR_SENT') { g.endedAt = at; go('ENDED_PENDING', 'Claude Code exited before the clear'); } // row 18
      }
      break;

    case 'linkedStart': // SessionStart(clear) in the new session linked under 10.7
      if (g.state !== 'CLEARED') break;
      if (g.unverified) {
        g.newSessionId = event.newSessionId;
        actions.push({ kind: 'inject', message: 'M4', sessionId: event.newSessionId, oldSessionId: g.sessionId });
        fail('cleared before a handover was verified');
      } else if (event.claimOk === true && before(g.lastTurnAt, g.verifiedAt)) { // row 14
        g.newSessionId = event.newSessionId;
        go('RESUMED', 'new session claimed the handover');
        actions.push({ kind: 'inject', message: 'M3', sessionId: event.newSessionId, id: g.handoverId });
      }
      break;

    case 'SessionStart':
      g.skipped = false;
      if (['ARMED', 'REQUESTED', 'FAILED'].includes(g.state) && (event.source === 'resume' || event.source === 'startup')) { // row 19
        go('ARMED', `session ${event.source}`);
        resetHandover(g);
      } else if (['DONE', 'RESUMED'].includes(g.state) && (event.source === 'resume' || event.source === 'startup')) {
        // Row 19, widened by the owner on 8 December 2026 as Fable 5.2 recommended: going back to the old chat after a
        // handover re-arms its guard, so it can be offered a handover again. The new session already holds the claim,
        // so nothing is withdrawn; from RESUMED the pending resume line (M8) is dropped with newSessionId. Nothing is
        // typed: a new handover still has to be asked for and verified.
        go('ARMED', `old session ${event.source}`);
        resetHandover(g);
      } else if (['VERIFIED', 'CLEAR_PENDING', 'ENDED_PENDING'].includes(g.state) && event.source === 'resume') { // row 20
        if (before(g.lastTurnAt, g.verifiedAt)) { g.endedAt = null; go('CLEAR_PENDING', 'session resumed'); }
        else { withdraw(); go('ARMED', 'session resumed after a new turn'); resetHandover(g); }
      }
      break;

    case 'PreCompact': actions.push({ kind: 'addInstruction', message: 'M6' }); break; // row 21
    case 'PostCompact': // row 22
      g.m5Sent = false; // the session starts small again, so M5 may come once more (row 25)
      g.lineNoted = false; // and M11 (row 29)
      if (g.state === 'REQUESTED') { go('ARMED', 'compacted'); resetHandover(g); }
      break;
    case 'StopFailure': g.lastStopFailureAt = at; break; // row 23
    case 'PostToolUse': { // rows 25, 28 and 29: at most one note at a tool call, M5 first; none ever blocks
      const asked = openRequest(g, ctx);
      const past = (line) => typeof ctx.tokens === 'number' && typeof line === 'number' && ctx.tokens >= line;
      if (past(ctx.overdueAt) && !g.m5Sent) {
        g.m5Sent = true;
        g.lineNoted = true;
        if (asked !== undefined) g.m10For = asked; // M5 already asks for the end of the turn
        actions.push({ kind: 'addContext', message: 'M5' });
      } else if (asked !== undefined && g.m10For !== asked && past(ctx.handoverAt)) {
        g.m10For = asked;
        g.lineNoted = true;
        journal.push({ at, from: g.state, to: g.state, trigger: 'M10 sent', handoverId: g.handoverId });
        actions.push({ kind: 'addContext', message: 'M10' });
      } else if (ctx.noteAtLine === true && g.state === 'ARMED' && asked === undefined && !g.lineNoted && !g.skipped && past(ctx.handoverAt) && !past(ctx.overdueAt)) {
        g.lineNoted = true; // row 29: nobody has asked. After M1 or a saved handover it would be wrong, so only ARMED; after a skip the person has said no
        journal.push({ at, from: g.state, to: g.state, trigger: 'M11 sent', handoverId: g.handoverId });
        actions.push({ kind: 'addContext', message: 'M11' });
      }
      break;
    }

    case 'tick':
      if (g.state === 'CLEAR_SENT' && at - g.clearSentAt >= clearConfirmMs) fail('clear not confirmed'); // row 13
      else if (g.state === 'CLEARED' && at - g.clearedAt >= linkWaitMs) { // row 26
        if (!g.unverified) withdraw();
        fail('no new session linked');
        actions.push({ kind: 'show', text: 'Handover saved', id: g.handoverId });
      } else if (g.state === 'ENDED_PENDING' && at - g.endedAt >= endedPendingMs) fail('ended before the clear'); // row 27
      else if (g.state === 'RESUMED' && ctx.mode === 'auto' && g.newSessionTurnAt === null) { // row 17
        const since = at - g.clearedAt;
        if (!g.m8SentAt && since >= stallMs && since < freshMs) {
          g.m8SentAt = at;
          actions.push({ kind: 'typeM8', sessionId: g.newSessionId });
        } else if (g.m8SentAt && at - g.m8SentAt >= stallMs && !g.m8StallShown) {
          g.m8StallShown = true;
          actions.push({ kind: 'show', text: 'resume stalled' });
        }
      }
      break;
    default: break;
  }
  return { guard: g, actions, journal };
}

/**
 * The second trigger (10.3): a large session whose cache is Cooling, and whose cold cost is at least twice a fresh
 * start, gets an offer. It is always an offer: M9 is never typed while decision C3 is open.
 */
export function leavingSoon({ tokens, largeSessionTokens = 100000, cacheState, costs }) {
  const cold = costs?.weighted?.coldNext, fresh = costs?.weighted?.freshStart;
  const offer = typeof tokens === 'number' && tokens >= largeSessionTokens && cacheState === 'Cooling'
    && typeof cold === 'number' && typeof fresh === 'number' && cold >= 2 * fresh;
  return offer ? { offer: true, typeM9: false, text: `about 1× now, ${costs.ratios.coldNext.text} once cold` } : { offer: false, typeM9: false };
}
