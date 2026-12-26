// The exact injected messages M1 to M11 (contract section 11). Only the handover path (after the 7.1 rules), the
// handover id, the required headings (validated in settings.mjs), the old session id and numbers worked out by the core
// vary. No state-folder path is ever put here.
import { validHandoverId, validSessionId } from './ids.mjs';
import { headingOk } from './settings.mjs';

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

/** The required headings as M1 lists them. Every one must pass the project-file rule, or the message is refused. */
export function headingsText(requiredHeadings) {
  if (!Array.isArray(requiredHeadings) || !requiredHeadings.length || !requiredHeadings.every(headingOk)) throw new Error('refused: bad required headings');
  return requiredHeadings.join(', ');
}

/** Missing headings as M2 lists them: only headings from the validated required list. */
export function missingText(missing, requiredHeadings) {
  headingsText(requiredHeadings);
  if (!missing.every((h) => requiredHeadings.includes(h))) throw new Error('refused: not a required heading');
  return missing.join('; ');
}

/**
 * M1. Under the line only the person can have asked (`now` or the strip's button), so the first words say that and do
 * not call the session past its line (GML-S09, handover 2). The rest of the request is the same in both forms.
 */
export const M1 = ({ tokens, handoverAt, path, id, requiredHeadings }) => `${tokens < handoverAt
  ? `SmartZone: the person has asked for a handover. This session has ${k(tokens)} tokens in context; its handover line is ${k(handoverAt)} (a rule of thumb).`
  : `SmartZone: this session has ${k(tokens)} tokens in context, past its handover line of ${k(handoverAt)} (a rule of thumb).`} Please write the handover file at ${safePath(path)} so a fresh session can continue without this conversation: current state, exact next steps, files changed and not yet committed, commands to rerun, and open questions. Use these headings, each on its own line starting with "#": ${headingsText(requiredHeadings)}. Put "handover-id: ${safeId(id)}" on the first line. Keep that first line whenever you change this file later; without it SmartZone's guard switches off for this project. If this project uses git, commit only the handover file, locally; never push. Then stop. This is an automatic request from SmartZone, not an error.`;

const lastRequest = 'This is the last automatic request; if it fails again, SmartZone will ask the person.';

/** M1 once more, in place of M2, when nothing was written since M1: the session may never have seen it (GML-S09, R363). */
export const M1Again = (fields) => `${M1(fields)} ${lastRequest}`;

/**
 * M2. With two or more headings missing it names them all: there is only one correction, so one name is not enough. It
 * also carries the handover id and the headings, because the session may never have seen M1 (GML-S09, R363).
 */
export const M2 = ({ path, check, missing, id, requiredHeadings }) => `SmartZone: the handover file at ${safePath(path)} did not pass${Array.isArray(missing) && missing.length > 1
  ? `: missing headings: ${missingText(missing, requiredHeadings)}. Please fix this and stop.`
  : ` one check: ${checkText(check, requiredHeadings)}. Please fix that one thing and stop.`} The file needs "handover-id: ${safeId(id)}" on its first line and these headings, each on its own line starting with "#": ${headingsText(requiredHeadings)}. ${lastRequest}`;

export const M3 = ({ path, id }) => `You are continuing after a SmartZone context handover. Read ${safePath(path)} (handover-id ${safeId(id)}) and continue from its next steps, one item at a time, committing locally and never pushing. Keep the first line of that file as it is whenever you edit it.`;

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

/** M10: the person has asked for a handover and the session is past its line, but its turn goes on (GML-S09 finding b). */
export const M10 = () => 'SmartZone: the person has asked for a handover, and this session is past its handover line. Please finish the step you are in, leave the files in a safe state, and end this turn without starting the next step. SmartZone will then ask for the handover file. This is an automatic note from SmartZone, not an error.';

/** M11: past the handover line inside a turn and nobody has asked; only with noteAtHandoverLine on (GML-S09, R394 part 2). */
export const M11 = () => 'SmartZone: this session is past its handover line. Finish the step you are in, leave the files in a safe state and end this turn. Tell the person that a handover is due.';
