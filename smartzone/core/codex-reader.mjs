// The Codex reader (GML-S13, contract 3.2, 6.2 and 6.4; decision N2: reader only). Rollout files are opened read-only
// and read from the end, at most the last 4 MB on a first read and then from a remembered offset; nothing is written
// beside them. Only numbers, the model name, the session id, the working folder and the CLI version are taken: no
// prompt, reply, tool or instruction text ever reaches a record. An unknown shape is "No reading yet".
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { readJsonPrivate, writeJsonAtomic } from './atomic.mjs';
import { ensureStateFolder } from './state-folder.mjs';
import { derive, nameOf, newRecord } from './record.mjs';
import { claudeCodeProfile, loadProfiles } from './profiles.mjs';
import { readUserSettings } from './settings.mjs';
import { noReading } from './limits.mjs';

// codex-offsets.json holds one entry for each of up to 100 rollouts, about 220 bytes each: more than a session record's
// 16 KB limit at about 74 rollouts, so it has its own (branch review core 6).
const offsetsLimitBytes = 256 * 1024;

export const tailLimitBytes = 4 * 1024 * 1024;
const firstLineLimit = 1024 * 1024;
const day = 24 * 3600000;
const rolloutName = /^rollout-[0-9T:.-]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const modelName = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** `$CODEX_HOME/sessions`, or `~/.codex/sessions`. */
export function codexSessionsFolder(env = process.env) {
  const home = typeof env.CODEX_HOME === 'string' && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(homedir(), '.codex');
  return join(home, 'sessions');
}

