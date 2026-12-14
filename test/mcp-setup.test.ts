// GML-U09: the connection helper prints the exact Claude Code line and Claude Desktop JSON, with real paths, and writes
// nothing.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeInRange, setupText } from '../src/mcp-setup.ts';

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

test('R078 review: on Windows a path PowerShell or cmd would expand inside double quotes is refused', () => {
  const base = { execPath: 'C:\\node.exe', script: 'D:\\g\\mcp-main.ts', allowWrites: false, windows: true };
  for (const root of ['D:/Boards/a$(calc)', 'D:/My$Stuff', 'D:/Boards/a`b', 'D:/Boards/%TEMP%']) {
    const r = setupText({ ...base, root });
    assert.equal(r.ok, false, root);
    assert.match(r.ok ? '' : r.message, /cannot be quoted safely/, root);
  }
  assert.equal(setupText({ ...base, execPath: 'C:\\No$de\\node.exe', root: 'D:/Boards/app' }).ok, false, 'the Node path too');
  assert.equal(setupText({ ...base, root: "D:/Boards/o'neil" }).ok, true, 'a single quote is fine inside double quotes');
  assert.equal(setupText({ ...base, root: '/home/u/boards/a$b', execPath: '/n', script: '/g', windows: false }).ok, true, 'POSIX single quotes keep $ as it is');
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

test('R170 C1: the write-access notice names the linked project folders; the read-only line is unchanged', (t) => {
  const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-mcp-setup-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const board = join(work, 'board');
  const writes = execFileSync(process.execPath, [helper, '--root', board, '--allow-writes'], { cwd: work, encoding: 'utf8' });
  assert.match(writes, /^WRITE ACCESS: /m);
  assert.ok(writes.includes('linked project folders'), writes);
  const readOnly = execFileSync(process.execPath, [helper, '--root', board], { cwd: work, encoding: 'utf8' });
  assert.ok(readOnly.split('\n').includes('Read-only: the assistant can read the board but not change it. Add --allow-writes to this command for write access.'), readOnly);
  assert.doesNotMatch(readOnly, /WRITE ACCESS|linked project folders/);
  assert.deepEqual(readdirSync(work), [], 'no board or other file was created');
});

test('GML-U02 (R4): the supported Node range is ^24.22.1, any Node 24 from 24.22.1 up', () => {
  for (const ok of ['v24.22.1', 'v24.22.9', 'v24.23.0', 'v24.40.2']) assert.equal(nodeInRange(ok), true, ok);
  for (const no of ['v24.22.0', 'v24.21.9', 'v24.9.30', 'v26.0.0', 'v25.1.0', 'v22.22.1', 'v24.22', 'v24.22.1-rc.1', '24.22.1', '']) {
    assert.equal(nodeInRange(no), false, no);
  }
});
