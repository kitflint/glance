// GML-U01: one-command start. Fake environments and temporary folders only; the real home folder, %LOCALAPPDATA% and
// desktop are never used, and no browser is opened.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultBoardFolder, ensureBoardFolder, openerCommand, parseStartArgs, startText } from '../src/start.ts';

const isWindows = process.platform === 'win32';
const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));

test('U01 start arguments', () => {
  assert.deepEqual(parseStartArgs([]), { open: true });
  assert.deepEqual(parseStartArgs(['--root', 'D:/B']), { root: 'D:/B', open: true });
  assert.deepEqual(parseStartArgs(['--no-open']), { open: false });
  assert.deepEqual(parseStartArgs(['--no-open', '--root', '/b']), { root: '/b', open: false });
  assert.deepEqual(parseStartArgs(['--root', '/b', '--no-open']), { root: '/b', open: false });
  for (const bad of [['--root'], ['--root', ''], ['--root', '--no-open'], ['--root', '/a', '--root', '/b'], ['--no-open', '--no-open'], ['--open'], ['/b'], ['--root=/b']]) {
    assert.equal(parseStartArgs(bad), undefined, JSON.stringify(bad));
  }
});

test('U01 default board folder from a fake environment', () => {
  assert.equal(defaultBoardFolder({ LOCALAPPDATA: 'C:\\Users\\Pat\\AppData\\Local' }, 'C:\\Users\\Pat', true), 'C:\\Users\\Pat\\AppData\\Local\\KitFlint\\Glance\\Board');
  for (const bad of [{}, { LOCALAPPDATA: '' }, { LOCALAPPDATA: 'AppData\\Local' }, { LOCALAPPDATA: '\\\\server\\share' }, { LOCALAPPDATA: 'C:\\a\0b' }]) {
    assert.equal(defaultBoardFolder(bad, 'C:\\Users\\Pat', true), undefined, JSON.stringify(bad));
  }
  assert.equal(defaultBoardFolder({}, '/home/pat', false), '/home/pat/.local/share/kitflint-glance/board');
  assert.equal(defaultBoardFolder({ XDG_DATA_HOME: '/data/pat/' }, '/home/pat', false), '/data/pat/kitflint-glance/board');
  assert.equal(defaultBoardFolder({ XDG_DATA_HOME: 'relative/data' }, '/home/pat', false), '/home/pat/.local/share/kitflint-glance/board');
  assert.equal(defaultBoardFolder({}, 'relative', false), undefined);
  assert.equal(defaultBoardFolder({}, '', false), undefined);
});

test('U01 the default folder is made private and making it again is harmless', () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-'));
  try {
    const folder = isWindows ? defaultBoardFolder({ LOCALAPPDATA: temp }, temp, true)! : defaultBoardFolder({ XDG_DATA_HOME: temp }, temp, false)!;
    assert.equal(ensureBoardFolder(folder, isWindows), true);
    assert.equal(ensureBoardFolder(folder, isWindows), true);
    assert.ok(lstatSync(folder).isDirectory());
    if (!isWindows) {
      assert.equal(statSync(folder).mode & 0o777, 0o700);
      assert.equal(statSync(join(temp, 'kitflint-glance')).mode & 0o777, 0o700);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('U01 the browser opener takes the link as one argument and no shell', () => {
  const link = 'http://127.0.0.1:5123/#launch=abc&x="y" z';
  assert.deepEqual(openerCommand(link, true), { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', link] });
  assert.deepEqual(openerCommand(link, false), { command: 'xdg-open', args: [link] });
});

test('U01 terminal text, and a pipe never receives the launch link', () => {
  const base = { root: 'D:\\Boards\\A', isDefault: true, launchUrl: 'http://127.0.0.1:5000/#launch=secretcode', origin: 'http://127.0.0.1:5000' };
  const tty = startText({ ...base, terminal: true, opening: 'opening' });
  assert.equal(tty.stdout, 'Glance is running.\nBoard folder: D:\\Boards\\A (default)\nOpening your browser…\n'
    + 'If the browser did not open, open this link in it: http://127.0.0.1:5000/#launch=secretcode\n'
    + 'To stop Glance, press Ctrl+C here or choose Quit on the page.\n');
  assert.equal(tty.stderr, '');
  assert.match(startText({ ...base, terminal: true, opening: 'skipped', isDefault: false }).stdout, /Board folder: D:\\Boards\\A\nBrowser not opened \(--no-open\)\./);
  assert.match(startText({ ...base, terminal: true, opening: 'not-opened' }).stdout, /Glance could not open your browser\./);
  const pipe = startText({ ...base, terminal: false, opening: 'skipped' });
  assert.equal(pipe.stdout, 'http://127.0.0.1:5000\n');
  assert.doesNotMatch(pipe.stdout + pipe.stderr, /secretcode|launch=/);
  assert.match(pipe.stderr, /^Glance is running\.\nBoard folder: D:\\Boards\\A \(default\)\n/);
});

test('U01 npm start with no folder uses the default folder (piped, temporary LOCALAPPDATA)', { skip: !isWindows && 'Windows CLI check; Linux uses the chain-rule unit test' }, async () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-cli-'));
  const child = spawn(process.execPath, [main], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: temp, KFG_TEST_SMARTZONE_DIR: join(temp, 'smartzone') },
  });
  try {
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no origin: ' + err)), 20000);
      child.stdout.on('data', () => { if (out.includes('\n')) { clearTimeout(timer); resolve(); } });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('exited ' + code + ': ' + err)); });
    });
    assert.match(out, /^http:\/\/127\.0\.0\.1:\d+\n$/);
    const folder = join(temp, 'KitFlint', 'Glance', 'Board');
    assert.ok(lstatSync(folder).isDirectory());
    await new Promise((r) => setTimeout(r, 200));
    assert.match(err, new RegExp('Board folder: ' + folder.replace(/[\\.]/g, '\\$&') + ' \\(default\\)'));
    assert.doesNotMatch(out + err, /launch=/);
    const response = await fetch(out.trim() + '/', { redirect: 'manual' });
    assert.ok(response.status < 500);
    await response.body?.cancel();
  } finally {
    child.kill();
    await new Promise((r) => child.exitCode !== null ? r(undefined) : child.once('exit', r));
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
