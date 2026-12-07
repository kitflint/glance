import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { acquirePosixLock, lockDirectoryFor, posixChainView, posixOwnerHome } from '../src/platform.ts';
import type { ChainView, OwnerLock } from '../src/platform.ts';

// GML-09: the macOS and Linux single-owner GitHub lock (design 3.4, Fable finding 11, Grok Bot note C).

const posix = process.platform === 'linux'; // macOS is on hold (v0.2.0 is Windows and Linux only)
const skip = posix ? false : process.platform === 'darwin' ? 'SKIP darwin: macOS is on hold' : 'SKIP win32: POSIX lock (Windows keeps the named pipe; see github-connection tests)';
const platformUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'platform.ts')).href;
const name = 'a'.repeat(64) + '.lock';

function sandbox(t: { after(fn: () => void): void }): string {
  const parent = mkdtempSync(join(tmpdir(), 'kfg-gml09-'));
  chmodSync(parent, 0o700);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, 'state', 'locks');
}

function held(result: OwnerLock | string): OwnerLock {
  assert.equal(typeof result, 'object', 'expected the lock, got ' + String(result));
  return result as OwnerLock;
}

/** Tries the lock once from a separate process and reports 'acquired', 'busy' or 'unavailable'. */
function childAttempt(directory: string): string {
  const code = `import { acquirePosixLock } from ${JSON.stringify(platformUrl)};
const r = acquirePosixLock(${JSON.stringify(directory)}, ${JSON.stringify(name)});
process.stdout.write(typeof r === 'object' ? 'acquired' : r); if (typeof r === 'object') r.close();`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

test('L01 lock folder paths and the POSIX home rule', () => {
  assert.equal(lockDirectoryFor('darwin', '/Users/alex'), '/Users/alex/Library/Application Support/KitFlint Glance/locks');
  assert.equal(lockDirectoryFor('linux', '/home/alex'), '/home/alex/.local/state/kitflint-glance/locks');
  assert.equal(posixOwnerHome('/home/alex/'), '/home/alex');
  assert.equal(posixOwnerHome('/Users/Alex'), '/Users/Alex', 'no case folding on POSIX');
  for (const bad of ['', '/', 'home/alex', 'C:\\Users\\a', '/home/al\0ex']) assert.equal(posixOwnerHome(bad), undefined, bad);
  assert.equal(typeof acquirePosixLock('/tmp', 'not-a-hash.lock'), 'string', 'only 64-hex lock names are accepted');
});

test('L02 hold, busy in the same process, release, and take again', { skip }, (t) => {
  const directory = sandbox(t);
  const first = held(acquirePosixLock(directory, name));
  assert.equal(acquirePosixLock(directory, name), 'busy');
  first.close();
  held(acquirePosixLock(directory, name)).close();
});

test('L03 another process is refused while the lock is held, and gets it after release', { skip }, (t) => {
  const directory = sandbox(t);
  const first = held(acquirePosixLock(directory, name));
  assert.equal(childAttempt(directory), 'busy');
  first.close();
  assert.equal(childAttempt(directory), 'acquired');
});

test('L04 the lock survives lstat checks and a failed second attempt in the holding process (note C)', { skip }, (t) => {
  const directory = sandbox(t);
  const first = held(acquirePosixLock(directory, name));
  for (let i = 0; i < 3; i += 1) {
    lstatSync(join(directory, name));
    assert.equal(acquirePosixLock(directory, name), 'busy'); // opens and closes its own SQLite handle
  }
  assert.equal(childAttempt(directory), 'busy', 'closing the failed attempt must not drop the held lock');
  first.close();
});

test('L05 a killed holder leaves nothing that blocks the next start', { skip, timeout: 30_000 }, async (t) => {
  const directory = sandbox(t);
  // GML-16: the holder keeps its lock reachable. An unused module-level binding can be collected, and collecting the
  // lock closes its SQLite handle and drops the lock while the holder still runs (L05 failed 9 of 10 runs in Docker).
  const code = `import { acquirePosixLock } from ${JSON.stringify(platformUrl)};
const r = acquirePosixLock(${JSON.stringify(directory)}, ${JSON.stringify(name)});
globalThis.keepLock = r;
process.stdout.write(typeof r === 'object' ? 'held\\n' : r + '\\n'); setInterval(() => {}, 1000);`;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { holder.kill('SIGKILL'); });
  // A holder that exits before writing fails the test instead of hanging it (R078 review).
  const first = await new Promise<string>((resolve, reject) => {
    holder.stdout.once('data', (d) => resolve(String(d).trim()));
    holder.once('exit', (code) => reject(new Error(`the holder exited first (${code})`)));
  });
  assert.equal(first, 'held');
  assert.equal(acquirePosixLock(directory, name), 'busy');
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  holder.kill('SIGKILL');
  await exited;
  held(acquirePosixLock(directory, name)).close();
});

