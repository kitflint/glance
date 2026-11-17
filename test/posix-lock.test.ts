import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { acquirePosixLock, lockDirectoryFor, posixOwnerHome } from '../src/platform.ts';
import type { OwnerLock } from '../src/platform.ts';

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

test('L05 a killed holder leaves nothing that blocks the next start', { skip }, async (t) => {
  const directory = sandbox(t);
  const code = `import { acquirePosixLock } from ${JSON.stringify(platformUrl)};
const r = acquirePosixLock(${JSON.stringify(directory)}, ${JSON.stringify(name)});
process.stdout.write(typeof r === 'object' ? 'held\\n' : r + '\\n'); setInterval(() => {}, 1000);`;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { holder.kill('SIGKILL'); });
  const first = await new Promise<string>((resolve) => holder.stdout.once('data', (d) => resolve(String(d).trim())));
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
