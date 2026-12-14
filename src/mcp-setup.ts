#!/usr/bin/env node
// GML-U09: prints the exact lines that connect an assistant to a Glance board, with the real paths filled in. It writes
// nothing (no file, no assistant settings, no board), starts nothing and makes no network call.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validRootSyntaxFor } from './platform.ts';

export type SetupInput = { execPath: string; script: string; root: string; allowWrites: boolean; windows: boolean };
export type SetupResult = { ok: true; claudeCode: string; desktopJson: string } | { ok: false; message: string };

/** GML-U02 (decision R4): Glance supports ^24.22.1, any Node 24 from 24.22.1 up; 24.22.1 is the lowest tested. */
export function nodeInRange(version: string): boolean {
  const m = /^v24\.(\d+)\.(\d+)$/.exec(version);
  if (!m) return false;
  const minor = Number(m[1]), patch = Number(m[2]);
  return minor > 22 || (minor === 22 && patch >= 1);
}

function quote(value: string, windows: boolean): string | undefined {
  // Windows: backslashes just before the closing quote are doubled, or the last one would escape the quote and the
  // rest of the line (--allow-writes) would become part of the path (branch review H2).
  // PowerShell still expands $ and backticks inside double quotes, and cmd expands %, so those are refused too (R078 review).
  if (windows) return /["$`%]/.test(value) ? undefined : '"' + value.replace(/(\\+)$/, '$1$1') + '"';
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** The Claude Code command and the Claude Desktop JSON for one board, or the reason they cannot be given. */
export function setupText({ execPath, script, root, allowWrites, windows }: SetupInput): SetupResult {
  if (!root || !validRootSyntaxFor(windows, root)) {
    return { ok: false, message: 'The board folder must be an absolute path that Glance accepts, for example ' +
      (windows ? 'D:/Boards/MyProject' : '/home/you/boards/my-project') + '.' };
  }
  const parts = [execPath, script, root].map((value) => quote(value, windows));
  if (parts.some((part) => part === undefined)) {
    return { ok: false, message: 'A path contains a double quote, $, ` or %, which cannot be quoted safely on Windows. Use a folder without one.' };
  }
  const [node, main, board] = parts as string[];
  const args = [script, '--root', root, ...(allowWrites ? ['--allow-writes'] : [])];
  return {
    ok: true,
    claudeCode: `claude mcp add glance -- ${node} ${main} --root ${board}${allowWrites ? ' --allow-writes' : ''}`,
    desktopJson: JSON.stringify({ mcpServers: { glance: { command: execPath, args } } }, null, 2),
  };
}

function main(argv: string[]): number {
  const allowWrites = argv.length === 3 && argv[2] === '--allow-writes';
  if (argv[0] !== '--root' || !(argv.length === 2 || allowWrites)) {
    process.stderr.write('Usage: node src/mcp-setup.ts --root <board folder> [--allow-writes]\n');
    return 2;
  }
  const windows = process.platform === 'win32';
  const root = argv[1];
  // GML-U02: the built copy (dist/*.js) names the built server, the source copy the source server.
  const own = fileURLToPath(import.meta.url);
  const script = fileURLToPath(new URL('./mcp-main' + own.slice(own.lastIndexOf('.')), import.meta.url));
  const result = setupText({ execPath: process.execPath, script, root, allowWrites, windows });
  if (!result.ok) {
    process.stderr.write(result.message + '\n');
    return 2;
  }
  const notes: string[] = [];
  if (!nodeInRange(process.version)) notes.push(`This Node is ${process.version}; Glance needs Node 24.22.1 or a later Node 24. Use such an executable's path instead if you have one.`);
  if (!existsSync(root)) notes.push('The board folder does not exist yet. Start Glance with it once (npm start -- --root <folder>) before connecting.');
  process.stdout.write([
    'Connect an assistant to this Glance board. Nothing has been changed; copy what you need.',
    '',
    allowWrites
      ? 'WRITE ACCESS: these lines add --allow-writes. The assistant can then edit the project (including its linked project folders), milestones, workstreams, tasks and criteria, and append evidence (glance_update_board). Approve each call in your assistant.'
      : 'Read-only: the assistant can read the board but not change it. Add --allow-writes to this command for write access.',
    '',
    'Claude Code: run this in a terminal.',
    '',
    '  ' + result.claudeCode,
    '',
    'Claude Desktop: Settings > Developer > Edit Config. Add the "glance" entry under "mcpServers", then restart Claude Desktop.',
    '',
    result.desktopJson,
    ...(notes.length ? ['', ...notes.map((note) => 'Note: ' + note)] : []),
    '',
  ].join('\n'));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
