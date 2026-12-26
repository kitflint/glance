// The Claude Code hook handler (GML-S06). One function for every hook event: it updates the session record through
// the core, works out the effective mode, runs the guard under the session lock and turns the guard's actions into
// the hook's output. Outside the core, so it may run git (one `git status --porcelain`, 1-second limit) for 10.5. It
// never types into a terminal: /clear, M8 and M9 belong to the watcher (GML-S07).
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ingest } from '../core/ingest.mjs';
import { readJsonPrivate } from '../core/atomic.mjs';
import { readProjectSettings, readUserSettings } from '../core/settings.mjs';
import { effectiveMode, needsVerification, usageEvent } from '../core/guard.mjs';
import {
  applyEvent, claim, flushOutbox, listGuards, readGuard, requestLive, withdrawOldClaims,
} from '../core/guard-store.mjs';
import { defaultHeadings, verifyHandover } from '../core/verify.mjs';
import { handoverPathFor } from '../core/handover-path.mjs';
import { validSessionId } from '../core/ids.mjs';
import { M1, M10, M11, M1Again, M2, M3, M4, M5, M6 } from '../core/messages.mjs';
import { handoverLine } from '../core/format.mjs';
import { coldHold, heldPeriodOf, recordHold } from '../core/cold.mjs';
import { loadProfiles } from '../core/profiles.mjs';

export const hookKinds = new Set([
  'Stop', 'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'PostCompact', 'StopFailure',
]);
const linkWindowMs = 120000;

/**
 * git status for 10.5, at most one second; undefined when git is missing or slow. It runs no command from the
 * project's git config (fsmonitor), does not rewrite the index (optional locks) and starts no git per submodule, whose
 * output pipe could outlive the time limit (R076 core 7a).
 */
export function gitStatusLines(root, { timeoutMs = 1000 } = {}) { // the limit is a test seam: a loaded test machine
  try {
    const out = execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain', '--ignore-submodules=all'], { cwd: root, timeout: timeoutMs, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/).filter(Boolean);
  } catch { return undefined; }
}

/**
 * Section 5: a process counts as interactive once any of its sessions ran the status line; SessionStart(clear) is
 * always interactive. Without a CLAUDE_PID only this session's own status line counts.
 */
function headless(folder, record, kind, input) {
  if (kind === 'SessionStart' && input.source === 'clear') return false;
  if (record.events?.statusLineAt) return false;
  const pid = record.process?.claudePid;
  if (!pid) return true;
  const sessions = join(folder, 'sessions');
  for (const name of sessionFiles(sessions)) {
    const r = readJsonPrivate(join(sessions, name));
    if (r?.process?.claudePid === pid && r.events?.statusLineAt) return false;
  }
  return true;
}

const sessionFiles = (dir) => {
  try { return readdirSync(dir).filter((n) => n.endsWith('.json') && validSessionId(n.slice(0, -5))); } catch { return []; }
};

/**
 * Handles one hook input. Returns the JSON object to print, a string to print as plain text (M6 only), or {} for no
 * output. `now` is an ISO time; `git` replaces the git call in tests. Errors are the caller's to swallow: a hook must
 * never fail a turn.
 */
