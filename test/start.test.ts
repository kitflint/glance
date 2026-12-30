// GML-U01: one-command start. Fake environments and temporary folders only; the real home folder, %LOCALAPPDATA% and
// desktop are never used, and no browser is opened.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openBoard } from '../src/board.ts';
import { boardFolderHint, defaultBoardFolder, ensureBoardFolder, launchLinkPattern, openBrowser, openerCommand, parseStartArgs, removeWhenClosed, startText, stopText, sweepLaunchPages, writeLaunchPage } from '../src/start.ts';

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
  // GML-U01 Fable return: the old page in a hidden folder is never a target, since a snap browser cannot read it.
  assert.equal(await openBrowser('/home/p/.local/state/kitflint-glance/launch/open-abc123/launch.html', false), false);
  assert.equal(await openBrowser('/home/p/.x/kitflint-glance-open-abc123/launch.html', false), false, 'no hidden folder on the way');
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

test('U01 Linux: the launch page is private, in a visible folder in the home folder, holds only the link, and is removed (R055 F1; Fable return)', { skip: isWindows && 'POSIX launch page' }, () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-page-'));
  try {
    const home = join(temp, 'home');
    const link = 'http://127.0.0.1:5123/#launch=abc_DEF-123';
    assert.equal(writeLaunchPage(home, link), undefined, 'a missing home folder is never created');
    assert.equal(existsSync(home), false);
    mkdirSync(home, { mode: 0o700 });
    assert.equal(writeLaunchPage(home, 'http://127.0.0.1:5123/#launch="><script>'), undefined);
    const page = writeLaunchPage(home, link)!;
    // A snap browser (Ubuntu's default Firefox) reads only non-hidden files in the home folder.
    assert.match(page.file.slice(home.length), /^\/kitflint-glance-open-[A-Za-z0-9]{6}\/launch\.html$/);
    assert.equal(statSync(page.file).mode & 0o777, 0o600);
    assert.equal(statSync(join(page.file, '..')).mode & 0o777, 0o700);
    const html = readFileSync(page.file, 'utf8');
    assert.ok(html.includes('content="0;url=' + link + '"') && html.includes('href="' + link + '"'));
    page.remove();
    assert.equal(existsSync(join(page.file, '..')), false);
    chmodSync(home, 0o777);
    assert.equal(writeLaunchPage(home, link), undefined, 'a home folder others can write is refused');
    chmodSync(home, 0o700);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('U01 Linux: a launch folder left by a killed run is swept at the next start, and nothing else is touched', { skip: isWindows && 'POSIX launch page' }, () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-sweep-'));
  try {
    const home = join(temp, 'home');
    mkdirSync(home, { mode: 0o700 });
    const now = Date.now();
    const make = (name: string, files: string[], ageMs: number) => {
      const folder = join(home, name);
      mkdirSync(folder, { mode: 0o700 });
      for (const file of files) writeFileSync(join(folder, file), 'x', { mode: 0o600 });
      const t = (now - ageMs) / 1000;
      utimesSync(folder, t, t);
      return folder;
    };
    const stale = make('kitflint-glance-open-aaaaaa', ['launch.html'], 3600_000);
    const fresh = make('kitflint-glance-open-bbbbbb', ['launch.html'], 60_000);
    const extra = make('kitflint-glance-open-cccccc', ['launch.html', 'notes.txt'], 3600_000);
    const other = make('kitflint-glance-open-my-notes', ['launch.html'], 3600_000);
    const target = make('real-folder', ['launch.html'], 3600_000);
    symlinkSync(target, join(home, 'kitflint-glance-open-dddddd'));
    sweepLaunchPages(home, now);
    assert.equal(existsSync(stale), false, 'the stale page folder is removed');
    for (const kept of [fresh, extra, target, join(target, 'launch.html')]) assert.equal(existsSync(kept), true, kept);
    assert.equal(existsSync(other), true, 'a name that is not the exact pattern is kept');
    assert.equal(lstatSync(join(home, 'kitflint-glance-open-dddddd')).isSymbolicLink(), true, 'a link is never followed or removed');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('U01 terminal text, and a pipe never receives the launch link', () => {
  const base = { root: 'D:\\Boards\\A', isDefault: true, launchUrl: 'http://127.0.0.1:5000/#launch=secretcode', origin: 'http://127.0.0.1:5000' };
  const tty = startText({ ...base, terminal: true, opening: 'opening' });
  assert.equal(tty.stdout, 'Glance is running.\nBoard folder: D:\\Boards\\A (default)\nTrying to open your browser…\n'
    + 'If the browser did not open, open this link in it: http://127.0.0.1:5000/#launch=secretcode\n'
    + 'The link works once, and only for two minutes. If it is not opened in that time, Glance stops.\n'
    + 'To stop Glance, press Ctrl+C here or choose Quit on the page.\n');
  assert.equal(tty.stderr, '');
  const end = 'Open this link in your browser: http://127.0.0.1:5000/#launch=secretcode\n'
    + 'The link works once, and only for two minutes. If it is not opened in that time, Glance stops.\n'
    + 'To stop Glance, press Ctrl+C here or choose Quit on the page.\n';
  assert.equal(startText({ ...base, terminal: true, opening: 'skipped', isDefault: false }).stdout, 'Glance is running.\nBoard folder: D:\\Boards\\A\nBrowser not opened (--no-open).\n' + end);
  assert.equal(startText({ ...base, terminal: true, opening: 'not-opened' }).stdout, 'Glance is running.\nBoard folder: D:\\Boards\\A (default)\nGlance could not open your browser.\n' + end);
  const pipe = startText({ ...base, terminal: false, opening: 'skipped' });
  assert.equal(pipe.stdout, 'http://127.0.0.1:5000\n');
  assert.doesNotMatch(pipe.stdout + pipe.stderr, /secretcode|launch=/);
  assert.match(pipe.stderr, /^Glance is running\.\nBoard folder: D:\\Boards\\A \(default\)\n/);
});

test('U17 stop text: the reason, on stdout in a terminal and on stderr when piped', () => {
  const stopped = 'Glance has stopped.\n';
  const expired = 'The launch link was not used within two minutes, so Glance has stopped. Start it again for a new link.\n';
  assert.deepEqual(stopText({ terminal: true, expired: false }), { stdout: stopped, stderr: '' });
  assert.deepEqual(stopText({ terminal: true, expired: true }), { stdout: expired, stderr: '' });
  assert.deepEqual(stopText({ terminal: false, expired: false }), { stdout: '', stderr: stopped });
  assert.deepEqual(stopText({ terminal: false, expired: true }), { stdout: '', stderr: expired });
  // GML-U18: after Ctrl+C the terminal has written ^C, so the text starts on a new line there, and only there.
  assert.deepEqual(stopText({ terminal: true, expired: false, interrupted: true }), { stdout: '\nGlance has stopped.\n', stderr: '' });
  assert.deepEqual(stopText({ terminal: true, expired: true, interrupted: true }), { stdout: '\n' + expired, stderr: '' });
  for (const why of [false, true]) {
    assert.deepEqual(stopText({ terminal: false, expired: why, interrupted: true }), stopText({ terminal: false, expired: why }));
  }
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

// R153 follow-up: a refused start prints startHost's fixed reason on the console; every other failure keeps the old line.
type MainRun = { code: number | null; out: string; err: string; timedOut: boolean };

function runMain(root: string, temp: string, execArgv: string[] = [], limit = 20_000): Promise<MainRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...execArgv, main, '--root', root, '--no-open'], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, KFG_TEST_SMARTZONE_DIR: join(temp, 'smartzone') },
    });
    let out = '', err = '', timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, limit);
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, out, err, timedOut }); });
  });
}

