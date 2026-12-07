// GML-U09: the connection helper prints the exact Claude Code line and Claude Desktop JSON, with real paths, and writes
// nothing.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setupText } from '../src/mcp-setup.ts';

const helper = fileURLToPath(new URL('../src/mcp-setup.ts', import.meta.url));
const mcpMain = fileURLToPath(new URL('../src/mcp-main.ts', import.meta.url));

test('Windows: the exact Claude Code line and Desktop JSON, read-only by default', () => {
  const r = setupText({ execPath: 'C:\\Tools\\node\\node.exe', script: 'D:\\Apps\\glance\\src\\mcp-main.ts', root: 'D:/Boards/My Project', allowWrites: false, windows: true });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.claudeCode, 'claude mcp add glance -- "C:\\Tools\\node\\node.exe" "D:\\Apps\\glance\\src\\mcp-main.ts" --root "D:/Boards/My Project"');
  assert.deepEqual(JSON.parse(r.desktopJson), { mcpServers: { glance: {
    command: 'C:\\Tools\\node\\node.exe', args: ['D:\\Apps\\glance\\src\\mcp-main.ts', '--root', 'D:/Boards/My Project'],
  } } });
});

test('POSIX: single quotes with quote escaping, and --allow-writes as the final argument', () => {
  const r = setupText({ execPath: '/usr/local/bin/node', script: "/home/o'neil/glance/src/mcp-main.ts", root: '/home/o\'neil/boards/app', allowWrites: true, windows: false });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.claudeCode, "claude mcp add glance -- '/usr/local/bin/node' '/home/o'\\''neil/glance/src/mcp-main.ts' --root '/home/o'\\''neil/boards/app' --allow-writes");
  assert.deepEqual(JSON.parse(r.desktopJson).mcpServers.glance.args.slice(1), ['--root', "/home/o'neil/boards/app", '--allow-writes']);
});

test('board folders the MCP server would refuse are refused, and a quote on Windows is refused', () => {
  const base = { execPath: 'C:\\node.exe', script: 'D:\\g\\mcp-main.ts', allowWrites: false };
  for (const root of ['', 'relative\\board', 'D:board']) assert.equal(setupText({ ...base, root, windows: true }).ok, false, root);
  for (const root of ['', 'boards/app', '/', '/a/../b']) assert.equal(setupText({ ...base, execPath: '/n', script: '/g', root, windows: false }).ok, false, root);
  // Branch review H2: a root ending in a backslash keeps --allow-writes as its own argument.
  for (const root of ['D:\\Boards\\', 'D:\\']) {
    const r = setupText({ ...base, root, allowWrites: true, windows: true });
    assert.equal(r.ok, true, root);
    assert.ok(r.ok && r.claudeCode.endsWith(`--root "${root}\\" --allow-writes`), r.ok ? r.claudeCode : root);
  }
  const quoted = setupText({ ...base, root: 'D:/Boards/say"hi', windows: true });
  assert.equal(quoted.ok, false);
  assert.match(quoted.ok ? '' : quoted.message, /double quote/);
});

test('the command prints both forms with the real executable and script, and writes nothing', (t) => {
  const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-mcp-setup-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const board = join(work, 'board');
  const out = execFileSync(process.execPath, [helper, '--root', board], { cwd: work, encoding: 'utf8' });
  const windows = process.platform === 'win32';
  const q = (value: string) => (windows ? '"' + value + '"' : "'" + value + "'");
  assert.ok(out.includes(`claude mcp add glance -- ${q(process.execPath)} ${q(mcpMain)} --root ${q(board)}`), out);
  assert.ok(out.includes(JSON.stringify(process.execPath)));
  assert.match(out, /Read-only/);
  assert.match(out, /does not exist yet/);
  assert.deepEqual(readdirSync(work), [], 'no board or other file was created');
  const bad = spawnSync(process.execPath, [helper, '--root'], { cwd: work, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^Usage:/);
  const extra = spawnSync(process.execPath, [helper, '--root', board, '--write'], { cwd: work, encoding: 'utf8' });
  assert.equal(extra.status, 2);
  assert.deepEqual(readdirSync(work), []);
});