test('L06 folder and file checks: 0700 folder, 0600 file, user-owned; links, hard links and loose modes refused', { skip }, (t) => {
  const directory = sandbox(t);
  held(acquirePosixLock(directory, name)).close();
  const file = join(directory, name);
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal(lstatSync(file).uid, process.getuid!());

  chmodSync(directory, 0o755);
  assert.equal(acquirePosixLock(directory, name), 'unavailable', 'folder readable by others');
  chmodSync(directory, 0o700);

  chmodSync(file, 0o644);
  assert.equal(acquirePosixLock(directory, name), 'unavailable', 'lock file readable by others');
  chmodSync(file, 0o600);

  const twin = join(directory, '..', 'twin');
  linkSync(file, twin);
  assert.equal(acquirePosixLock(directory, name), 'unavailable', 'hard-linked lock file');
  rmSync(twin);

  rmSync(file);
  const target = join(directory, '..', 'target');
  writeFileSync(target, '', { mode: 0o600 });
  symlinkSync(target, file);
  assert.equal(acquirePosixLock(directory, name), 'unavailable', 'symlinked lock file');
  rmSync(file);
  held(acquirePosixLock(directory, name)).close();
});

/**
 * Runs `body` in a child process whose `node:fs` and `node:fs/promises` path-opening functions are wrapped (R017 F7).
 * Each open of the lock file is recorded with whether the lock was held at the time. The named imports in platform.ts
 * see the wrappers because of `syncBuiltinESMExports`, called before platform.ts is imported.
 */