export function handleHook(input, { env = process.env, now = new Date().toISOString(), git = gitStatusLines, platform = process.platform } = {}) {
  const kind = input?.hook_event_name;
  if (!hookKinds.has(kind)) return {};
  const result = ingest(kind, input, { env, now });
  if (!result.ok || result.skipped) return {};
  const { record, folder } = result;
  const sid = record.sessionId;
  const at = Date.parse(now);
  const user = readUserSettings(folder);
  const project = readProjectSettings(record.projectRoot);
  const mode = effectiveMode({
    level: user.level, tool: 'claude-code', headless: headless(folder, record, kind, input), projectMode: project.mode,
    autoAllowed: user.autoProjects.includes(record.projectRoot), driverVerified: false, platform, // drivers: GML-S07
  });
  if (mode === 'off') return {};
  const path = handoverPathFor(user, project, record.projectRoot);
  if (!path.ok) return {}; // a bad path turns the guard off for that project; every surface says why (core/handover-path.mjs)

  const live = requestLive(folder, sid, at);
  const known = record.state !== 'No reading yet' && record.tokens;
  const ctx = {
    mode, tokens: known ? record.tokens.context : null,
    handoverAt: record.lines?.handoverAt?.value, overdueAt: record.lines?.overdueAt?.value,
    noteAtLine: user.noteAtHandoverLine, requestLive: live, requestAt: live ? readJsonPrivate(join(folder, 'requests', `${sid}.json`), 1024)?.at : undefined, newId: () => randomBytes(16).toString('hex'),
  };
  const out = { block: undefined, context: [], text: undefined };
  const requiredHeadings = project.requiredHeadings ?? defaultHeadings;

  const perform = (sessionId, actions, handoverId) => {
    for (const a of actions) {
      if (a.kind === 'block' && a.message === 'M1') out.block = (a.again ? M1Again : M1)({ tokens: a.tokens, handoverAt: a.handoverAt, path: path.rel, id: a.id, requiredHeadings });
      else if (a.kind === 'block' && a.message === 'M2') out.block = M2({ path: path.rel, check: a.check, missing: a.missing, id: handoverId, requiredHeadings });
      else if (a.kind === 'inject' && a.message === 'M3') out.context.push(M3({ path: path.rel, id: a.id }));
      else if (a.kind === 'inject' && a.message === 'M4') out.context.push(M4({ path: path.rel, oldSessionId: a.oldSessionId }));
      else if (a.kind === 'addContext' && a.message === 'M5') out.context.push(M5());
      else if (a.kind === 'addContext' && a.message === 'M10') out.context.push(M10());
      else if (a.kind === 'addContext' && a.message === 'M11') out.context.push(M11());
      // M6 goes out only with the person's setting preCompactNote, off by default: no live session has confirmed it yet.
      // Claude Code uses a PreCompact hook's plain stdout as instructions for the summary (its hooks page, 26 December 2026).
      else if (a.kind === 'addInstruction' && a.message === 'M6' && user.preCompactNote) out.text = M6({ path: path.rel });
      // show: the strip and the status line read the guard file, and at a Stop the person gets one line (below).
      // typeClear, typeM8: the watcher only. The claim, request and ended-record side effects are done by applyEvent
      // itself (GML-S18).
    }
  };
  const apply = (sessionId, event, extra = {}) => {
    const r = applyEvent(folder, sessionId, event, { ...ctx, ...extra });
    if (r.ok) perform(sessionId, r.actions, r.guard.handoverId);
    return r;
  };

  apply(sid, { type: 'tick', at }); // time rows for this session's own guard
  const limit = usageEvent(record.planLimits, at); // row 24: pause until the reset time
  if (limit) apply(sid, limit);

  // 10.7: link a new session after /clear to the one cleared within 120 s by the same Claude Code process and folder.
  if (kind === 'SessionStart' && input.source === 'clear') {
    withdrawOldClaims(folder, at);
    for (const g of listGuards(folder)) if (g.state === 'CLEARED' && at - g.clearedAt >= linkWindowMs) apply(g.sessionId, { type: 'tick', at }); // row 26
    const pid = record.process?.claudePid;
    const candidates = !pid ? [] : listGuards(folder).filter((g) => {
      if (g.state !== 'CLEARED' || g.sessionId === sid || !(at - g.clearedAt <= linkWindowMs && at >= g.clearedAt)) return false;
      const old = readJsonPrivate(join(folder, 'sessions', `${g.sessionId}.json`));
      return old?.process?.claudePid === pid && old.projectRoot === record.projectRoot;
    });
    if (candidates.length === 1) {
      const old = candidates[0];
      // A claim the old session's killed run saved but did not write is written first (R078 review).
      flushOutbox(folder, old.sessionId);
      const claimOk = !old.unverified && claim(folder, old.handoverId);
      apply(old.sessionId, { type: 'linkedStart', at, newSessionId: sid, claimOk });
    }
  }

  // Events from the new session also reach the old session's resumed guard (rows 16 and 17).
  if (kind === 'Stop' || kind === 'UserPromptSubmit') {
    for (const g of listGuards(folder)) if (g.state === 'RESUMED' && g.newSessionId === sid) apply(g.sessionId, { type: kind, at, sessionId: sid, stopHookActive: input.stop_hook_active === true });
  }

  const event = { type: kind, at, sessionId: sid };
  if (kind === 'Stop') Object.assign(event, { stopHookActive: input.stop_hook_active === true, backgroundTasks: input.background_tasks, sessionCrons: input.session_crons });
  if (kind === 'SessionStart') event.source = input.source;
  if (kind === 'SessionEnd') event.reason = input.reason;
  const guard = readGuard(folder, sid);
  let verification;
  if (guard && needsVerification(guard, event)) {
    verification = verifyHandover({
      folder, projectRoot: record.projectRoot, handoverPath: path.rel, handoverId: guard.handoverId, requestedAt: guard.requestedAt,
      minBytes: project.minHandoverBytes ?? 400, requiredHeadings, stop: event, gitStatus: git,
    });
  }
  const own = apply(sid, event, { verification });
  // At the Stop that verified the handover, or found it failed for good, the person gets one line (GML-S09, R394 choice A):
  // the status line was drawn too early to say it. Claude Code's hooks page does not say that it shows this for a Stop.
  const told = kind === 'Stop' && own.ok && own.actions.some((a) => a.kind === 'writeClaim' || a.kind === 'show');

  // 10.6: hold the first prompt of a cold period once, in a project the person listed, unless M1 or M2 already applies.
  if (kind === 'UserPromptSubmit' && !out.block) {
    const hold = coldHold({ record, user, mode, guard, // as it was before this prompt moved it on
       profiles: loadProfiles(folder), path: path.rel, heldPeriod: heldPeriodOf(folder, sid), now: at });
    if (hold.hold) { recordHold(folder, sid, hold.period, at); out.block = hold.message; }
  }

  if (out.block) return { decision: 'block', reason: out.block };
  if (out.text && kind === 'PreCompact') return out.text;
  if (out.context.length && (kind === 'SessionStart' || kind === 'PostToolUse')) {
    return { hookSpecificOutput: { hookEventName: kind, additionalContext: out.context.join('\n\n') } };
  }
  return told ? { systemMessage: handoverLine(own.guard, user.level) } : {};
}