// GML-U17: the real program with piped output. A Windows child gets no real SIGTERM, so its own code raises the event there.
for (const [name, preload, last] of [
  ['a stop signal', 'let done = false; const write = process.stdout.write.bind(process.stdout); process.stdout.write = (...a) => { const r = write(...a);'
    + ' if (!done) { done = true; setTimeout(() => process.platform === "win32" ? process.emit("SIGTERM") : process.kill(process.pid, "SIGTERM"), 100); } return r; };',
    'Glance has stopped.'],
  ['an unused launch link', 'const real = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => real(f, ms === 120000 ? 300 : ms, ...a);',
    'The launch link was not used within two minutes, so Glance has stopped. Start it again for a new link.'],
] as const) {
  test('U17 piped output after ' + name + ': only the origin on stdout, the reason last on stderr', { timeout: 30_000 }, async () => {
    const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-stop-'));
    try {
      const run = await runMain(temp, temp, ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]);
      assert.equal(run.timedOut, false, 'the child ended by itself');
      assert.equal(run.code, 0);
      assert.match(run.out, /^http:\/\/127\.0\.0\.1:\d+\n$/);
      assert.equal(run.err, 'Glance is running.\nBoard folder: ' + temp + '\nTo stop Glance, press Ctrl+C here or choose Quit on the page.\n' + last + '\n');
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
}

function seededBoard(): string {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-refusal-'));
  const writer = openBoard(temp);
  try { assert(!('error' in writer.initialize({ kind: 'blank', name: 'Start-up refusal fixture' }))); }
  finally { assert.deepEqual(writer.close(), { closed: true }); }
  return temp;
}

function folderBytes(folder: string) {
  return Object.fromEntries(readdirSync(folder).sort().map((name) => [name, readFileSync(join(folder, name))]));
}

function assertRefused(run: MainRun, text: string) {
  assert.equal(run.timedOut, false, 'the child ended by itself');
  assert.equal(run.err, text + '\n');
  assert.equal(run.out, '');
  assert.equal(run.code, 1);
}

test('U01 start on an unsupported board version prints the version reason and changes no board file', { timeout: 30_000 }, async () => {
  const temp = seededBoard();
  try {
    const db = new DatabaseSync(join(temp, 'glance.sqlite'));
    try { db.exec('PRAGMA user_version=2'); } finally { db.close(); }
    const before = folderBytes(temp);
    assertRefused(await runMain(temp, temp), 'This Glance cannot open the selected board\'s version.');
    assert.deepEqual(folderBytes(temp), before);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('U01 start on a missing board folder prints the missing-folder reason and creates nothing', { timeout: 30_000 }, async () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-refusal-'));
  try {
    assertRefused(await runMain(join(temp, 'missing'), temp), 'The selected board folder does not exist. Make the folder first, then start Glance again.');
    assert.deepEqual(readdirSync(temp), []);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('U01 start on a board another program holds prints the busy reason', { timeout: 30_000 }, async () => {
  const temp = seededBoard();
  const holder = new DatabaseSync(join(temp, 'glance.sqlite'));
  try {
    holder.exec('BEGIN EXCLUSIVE');
    assertRefused(await runMain(temp, temp), 'The selected board is busy. Try again when the other program has finished.');
  } finally {
    try { holder.exec('ROLLBACK'); } catch { /* no transaction was open */ } finally { holder.close(); }
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('U01 any other start failure keeps the fixed line and never prints the error text', { timeout: 30_000 }, async () => {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-start-refusal-'));
  // Without changing src: the child's page files cannot be read, so startHost rejects with a message that holds a path.
  const fault = 'const p = process.getBuiltinModule("node:fs/promises");'
    + 'p.readFile = async () => { throw new Error("EACCES: permission denied, open /private/glance-fault-path/index.html"); };'
    + 'process.getBuiltinModule("node:module").syncBuiltinESMExports();';
  try {
    const run = await runMain(temp, temp, ['--import', 'data:text/javascript,' + encodeURIComponent(fault)]);
    assertRefused(run, 'Glance could not start or confirm shutdown.');
    assert.doesNotMatch(run.err, /glance-fault-path|EACCES/);
    assert.deepEqual(readdirSync(temp), []);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// R170 C13 (Fable c46 decision 9): preparing the default board folder never throws. Stand-in views only: every path
// is reported as an existing folder or the view throws, so nothing is made on the real disk (Windows too).
type BoardFolderView = NonNullable<Parameters<typeof ensureBoardFolder>[2]>;
const accessError = () => Object.assign(new Error('EACCES: permission denied, lstat /home/p/.local'), { code: 'EACCES' });

test('C13 an lstat that throws EACCES in the chain gives false, not a throw', () => {
  const asked: string[] = [];
  const view: BoardFolderView = {
    lstat(name) { asked.push(name); throw accessError(); },
    realpath(name) { return name; },
    uid: 1000,
    privateGroup() { return false; },
  };
  let result: boolean | undefined;
  assert.doesNotThrow(() => { result = ensureBoardFolder('/home/p/.local/share/kitflint-glance/board', false, view); });
  assert.equal(result, false);
  assert.ok(asked.length > 0, 'the stand-in view was asked');
});

test('C13 a later view member (privateGroup) that throws EACCES gives false, not a throw', () => {
  const folders = new Set(['/', '/home', '/home/p', '/home/p/.local', '/home/p/.local/share', '/home/p/.local/share/kitflint-glance', '/home/p/.local/share/kitflint-glance/board']);
  const asked: string[] = [];
  const view: BoardFolderView = {
    // Every path is an existing folder, so ensurePrivateFolder never makes one; /home is group-writable, so the chain
    // rule asks privateGroup, which throws.
    lstat(name) {
      if (!folders.has(name)) throw new Error('unexpected path ' + name);
      const root = name === '/' || name === '/home';
      return { isDirectory: true, isSymbolicLink: false, uid: root ? 0 : 1000, gid: root ? 0 : 1000, mode: name === '/home' ? 0o40775 : root ? 0o40755 : 0o40700 };
    },
    realpath(name) { return name; },
    uid: 1000,
    privateGroup() { asked.push('privateGroup'); throw accessError(); },
  };
  let result: boolean | undefined;
  assert.doesNotThrow(() => { result = ensureBoardFolder('/home/p/.local/share/kitflint-glance/board', false, view); });
  assert.equal(result, false);
  assert.deepEqual(asked, ['privateGroup'], 'the throwing member was reached');
});
