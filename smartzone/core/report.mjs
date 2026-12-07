// The weekly report (GML-S15): cold restarts and the cost of re-reading above the handover line, counted in normal
// messages (contract 9.2 weights). Claude Code session logs are opened read-only and read line by line; only times,
// models, usage numbers and folder names are kept, never prompt or reply text. Nothing is written beside a log and
// nothing is uploaded. Shareable output (--share, --json) has no project names or paths.
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { readingFromLine, synthetic } from './log-reader.mjs';
import { computeLimits } from './limits.mjs';
import { stepMultiplier, roundRatio } from './cost.mjs';
import { claudeCodeProfile, modelProfile } from './profiles.mjs';
import { nameOf } from './record.mjs';

const day = 24 * 3600000;
const ttlMs = { '1h': 3600000, '5m': 300000 };

export function claudeLogsFolder(env = process.env) {
  const home = typeof env.CLAUDE_CONFIG_DIR === 'string' && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(homedir(), '.claude');
  return join(home, 'projects');
}

/** Session logs changed since `since`, one folder level down (projects/<encoded folder>/<session>.jsonl). */
export function listLogs(folder, since) {
  const out = [];
  let dirs;
  try { dirs = readdirSync(folder, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let files;
    try { files = readdirSync(join(folder, d.name), { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const path = join(folder, d.name, f.name);
      try { if (statSync(path).mtimeMs >= since) out.push(path); } catch { /* gone */ }
    }
  }
  return out;
}

/** The main-chain requests of one log, once per message id, oldest first. Numbers and a folder name only. */
export async function requestsOf(path, since) {
  const byId = new Map();
  let folder;
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const text of lines) {
    if (!text.includes('"assistant"')) continue;
    let line;
    try { line = JSON.parse(text); } catch { continue; }
    if (line?.type !== 'assistant' || line.isSidechain === true || !line.message?.usage) continue;
    if (synthetic(line)) continue; // an error or interrupt line is not a request (R078 review)
    const r = readingFromLine(line);
    if (!r.known || Date.parse(r.at) < since) continue;
    if (!folder && typeof line.cwd === 'string' && isAbsolute(line.cwd)) folder = nameOf(line.cwd);
    const key = typeof line.message.id === 'string' ? line.message.id : `${r.at}:${byId.size}`;
    byId.set(key, { at: Date.parse(r.at), ttl: r.ttl, model: r.model, ...r.tokens });
  }
  return { folder: folder ?? 'session', requests: [...byId.values()].sort((a, b) => a.at - b.at) };
}

/** Works out one session's cold restarts and its re-reading above the handover line. */
export function analyseSession(requests, { profiles, user = {} }) {
  const cc = claudeCodeProfile(profiles);
  const out = { requests: requests.length, cold: 0, coldExtra: 0, above: 0, aboveExtra: 0, unknownModel: false, assumedWindow: false };
  let lastTtl;
  for (let i = 0; i < requests.length; i += 1) {
    const q = requests[i];
    const model = modelProfile(profiles, q.model);
    const write = model?.write?.[q.ttl ?? lastTtl ?? '5m'];
    const priced = model && typeof write === 'number' && typeof model.read === 'number';
    if (!priced) out.unknownModel = true;
    const m = model ? stepMultiplier(model.steps, q.context) : 1;
    const prev = requests[i - 1];
    const gap = prev ? q.at - prev.at : 0;
    const life = ttlMs[prev?.ttl ?? lastTtl ?? '5m'];
    if (prev && gap > life && q.cacheWrite >= 0.5 * q.context) {
      out.cold += 1;
      if (priced && q.context > 0) {
        const actual = (write * q.cacheWrite + model.read * q.cacheRead + q.input) * m;
        const warm = model.read * q.context * m;
        out.coldExtra += (actual - warm) / warm;
      }
    }
    if (q.ttl) lastTtl = q.ttl;
    const window = model?.window;
    if (!window) out.assumedWindow = true;
    const limits = computeLimits({ modelWindow: window ?? cc.autoCompactWindow, autoCompactWindow: cc.autoCompactWindow, compactBuffer: cc.compactBuffer, handoverReserve: cc.handoverReserve, user: user.lines });
    const line = limits.known ? limits.lines.handoverAt.value : undefined;
    if (line && q.context > line) {
      out.above += 1;
      if (priced) out.aboveExtra += (q.context - line) / line; // r·(T − line) over a normal message at the line, r·line
    }
  }
  return out;
}

/** The report over the last `days` days. Never reads anything but the logs folder it is given. */
export async function weeklyReport({ logsFolder, profiles, user = {}, now = Date.now(), days = 7 }) {
  const since = now - days * day;
  const projects = new Map();
  const total = { sessions: 0, requests: 0, cold: 0, coldExtra: 0, above: 0, aboveExtra: 0, unknownModel: false, assumedWindow: false };
  for (const path of listLogs(logsFolder, since)) {
    const { folder, requests } = await requestsOf(path, since);
    if (!requests.length) continue;
    const s = analyseSession(requests, { profiles, user });
    const p = projects.get(folder) ?? { sessions: 0, cold: 0, coldExtra: 0, above: 0, aboveExtra: 0 };
    projects.set(folder, { sessions: p.sessions + 1, cold: p.cold + s.cold, coldExtra: p.coldExtra + s.coldExtra, above: p.above + s.above, aboveExtra: p.aboveExtra + s.aboveExtra });
    total.sessions += 1;
    for (const k of ['requests', 'cold', 'coldExtra', 'above', 'aboveExtra']) total[k] += s[k];
    total.unknownModel ||= s.unknownModel;
    total.assumedWindow ||= s.assumedWindow;
  }
  return { days, total, projects: [...projects].map(([name, v]) => ({ name, ...v })).sort((a, b) => (b.coldExtra + b.aboveExtra) - (a.coldExtra + a.aboveExtra)) };
}

const messages = (n) => {
  const r = Math.round(n);
  return `about ${r} normal message${r === 1 ? '' : 's'}`;
};

/** Text for the terminal. With `share`, totals only: no project names or paths. */
export function reportText(report, { share = false } = {}) {
  const t = report.total;
  const lines = [`SmartZone report, last ${report.days} days: ${t.sessions} Claude Code session${t.sessions === 1 ? '' : 's'}, ${t.requests} replies.`];
  if (!t.sessions) return lines.concat('No session logs in that time.').join('\n');
  lines.push(`Cold restarts: ${t.cold}${t.cold ? `, costing ${messages(t.coldExtra)} extra (each counted against the same message sent warm)` : ''}.`);
  lines.push(`Replies above the handover line: ${t.above}${t.above ? `; re-reading above the line cost ${messages(t.aboveExtra)} (a normal message at the line)` : ''}.`);
  if (t.cold && t.coldExtra > 0) lines.push(`The average cold restart cost ${roundRatio(1 + t.coldExtra / t.cold)} a normal message.`);
  if (t.unknownModel) lines.push('Some replies used a model with no profile: they are counted, but not costed.');
  if (t.assumedWindow) lines.push('Where the model window is not in the profiles, the handover line assumes the 400K auto-compact window.');
  lines.push('Codex sessions are not included: their logs give no cache-write figure, so a cold restart cannot be measured.');
  if (!share) for (const p of report.projects) lines.push(`  ${p.name}: ${p.sessions} session${p.sessions === 1 ? '' : 's'}, ${p.cold} cold, ${messages(p.coldExtra + p.aboveExtra)} extra`);
  return lines.join('\n');
}

/** Shareable JSON: totals only, rounded, no names or paths. */
export function reportJson(report) {
  const t = report.total;
  return { days: report.days, sessions: t.sessions, replies: t.requests, coldRestarts: t.cold, coldExtraMessages: Math.round(t.coldExtra), repliesAboveLine: t.above, aboveLineExtraMessages: Math.round(t.aboveExtra), unknownModel: t.unknownModel, assumedWindow: t.assumedWindow };
}
