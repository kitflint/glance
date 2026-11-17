// GML-11: the MCP server's POSIX shutdown deadline. A blocking FIFO on fd 1 that nobody reads keeps a write in flight,
// so cleanup cannot finish; the deadline must end the process with exit code 1 (process.exit, not a signal).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants, mkdtempSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openBoard } from '../src/board.ts';

const entry = fileURLToPath(new URL('../src/mcp-main.ts', import.meta.url));
const skip = process.platform === 'win32' ? 'SKIP: POSIX shutdown deadline (process.exit branch) runs on Linux only' : false;

function seedLarge(root: string) {
  const writer = openBoard(root);
  try {
    const board = writer.initialize({ kind: 'blank', name: 'Large valid task' });
    assert(!('error' in board));
    const changed = writer.change({ boardId: board.snapshot.boardId, expectedVersion: board.version, operation: {
      type: 'task.add', fields: {
        title: 'Large valid task', description: '한'.repeat(16_000),
        criteria: Array.from({ length: 12 }, () => ({ requirement: '한'.repeat(1_500) })),
      } } });
    assert(!('error' in changed));
    return changed;
  } finally { writer.close(); }
}
const frame = (message: unknown) => JSON.stringify(message) + '\n';

test('P01 a stuck POSIX shutdown ends with exit code 1 inside the deadline', { skip, timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-mcp-posix-'));
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-mcp-posix-board-'));
  t.diagnostic('Retained fixtures: ' + dir + ' and ' + root);
  const saved = seedLarge(root);
  const fifo = join(dir, 'stdout.fifo');
  const stderrPath = join(dir, 'stderr.txt');
  execFileSync('mkfifo', ['-m', '600', fifo]);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  const writer = openSync(fifo, constants.O_WRONLY);
  const stderr = openSync(stderrPath, 'w');
  const child = spawn(process.execPath, [entry, '--root', root], { stdio: ['pipe', writer, stderr] });
  closeSync(writer);
  closeSync(stderr);
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }>((resolve) => {
    const started = performance.now();
    child.on('exit', (code, signal) => resolve({ code, signal, ms: performance.now() - started }));
  });
  try {
    child.stdin!.write(frame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'glance-posix-test', version: '0.2.0' } } }));
    child.stdin!.write(frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin!.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'glance_read_task', arguments: { id: saved.snapshot.tasks[0].id, expectedVersion: saved.version } } }));
    const result = await exit;
    t.diagnostic('exit ' + JSON.stringify(result));
    assert.deepEqual({ code: result.code, signal: result.signal }, { code: 1, signal: null });
    assert(result.ms < 10_000, 'the send stall (2 s) plus the shutdown deadline (2 s) bound the exit');
    assert.match(readFileSync(stderrPath, 'utf8'), /^KFG_MCP OUTPUT_STALL\n$/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    closeSync(reader);
  }
});
