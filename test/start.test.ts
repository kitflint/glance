// GML-U01: one-command start. Fake environments and temporary folders only; the real home folder, %LOCALAPPDATA% and
// desktop are never used, and no browser is opened.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { boardFolderHint, defaultBoardFolder, ensureBoardFolder, launchLinkPattern, openBrowser, openerCommand, parseStartArgs, removeWhenClosed, startText, writeLaunchPage } from '../src/start.ts';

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

test('U01 the browser opener: absolute rundll32, the link as one argument, no shell (R055 F3)', () => {
  const link = 'http://127.0.0.1:5123/#launch=abc_DEF-123';
  assert.deepEqual(openerCommand(link, true, 'D:\\Win\\'), { command: 'D:\\Win\\System32\\rundll32.exe', args: ['url.dll,FileProtocolHandler', link] });
  for (const odd of [undefined, '', 'Windows', '\\\\server\\share', 'C:\\a"b']) {
    assert.equal(openerCommand(link, true, odd).command, 'C:\\Windows\\System32\\rundll32.exe', String(odd));
  }
  assert.deepEqual(openerCommand('/home/p/x/launch.html', false), { command: 'xdg-open', args: ['/home/p/x/launch.html'] });
  assert.match(link, launchLinkPattern);
  for (const bad of ['http://127.0.0.1:5123/', 'http://localhost:5/#launch=a', 'file:///C:/x.exe', 'http://127.0.0.1:5/#launch=a b', 'C:\\Windows\\notepad.exe']) {
    assert.doesNotMatch(bad, launchLinkPattern, bad);
  }
});

test('U01 the opener is never started for anything but Glance\'s own target (R055 F1, F3)', async () => {
  assert.equal(await openBrowser('file:///C:/Windows/notepad.exe', true), false);
  assert.equal(await openBrowser('http://127.0.0.1:5/#launch=a b', true), false);
  assert.equal(await openBrowser('http://127.0.0.1:5/#launch=abc', false), false, 'Linux never receives the link');
  assert.equal(await openBrowser('relative/launch.html', false), false);
  assert.equal(await openBrowser('/home/p/anything/launch.html', false), false, 'only a writeLaunchPage folder (R056)');
});

test('U01 the launch page is removed when the host closes, even if closing fails, with no unhandled rejection (R056)', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let removed = 0;
    removeWhenClosed(Promise.reject(new Error('Host closure could not be confirmed')), () => { removed += 1; }, 60_000);
    removeWhenClosed(Promise.resolve(), () => { removed += 1; }, 60_000);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(removed, 2);
    let late = 0;
    removeWhenClosed(new Promise(() => {}), () => { late += 1; }, 20);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(late, 1, 'the timer removes the page when the host is still running');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('U01 the chmod hint is shown only when the folder exists and others can use it (R056)', () => {
  const hint = "Fix it with: chmod go-rwx '/home/p/.local/share/kitflint-glance/board'";
  assert.equal(boardFolderHint({ isDirectory: true, mode: 0o40755 }, hint), 'It must be a folder only you can use (mode 0700). ' + hint);
  assert.equal(boardFolderHint({ isDirectory: true, mode: 0o40700 }, hint), '', 'a 0700 folder failed for another reason');
  assert.equal(boardFolderHint(undefined, hint), '', 'a missing folder (mkdir or parent refused)');
  assert.equal(boardFolderHint({ isDirectory: false, mode: 0o100644 }, hint), '');
});

test('U01 Windows: a junction in a parent of the default folder is refused and nothing is made through it (R055 F2)', { skip: !isWindows && 'Windows junctions' }, () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-junction-'));
  try {
    const target = join(temp, 'elsewhere');
    const local = join(temp, 'Local');
    mkdirSync(target);
    mkdirSync(local);
    symlinkSync(target, join(local, 'KitFlint'), 'junction');
    assert.equal(ensureBoardFolder(defaultBoardFolder({ LOCALAPPDATA: local }, temp, true)!, true), false);
    assert.deepEqual(readdirSync(target), [], 'no folder was created at the junction target');
    assert.equal(ensureBoardFolder(join(local, 'Other', 'Board'), true), true);
    assert.equal(ensureBoardFolder(local + '\\Other\\..\\Board', true), false, 'only a normalized path');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('U01 Linux: an existing default board folder open to others is refused (R055 F4)', { skip: isWindows && 'POSIX modes' }, () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-mode-'));
  try {
    const folder = defaultBoardFolder({ XDG_DATA_HOME: temp }, temp, false)!;
    mkdirSync(join(temp, 'kitflint-glance'), { mode: 0o700 });
    mkdirSync(folder);
    chmodSync(folder, 0o755);
    assert.equal(ensureBoardFolder(folder, false), false);
    chmodSync(folder, 0o700);
    assert.equal(ensureBoardFolder(folder, false), true);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('U01 Linux: the launch page is private, holds only the link, and is removed (R055 F1)', { skip: isWindows && 'POSIX launch page' }, () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-page-'));
  try {
    const parent = join(temp, 'launch');
    const link = 'http://127.0.0.1:5123/#launch=abc_DEF-123';
    assert.equal(writeLaunchPage(parent, 'http://127.0.0.1:5123/#launch="><script>'), undefined);
    const page = writeLaunchPage(parent, link)!;
    assert.ok(page.file.endsWith('/launch.html') && page.file.startsWith(parent + '/open-'));
    assert.equal(statSync(page.file).mode & 0o777, 0o600);
    assert.equal(statSync(join(page.file, '..')).mode & 0o777, 0o700);
    assert.equal(statSync(parent).mode & 0o777, 0o700);
    const html = readFileSync(page.file, 'utf8');
    assert.ok(html.includes('content="0;url=' + link + '"') && html.includes('href="' + link + '"'));
    page.remove();
    assert.equal(existsSync(join(page.file, '..')), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('U01 terminal text, and a pipe never receives the launch link', () => {
  const base = { root: 'D:\\Boards\\A', isDefault: true, launchUrl: 'http://127.0.0.1:5000/#launch=secretcode', origin: 'http://127.0.0.1:5000' };
  const tty = startText({ ...base, terminal: true, opening: 'opening' });
  assert.equal(tty.stdout, 'Glance is running.\nBoard folder: D:\\Boards\\A (default)\nTrying to open your browser…\n'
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
