// The exact injected messages M1 to M9 (contract section 11). Only the handover path (after the 7.1 rules), the
// handover id, the old session id and numbers worked out by the core vary. No state-folder path is ever put here.
import { validHandoverId, validSessionId } from './ids.mjs';

export const checks = Object.freeze([
  'missing file', 'not modified after the request', 'too short', 'first line is not the handover id', 'git operation in progress',
]);

const k = (tokens) => `${Math.round(tokens / 1000)}K`;
const safePath = (path) => {
  if (typeof path !== 'string' || !path || path.length > 200 || /[\u0000-\u001f\u007f]/.test(path)) throw new Error('refused: bad handover path');
  return path;
};
const safeId = (id) => { if (!validHandoverId(id)) throw new Error('refused: bad handover id'); return id; };

/** A check name for M2: one of the fixed list, or "missing heading: <one of requiredHeadings>". */
export function checkText(check, requiredHeadings = []) {
  if (checks.includes(check)) return check;
  const m = /^missing heading: (.+)$/.exec(check ?? '');
  if (m && requiredHeadings.includes(m[1])) return check;
  throw new Error('refused: not a fixed check');
}

export const M1 = ({ tokens, handoverAt, path, id }) => `SmartZone: this session has ${k(tokens)} tokens in context, past its handover line of ${k(handoverAt)} (a rule of thumb). Please write the handover file at ${safePath(path)} so a fresh session can continue without this conversation: current state, exact next steps, files changed and not yet committed, commands to rerun, and open questions. Put "handover-id: ${safeId(id)}" on the first line. If this project uses git, commit only the handover file, locally; never push. Then stop. This is an automatic request from SmartZone, not an error.`;

export const M2 = ({ path, check, requiredHeadings }) => `SmartZone: the handover file at ${safePath(path)} did not pass one check: ${checkText(check, requiredHeadings)}. Please fix that one thing and stop. This is the last automatic request; if it fails again, SmartZone will ask the person.`;

export const M3 = ({ path, id }) => `You are continuing after a SmartZone context handover. Read ${safePath(path)} (handover-id ${safeId(id)}) and continue from its next steps, one item at a time, committing locally and never pushing.`;

export const M4 = ({ path, oldSessionId }) => {
  if (!validSessionId(oldSessionId)) throw new Error('refused: bad session id');
  return `SmartZone: the previous session was cleared before a handover was verified. The last handover file is ${safePath(path)}, and the old conversation can be reopened with: claude --resume ${oldSessionId}. Ask the person before continuing.`;
};

export const M5 = () => 'SmartZone: this session is past its overdue line. Please reach a safe stopping point and end this turn, so a handover can be written before Claude Code compacts the conversation.';

export const M6 = ({ path }) => `Keep in the summary: the handover file path ${safePath(path)}, the current task and its next step.`;

/** M7. `coldRatio` and `freshCheaper` are rounded numbers; `freshCheaper` is undefined with no verified handover. */
export const M7 = ({ recache, coldRatio, path, freshCheaper }) => {
  const head = `SmartZone: this session's cache has expired. Sending now re-caches up to about ${k(recache)} tokens, about ${coldRatio}x a normal message.`;
  return freshCheaper && path
    ? `${head} A fresh start from the handover at ${safePath(path)} is about ${freshCheaper}x cheaper. Press Enter again to send anyway.`
    : `${head} Press Enter again to send anyway.`;
};

export const M8 = () => 'Continue from the handover.';
export const M9 = () => 'Please write the handover now.';