function spiedChild(directory: string, body: string): { held: string[]; before: string[]; result: string } {
  const code = `import fs from 'node:fs'; import fsp from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';
const file = ${JSON.stringify(join(directory, name))};
const seen = { held: [], before: [], result: '' }; let holding = false;
const note = (fn, target) => { if (String(target) === file) (holding ? seen.held : seen.before).push(fn); };
for (const fn of ['open', 'openSync', 'readFile', 'readFileSync', 'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync',
  'createReadStream', 'createWriteStream', 'copyFile', 'copyFileSync', 'truncate', 'truncateSync']) {
  const real = fs[fn]; fs[fn] = function (target, ...rest) { note(fn, target); if (fn.startsWith('copyFile')) note(fn, rest[0]); return real.call(this, target, ...rest); };
}
for (const fn of ['open', 'readFile', 'writeFile', 'appendFile', 'copyFile', 'truncate']) {
  const real = fsp[fn]; fsp[fn] = function (target, ...rest) { note('promises.' + fn, target); return real.call(this, target, ...rest); };
}
syncBuiltinESMExports();
const { acquirePosixLock } = await import(${JSON.stringify(platformUrl)});
const directory = ${JSON.stringify(directory)}, name = ${JSON.stringify(name)};
${body}
process.stdout.write(JSON.stringify(seen));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout) as { held: string[]; before: string[]; result: string };
}

test('L07 the lock file is never opened outside SQLite while held, with a negative control (R017 F7)', { skip }, (t) => {
  const directory = sandbox(t);
  // Positive run: take, re-check, try again three times, release. Nothing opens the file outside SQLite while held.
  const clean = spiedChild(directory, `const lock = acquirePosixLock(directory, name); holding = typeof lock === 'object';
for (let i = 0; i < 3; i += 1) { fs.lstatSync(file); seen.result += acquirePosixLock(directory, name) + ' '; }
lock.close(); holding = false; seen.result += 'released';`);
  assert.equal(clean.result, 'busy busy busy released');
  assert.deepEqual(clean.held, [], 'no open of the lock file outside SQLite while the lock is held');
  assert.deepEqual(clean.before, ['openSync'], 'only the create before the lock (the spy sees platform.ts named imports)');
  // Negative control: a module with named imports, like platform.ts, opens and closes the file while the lock is held.
  // The spy must see it, and closing that handle really drops the lock: another process can then take it.
  const poke = 'data:text/javascript,' + encodeURIComponent(
    "import { openSync, closeSync } from 'node:fs'; export function poke(f) { closeSync(openSync(f, 'r')); }");
  const broken = spiedChild(directory, `const lock = acquirePosixLock(directory, name); holding = typeof lock === 'object';
const { poke } = await import(${JSON.stringify(poke)}); poke(file);
const { spawnSync } = await import('node:child_process');
seen.result = spawnSync(process.execPath, ['--input-type=module', '-e', process.env.KFG_ATTEMPT], { encoding: 'utf8' }).stdout.trim();
lock.close();`.replace('process.env.KFG_ATTEMPT', JSON.stringify(`import { acquirePosixLock } from ${JSON.stringify(platformUrl)};
const r = acquirePosixLock(${JSON.stringify(directory)}, ${JSON.stringify(name)});
process.stdout.write(typeof r === 'object' ? 'acquired' : r); if (typeof r === 'object') r.close();`)));
  assert.deepEqual(broken.held, ['openSync'], 'the spy records an open made through named imports');
  assert.equal(broken.result, 'acquired', 'closing an outside handle drops the lock: the danger the rule prevents');
});

test('L08 a parent of the lock folder that others can write to is refused, and nothing is created (R017 F6)', { skip }, (t) => {
  const directory = sandbox(t);
  const state = join(directory, '..');
  mkdirSync(state);
  chmodSync(state, 0o777);
  assert.equal(acquirePosixLock(directory, name), 'unavailable');
  assert.equal(existsSync(directory), false, 'the lock folder is not created under a shared parent');
  chmodSync(state, 0o1777);
  assert.equal(acquirePosixLock(directory, name), 'unavailable', 'sticky but not root-owned is still shared');
  chmodSync(state, 0o755);
  held(acquirePosixLock(directory, name)).close();
});

test('L09 a link in a parent of the lock folder is refused, and nothing is created at its target (R017 F6)', { skip }, (t) => {
  const directory = sandbox(t);
  const elsewhere = join(directory, '..', '..', 'elsewhere');
  mkdirSync(elsewhere, { mode: 0o700 });
  symlinkSync(elsewhere, join(directory, '..'));
  assert.equal(acquirePosixLock(directory, name), 'unavailable');
  assert.deepEqual(readdirSync(elsewhere), [], 'the recursive mkdir no longer follows a link in a parent');
  // A relative or unnormalized folder is refused before anything is touched.
  for (const bad of ['relative/locks', directory + '/', directory + '/../locks', directory.replace('/state', '//state')]) {
    assert.equal(acquirePosixLock(bad, name), 'unavailable', bad);
  }
});

test('L10 a parent owned by another user is refused, and nothing is created (R017 F6)', { skip }, (t) => {
  const directory = sandbox(t);
  const sandboxRoot = join(directory, '..', '..');
  const live = posixChainView();
  const view: ChainView = { ...live, lstat(path) {
    const info = live.lstat(path);
    return info && path === sandboxRoot ? { ...info, uid: live.uid + 1 } : info;
  } };
  assert.equal(acquirePosixLock(directory, name, { view }), 'unavailable');
  assert.equal(existsSync(join(directory, '..')), false, 'no folder is made inside a folder another user owns');
  held(acquirePosixLock(directory, name, { view: live })).close();
});

test('L11 a lock file replaced between the checks and the SQLite open is refused (R017 F6)', { skip }, (t) => {
  const directory = sandbox(t);
  held(acquirePosixLock(directory, name)).close();
  const file = join(directory, name);
  // The new file exists before the old one is unlinked, so it cannot reuse the old inode number.
  const swap = () => { writeFileSync(file + '.new', '', { mode: 0o600 }); renameSync(file + '.new', file); };
  assert.equal(acquirePosixLock(directory, name, { beforeOpen: swap }), 'unavailable');
  assert.equal(childAttempt(directory), 'acquired', 'the refused attempt does not keep the lock');
});
