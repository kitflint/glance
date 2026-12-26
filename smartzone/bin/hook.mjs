#!/usr/bin/env node
// SmartZone's one hook command for Claude Code (GML-S06). It reads the hook input as UTF-8 bytes (at most 1 MB),
// handles it and prints at most one JSON object, or M6 as plain text. It always exits 0 and never uses exit code 2, so
// a SmartZone fault can never block a turn; a 1.8-second guard ends it inside two seconds. Those two
// seconds are SmartZone's own aim; the limit our installer sets is 15 seconds for four hooks and 5 for the others
// (hooks/install.mjs).
import { handleHook } from '../hooks/handle.mjs';

const limit = 1024 * 1024;
const guard = setTimeout(() => process.exit(0), 1800);
guard.unref();

const chunks = [];
let size = 0;
process.stdin.on('data', (chunk) => { size += chunk.length; if (size <= limit) chunks.push(chunk); });
process.stdin.on('error', () => process.exit(0));
process.stdin.on('end', () => {
  try {
    if (size > limit) process.exit(0);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const output = handleHook(JSON.parse(text));
    if (typeof output === 'string') process.stdout.write(output);
    else if (output && Object.keys(output).length) process.stdout.write(JSON.stringify(output) + '\n');
  } catch {
    // A hook must never fail a turn: no output, exit 0.
  }
  process.exit(0);
});
