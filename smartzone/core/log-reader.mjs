// Claude Code session-log reading (contract 3.1.1 and 6.4). The log is opened read-only and read from the end: a
// 256 KB tail first, widened up to the last 4 MB when no main-chain reply is found. Nothing is written beside it, and
// no prompt or reply text is kept: only the usage numbers, the lifetime and the line's time.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

export const tailLimitBytes = 4 * 1024 * 1024;
const firstTailBytes = 256 * 1024;

const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function readTail(path, bytes) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY);
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    let text = buffer.subarray(0, read).toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // the first line may be partial
    return { text, whole: start === 0 };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Reads one parsed line's usage into a reading, or returns why it is unknown. */
export function readingFromLine(line) {
  const usage = line.message?.usage;
  const at = typeof line.timestamp === 'string' && !Number.isNaN(Date.parse(line.timestamp)) ? new Date(line.timestamp).toISOString() : undefined;
  const input = usage.input_tokens, write = usage.cache_creation_input_tokens, cacheRead = usage.cache_read_input_tokens;
  if (![input, write, cacheRead].every(isCount) || !at) return { known: false, reason: 'unknown usage format', at };
  const created = usage.cache_creation ?? {};
  const ttl = isCount(created.ephemeral_1h_input_tokens) && created.ephemeral_1h_input_tokens > 0 ? '1h'
    : isCount(created.ephemeral_5m_input_tokens) && created.ephemeral_5m_input_tokens > 0 ? '5m' : undefined;
  return {
    known: true, source: 'log', at,
    tokens: { context: input + write + cacheRead, cacheRead, cacheWrite: write, input },
    ttl, model: typeof line.message?.model === 'string' ? line.message.model : undefined,
  };
}

/**
 * A line Claude Code writes itself after an API error or an interrupt: model `<synthetic>`, or no tokens at all. It is
 * not a reading, so the search goes on to the reply before it (R078 review; unknown is never zero).
 */
export function synthetic(line) {
  const u = line.message.usage;
  return line.message.model === '<synthetic>'
    || (u.input_tokens === 0 && u.cache_creation_input_tokens === 0 && u.cache_read_input_tokens === 0);
}

/**
 * The newest main-chain reading in the log: the last `assistant` line that is not a sidechain and has usage. A compact
 * boundary after it means there is no current reading (3.3). Returns undefined when the log cannot be read at all.
 */
export function readLog(path, { limit = tailLimitBytes } = {}) {
  for (const bytes of [Math.min(firstTailBytes, limit), limit]) {
    const tail = readTail(path, bytes);
    if (!tail) return undefined;
    const lines = tail.text.split('\n');
    for (let n = lines.length - 1; n >= 0; n -= 1) {
      if (!lines[n].trim()) continue;
      let line;
      try { line = JSON.parse(lines[n]); } catch { continue; }
      if (!line || typeof line !== 'object') continue;
      if (line.type === 'system' && line.subtype === 'compact_boundary') {
        const at = typeof line.timestamp === 'string' && Number.isFinite(Date.parse(line.timestamp)) ? new Date(line.timestamp).toISOString() : undefined;
        return { known: false, reason: 'compacted', at };
      }
      if (line.type === 'assistant' && line.isSidechain !== true && line.message?.usage && !synthetic(line)) return readingFromLine(line);
    }
    if (tail.whole) break;
  }
  return { known: false, reason: 'no reply yet' };
}