/** Uncompressed rollouts changed in the last 24 hours, at most four folders deep (YYYY/MM/DD). */
export function findRollouts(folder, now = Date.now()) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(path, depth + 1);
      else if (e.isFile()) {
        const m = rolloutName.exec(e.name); // .jsonl.zst archives never match
        if (!m) continue;
        let st;
        try { st = statSync(path); } catch { continue; }
        if (now - st.mtimeMs < day) found.push({ path, sessionId: m[1], size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(folder, 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function readRange(fd, start, end) {
  const buffer = Buffer.alloc(Math.max(0, end - start));
  let read = 0;
  while (read < buffer.length) {
    const n = readSync(fd, buffer, read, buffer.length - read, start + read);
    if (n === 0) break;
    read += n;
  }
  return buffer.subarray(0, read);
}

/**
 * Reads the new complete lines of a rollout. `previous` is { offset, size } from codex-offsets.json. Returns
 * { lines, offset, size, first } where `first` is the session_meta facts when the file was read from its start.
 */
export function readRollout(path, previous) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY);
    const size = fstatSync(fd).size;
    const resume = previous && isCount(previous.offset) && previous.offset <= size && size - previous.offset <= tailLimitBytes;
    const start = resume ? previous.offset : Math.max(0, size - tailLimitBytes);
    const bytes = readRange(fd, start, size);
    const lastNewline = bytes.lastIndexOf(0x0a);
    const complete = lastNewline < 0 ? Buffer.alloc(0) : bytes.subarray(0, lastNewline + 1);
    let text = complete.toString('utf8');
    if (start > 0 && !resume) text = text.slice(text.indexOf('\n') + 1); // the first line of a tail may be partial
    const lines = text.split('\n').filter(Boolean);
    let first;
    if (!previous) {
      const head = readRange(fd, 0, Math.min(size, firstLineLimit));
      const end = head.indexOf(0x0a);
      if (end > 0) first = metaOf(head.subarray(0, end).toString('utf8'));
    }
    return { ok: true, lines, offset: start + complete.length, size, first };
  } catch {
    return { ok: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Only the id, folder and CLI version from the session_meta line; everything else is dropped here. */
function metaOf(line) {
  try {
    const j = JSON.parse(line);
    if (j?.type !== 'session_meta') return undefined;
    const p = j.payload ?? {};
    return {
      id: typeof p.id === 'string' ? p.id : undefined,
      cwd: typeof p.cwd === 'string' && isAbsolute(p.cwd) ? p.cwd : undefined,
      version: typeof p.cli_version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(p.cli_version) ? p.cli_version : undefined,
    };
  } catch { return undefined; }
}

/** The newest usable token_count, and the newest model name, from complete lines. Numbers and names only. */
export function readingFromLines(lines) {
  let reading, model, unknownShape = false;
  for (let i = lines.length - 1; i >= 0 && !(reading && model); i -= 1) {
    let j;
    try { j = JSON.parse(lines[i]); } catch { continue; }
    if (!model && j?.type === 'turn_context' && typeof j.payload?.model === 'string' && modelName.test(j.payload.model)) model = j.payload.model;
    if (reading || j?.type !== 'event_msg' || j.payload?.type !== 'token_count') continue;
    const info = j.payload.info;
    if (info == null) continue; // Codex writes token_count with no info before the first reply
    const last = info.last_token_usage;
    const at = typeof j.timestamp === 'string' && !Number.isNaN(Date.parse(j.timestamp)) ? new Date(j.timestamp).toISOString() : undefined;
    if (!last || !isCount(last.input_tokens) || !isCount(last.cached_input_tokens) || !isCount(info.model_context_window) || !(info.model_context_window > 0) || !at) {
      unknownShape = true;
      break; // the newest event is unreadable: never fall back to an older figure
    }
    reading = { at, context: last.input_tokens, cacheRead: last.cached_input_tokens, input: Math.max(0, last.input_tokens - last.cached_input_tokens), modelWindow: info.model_context_window };
  }
  if (unknownShape) return { known: false, reason: 'unknown Codex log format', model };
  return reading ? { known: true, ...reading, model } : { known: false, reason: 'no token count in the new lines', model };
}

const realOrSame = (path) => { try { return realpathSync.native(path); } catch { return path; } };

/** Applies one rollout's new lines to its record. Exported for tests. */
export function applyCodex(record, { reading, first, now, profiles, user }) {
  record.tool = 'codex';
  record.cache.kind = 'estimate';
  if (first?.cwd && !record.projectRoot) { record.projectRoot = realOrSame(first.cwd); record.projectName = nameOf(record.projectRoot); }
  if (first?.version) record.toolVersion = first.version;
  // A model change forgets the stored window, so the first model's window is not used for the new one (A10 rule).
  if (record.model && reading.model && record.model !== reading.model) record.limits = null;
  if (reading.model) record.model = reading.model;
  if (reading.known) {
    record.tokens = { context: reading.context, cacheRead: reading.cacheRead, cacheWrite: null, input: reading.input };
    record.reading = { known: true, source: 'codex-log', reason: null, at: reading.at };
    record.cache.lastRequestAt = reading.at;
  } else if (reading.reason !== 'no token count in the new lines') {
    record.tokens = null;
    record.reading = { known: false, source: 'codex-log', reason: reading.reason, at: null };
  }
  const window = reading.modelWindow ?? record.limits?.modelWindow;
  const reserve = claudeCodeProfile(profiles).handoverReserve;
  derive(record, {
    modelProfile: undefined, user, projectHandoverAt: undefined, modelWindow: window,
    // Codex's reported window is its usable window; its own compaction point is not measured (S13 design).
    claudeCode: { autoCompactWindow: window, compactBuffer: 0, handoverReserve: reserve, testedVersions: [record.toolVersion] },
  });
  if (record.tokens && record.reading.known) record.reading.reason = "Codex's compaction point is not measured; the lines use its reported window";
  record.updatedAt = now;
  return record;
}

/**
 * Reads every recent Codex rollout into session records. Called by the CLI and the watch loop only; Glance and the
 * tests never call it against the real Codex folder.
 */
export function readCodex({ env = process.env, codexFolder = codexSessionsFolder(env), now = Date.now() } = {}) {
  const folder = ensureStateFolder(env);
  if (!folder.ok) return { ok: false, message: folder.message };
  const nowIso = new Date(now).toISOString();
  const offsetsFile = join(folder.path, 'codex-offsets.json');
  const stored = readJsonPrivate(offsetsFile, offsetsLimitBytes);
  const offsets = stored?.schema === 1 && stored.files && typeof stored.files === 'object' ? stored.files : {};
  const profiles = loadProfiles(folder.path);
  const user = readUserSettings(folder.path);
  const next = {};
  const seen = [];
  for (const file of findRollouts(codexFolder, now).slice(0, 100)) {
    const previous = offsets[file.path];
    if (previous && previous.size === file.size && previous.offset <= file.size) { next[file.path] = previous; continue; }
    const r = readRollout(file.path, previous && previous.size <= file.size ? previous : undefined);
    if (!r.ok) continue;
    const name = `${file.sessionId}.json`;
    const existing = readJsonPrivate(join(folder.path, 'sessions', name));
    const record = existing?.schema === 1 && existing.tool === 'codex' ? existing : newRecord({ sessionId: file.sessionId, transcriptPath: file.path, now: nowIso });
    let reading = readingFromLines(r.lines);
    const mismatch = previous?.mismatch === true || (!!r.first?.id && r.first.id !== file.sessionId);
    if (mismatch) reading = { known: false, reason: 'the session id in the log does not match its file name' };
    applyCodex(record, { reading, first: r.first, now: nowIso, profiles, user });
    if (!record.tokens) record.state = noReading;
    writeJsonAtomic(join(folder.path, 'sessions'), name, record);
    next[file.path] = { offset: r.offset, size: r.size, sessionId: file.sessionId, ...(mismatch ? { mismatch: true } : {}) };
    seen.push(file.sessionId);
  }
  writeJsonAtomic(folder.path, 'codex-offsets.json', { schema: 1, files: next }, { limit: offsetsLimitBytes });
  return { ok: true, read: seen };
}
