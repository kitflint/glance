// GML-10: Linux credential vault. Store choice, the Linux-only deadline, and the session-only (keyutils) note.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openBoard } from '../src/board.ts';
import { createGithubConnection, keyringLockedMessage, linuxVault, lockedCleanupMessage, noKeyringMessage, partialCleanupMessage,
  sessionOnlyCredentialNote } from '../src/github.ts';
import type { GithubDependencies, LinuxStore, NativeEntry } from '../src/github.ts';
import { config, githubFixture } from './fixtures/github/host-worker.ts';

const session = 'synthetic-vault-session';
const scope = { kind: 'issues', page: 1, pages: 1, linkedTaskIds: [], pullRequestId: null };
const done = new Set(['succeeded', 'failed', 'cancelled']);
type Connection = ReturnType<typeof createGithubConnection>;
type Fixture = ReturnType<typeof githubFixture>;

async function until<T>(read: () => T, check: (value: T) => boolean, ms = 5000) {
  const end = performance.now() + ms;
  do {
    const value = read();
    if (check(value)) return value;
    await delay(5);
  } while (performance.now() < end);
  throw new Error('Synthetic operation did not reach its expected state');
}
function withBoard(name: string, options: { skip?: string | false },
  use: (input: { fixture: Fixture; connect: (extra: Partial<GithubDependencies>) => Connection; board: ReturnType<typeof openBoard>;
    version: () => { boardId: string; expectedVersion: string } }) => Promise<void>) {
  test(name, { timeout: 30_000, skip: options.skip }, async (t) => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-github-vault-'));
    t.diagnostic('Retained owned Board fixture: ' + root);
    const board = openBoard(root);
    assert(!('error' in board.initialize({ kind: 'blank', name: 'Synthetic vault' })));
    const fixture = githubFixture();
    const connections: Connection[] = [];
    const connect = (extra: Partial<GithubDependencies>) => {
      const connection = createGithubConnection(board, root, config, { ...fixture.dependencies, ...extra });
      connections.push(connection);
      return connection;
    };
    try {
      await use({ fixture, connect, board, version: () => {
        const current = board.read();
        assert(!('error' in current) && current.initialized);
        return { boardId: current.snapshot.boardId, expectedVersion: current.version };
      } });
    } finally {
      for (const connection of connections) await connection.close();
      assert.deepEqual(board.close(), { closed: true });
    }
  });
}
function status(connection: Connection, operationId: string, check: (value: ReturnType<Connection['status']>) => boolean) {
  return until(() => connection.status(session, { operationId }), check);
}
async function activate(connection: Connection, version: () => { boardId: string; expectedVersion: string }) {
  const { operationId } = connection.start(session, version());
  const first = await status(connection, operationId, (value) => value.state === 'choosing-repository' || done.has(value.state));
  if (first.state !== 'choosing-repository') return first;
  connection.discover(session, { operationId, scope: { kind: 'repositories', installationId: '55', page: 1 } });
  await status(connection, operationId, (value) => value.state === 'choosing-repository' && value.repositories !== null);
  connection.select(session, { ...version(), operationId, repositoryId: '1234' });
  return status(connection, operationId, (value) => done.has(value.state));
}

// A fake native store: `null` makes it unreachable (it cannot be opened); `fail` makes its calls throw the given error.
type FakeStore = { items: Map<string, Buffer>; fail?: Error; deletes: number; writes: number } | null;
const lockedError = () => new Error("Couldn't access platform storage: Secret Service: unlock prompt was dismissed");
function fakeStore(item?: string): NonNullable<FakeStore> {
  return { items: new Map(item === undefined ? [] : [['k', Buffer.from(item)]]), deletes: 0, writes: 0 };
}
function fakeOpen(stores: Record<LinuxStore, FakeStore>) {
  return (store: LinuxStore): NativeEntry => {
    const fake = stores[store];
    if (!fake) throw new Error('DBus error: no session bus');
    const check = () => { if (fake.fail) throw fake.fail; };
    return {
      async getSecret() { check(); const value = fake.items.get('k'); return value ? [...value] : null; },
      async setSecret(value) { check(); fake.writes++; fake.items.set('k', Buffer.from(value)); },
      async deleteCredential() { check(); fake.deletes++; return fake.items.delete('k'); },
    };
  };
}

test('V01 Linux store choice: Secret Service only; no desktop keyring means no GitHub sign-in, never keyutils or a file', async () => {
  const secret = fakeStore(), kernel = fakeStore();
  const vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  assert.equal(vault.lostOnRestart, undefined);
  await vault.write(Buffer.from('token'));
  assert.equal(secret.writes, 1, 'Secret Service takes the write');
  assert.equal(kernel.writes, 0, 'keyutils is never written (decision of 2 December 2026)');
  for (const keyutils of [fakeStore(), null]) {
    assert.throws(() => linuxVault(fakeOpen({ 'secret-service': null, keyutils })),
      (error: unknown) => error instanceof Error && error.message === noKeyringMessage
        && (error as { code?: string }).code === 'CREDENTIAL_UNAVAILABLE');
  }
});

test('V06 Linux cleanup: Secret Service answers for absence, and an older keyutils copy is deleted too (R017 F2, F3)', async () => {
  // A copy an earlier build left in keyutils is listed for cleanup, is not used for sign-in, and is removed by a write.
  let secret = fakeStore(), kernel = fakeStore('older');
  let vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  assert.equal(await vault.read(), null, 'a keyutils copy is not used to sign in');
  assert.deepEqual(await vault.readAll!(), [], 'a keyutils copy is not an item cleanup checks');
  await vault.write(Buffer.from('newer'));
  assert.equal(kernel.items.size, 0, 'the older keyutils copy is removed after the write');
  assert.equal((await vault.read())?.toString(), 'newer');
  // Both stores hold a copy: only the Secret Service item is checked, and both are deleted.
  secret = fakeStore('a'); kernel = fakeStore('b');
  vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  assert.deepEqual((await vault.readAll!()).map(String), ['a']);
  await vault.remove();
  assert.equal(secret.items.size + kernel.items.size, 0);
  assert.deepEqual(await vault.readAll!(), []);
  // A refused keyctl call does not stop Secret Service: no write, read or cleanup fails because of it.
  secret = fakeStore(); kernel = fakeStore('older'); kernel.fail = new Error("Couldn't access platform storage: keyutils: permission denied");
  vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  await vault.write(Buffer.from('newer'));
  assert.deepEqual((await vault.readAll!()).map(String), ['newer']);
  await vault.remove();
  assert.equal(secret.items.size, 0);
  assert.equal(kernel.items.get('k')?.toString(), 'older', 'a keyutils copy that cannot be deleted stays: best effort only');
  // F3: a locked keyring that holds the item fails loudly; Glance shows the unlock text, never "absent".
  secret = fakeStore('held'); secret.fail = lockedError();
  vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: fakeStore() }));
  for (const call of [() => vault.read(), () => vault.readAll!(), () => vault.remove(), () => vault.write(Buffer.from('x'))]) {
    await assert.rejects(call(), (error: unknown) => error instanceof Error && error.message === keyringLockedMessage
      && (error as { code?: string }).code === 'CREDENTIAL_UNAVAILABLE');
  }
  assert.equal(secret.items.get('k')?.toString(), 'held');
});

withBoard('V07 a disconnect that cannot reach Secret Service reports cleanup unknown with the keyring text (R017 F2)', {},
  async ({ fixture, connect, version }) => {
    const stores: Record<LinuxStore, FakeStore> = { 'secret-service': fakeStore(), keyutils: fakeStore() };
    const desktop = connect({ vault: async () => linuxVault(fakeOpen(stores)) });
    assert.equal((await activate(desktop, version)).state, 'succeeded');
    assert.equal(stores['secret-service']!.items.size, 1, 'signed in on the desktop: the token is in Secret Service');
    await desktop.close();
    const ssh = connect({ vault: async () => linuxVault(fakeOpen({ ...stores, 'secret-service': null })) });
    const out = ssh.disconnect(session, version());
    const first = await status(ssh, out.operationId, (value) => value.cleanup === 'complete' || value.cleanup === 'unknown');
    assert.equal(first.cleanup, 'unknown', 'not reported complete while Secret Service may hold the token');
    assert.equal(first.message, partialCleanupMessage);
    assert.equal(stores['secret-service']!.items.size, 1);
    await ssh.close();
    // Back on the desktop: signing in removes the old copy, and the next disconnect is complete.
    const again = connect({ vault: async () => linuxVault(fakeOpen(stores)) });
    const deletesBefore = stores['secret-service']!.deletes;
    assert.equal((await activate(again, version)).state, 'succeeded');
    assert.equal(stores['secret-service']!.deletes, deletesBefore + 1, 'signing in again deleted the old copy (not just overwrote it)');
    // A copy an earlier build left in keyutils, which no current epoch matches, does not block cleanup and is deleted.
    stores.keyutils!.items.set('k', Buffer.from('legacy copy from an earlier build'));
    const out2 = again.disconnect(session, version());
    assert.equal((await status(again, out2.operationId, (value) => value.cleanup === 'complete' || value.cleanup === 'unknown')).cleanup,
      'complete');
    assert.equal(stores['secret-service']!.items.size + stores.keyutils!.items.size, 0, 'no copy is left in either store');
    assert.equal(stores.keyutils!.writes, 0, 'keyutils was never written');
    assert.equal(fixture.control.opens, fixture.control.closes);
  });

withBoard('V02 a vault call past the deadline asks to unlock the keyring and keeps the owner lock until it settles (note D)', {},
  async ({ fixture, connect, version }) => {
    const { control } = fixture;
    const connection = connect({ vaultDeadline: 100 });
    assert.equal((await activate(connection, version)).state, 'succeeded');
    assert.equal(connection.overview(session, {}).credentialState, 'active-for-this-process');
    let release!: () => void;
    const stuck = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    control.beforeRead = async () => { reads++; await stuck; };
    const closes = control.closes;
    const { operationId } = connection.refresh(session, { ...version(), scope });
    const timedOut = await status(connection, operationId, (value) => value.code === 'CREDENTIAL_UNAVAILABLE');
    assert.equal(timedOut.state, 'stopping');
    assert.equal(timedOut.message, keyringLockedMessage);
    await delay(300);
    assert.equal(control.closes, closes, 'the owner lock is still held while the late native call runs');
    assert.equal(reads, 1);
    assert.equal(connection.overview(session, {}).credentialState, 'reconnect-required');
    control.beforeRead = undefined;
    release();
    const settled = await status(connection, operationId, (value) => done.has(value.state));
    assert.equal(settled.state, 'failed');
    assert.equal(settled.message, keyringLockedMessage);
    assert.equal(control.closes, closes + 1);
    assert.equal(control.opens, control.closes);
  });

withBoard('V03 a fast vault call is unaffected by the deadline, and a timed-out selection write stays fenced', {},
  async ({ fixture, connect, version }) => {
    const { control } = fixture;
    const connection = connect({ vaultDeadline: 200 });
    control.beforeRead = () => delay(20);
    let writes = 0;
    let release!: () => void;
    const stuck = new Promise<void>((resolve) => { release = resolve; });
    control.beforeWrite = async () => { if (++writes === 1) await stuck; };
    const pending = activate(connection, version);
    const failed = await until(() => connection.overview(session, {}).operation, (value) => value?.code === 'CREDENTIAL_UNAVAILABLE'
      || value?.code === 'CLEANUP_UNKNOWN', 10_000);
    assert(failed);
    assert.notEqual(failed.state, 'succeeded');
    assert.equal(connection.overview(session, {}).credentialState, 'reconnect-required');
    release();
    const final = await pending;
    assert.notEqual(final.state, 'succeeded');
    assert.equal(control.opens, control.closes);
    assert.equal(connection.overview(session, {}).credentialState, 'reconnect-required');
  });

withBoard('V04 a vault that reports lostOnRestart shows the session-only note; Secret Service shows no note', {}, async ({ fixture, connect, version }) => {
  const plain = fixture.dependencies.vault!;
  const kernel = connect({ vault: async (target) => ({ ...await plain(target), lostOnRestart: true }) });
  assert.equal(kernel.overview(session, {}).credentialNote, null);
  assert.equal((await activate(kernel, version)).state, 'succeeded');
  assert.equal(kernel.overview(session, {}).credentialNote, sessionOnlyCredentialNote);
  await kernel.close();
  const secret = connect({});
  const refresh = secret.refresh(session, { ...version(), scope });
  assert.equal((await status(secret, refresh.operationId, (value) => done.has(value.state))).state, 'succeeded');
  assert.equal(secret.overview(session, {}).credentialNote, null);
});

// Native keyring on Linux. KFG_KEYRING_EXPECT names the set-up the runner provides (GML-10 criterion 4, GML-17).
const expect = process.env.KFG_KEYRING_EXPECT;
const nativeSkip = process.platform !== 'linux' ? 'SKIP: native Linux keyring test runs on Linux only'
  : !expect ? 'SKIP: set KFG_KEYRING_EXPECT=secret-service|keyutils|locked|locked-held|none to name this runner\'s keyring set-up' : false;
/**
 * GML-16: why a session bus may still be reachable, or undefined when none can be. libdbus falls back to the systemd
 * user bus at $XDG_RUNTIME_DIR/bus when DBUS_SESSION_BUS_ADDRESS is unset, and dbus-x11 can autolaunch one when
 * DISPLAY is set; a keyring found that way answers as locked, not absent. Only a plain unix:path= address is judged.
 */
function reachableSessionBus(env: Record<string, string | undefined>, exists: (path: string) => boolean): string | undefined {
  const address = env.DBUS_SESSION_BUS_ADDRESS;
  if (address === undefined || address === '') {
    if (env.XDG_RUNTIME_DIR && exists(env.XDG_RUNTIME_DIR + '/bus')) return 'the user bus at $XDG_RUNTIME_DIR/bus';
    if (env.DISPLAY) return 'dbus-x11 autolaunch through DISPLAY';
    return undefined;
  }
  const path = /^unix:path=([^,;]+)$/.exec(address)?.[1];
  return path !== undefined && !exists(path) ? undefined : 'the address in DBUS_SESSION_BUS_ADDRESS';
}

test('V05a the no-keyring set-up must leave no session bus to reach (GML-16)', () => {
  const none = () => false;
  assert.equal(reachableSessionBus({}, none), undefined);
  assert.equal(reachableSessionBus({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/bus', DISPLAY: ':0', XDG_RUNTIME_DIR: '/run/user/1' }, none), undefined);
  assert.match(reachableSessionBus({ XDG_RUNTIME_DIR: '/run/user/1001' }, (p) => p === '/run/user/1001/bus')!, /XDG_RUNTIME_DIR/);
  assert.match(reachableSessionBus({ DISPLAY: ':99' }, none)!, /DISPLAY/);
  assert.match(reachableSessionBus({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1001/bus' }, () => true)!, /DBUS_SESSION_BUS_ADDRESS/);
  assert.match(reachableSessionBus({ DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=/tmp/dbus-x' }, none)!, /DBUS_SESSION_BUS_ADDRESS/);
});

withBoard('V05 native Linux vault: ' + (expect ?? 'unset'), { skip: nativeSkip }, async ({ connect, board, version }) => {
  if (expect === 'none') {
    const bus = reachableSessionBus(process.env, existsSync);
    assert.equal(bus, undefined, 'KFG_KEYRING_EXPECT=none, but a session bus can still be reached through ' + bus
      + '; a keyring found there answers as locked. Set DBUS_SESSION_BUS_ADDRESS to an unreachable unix:path= and unset DISPLAY.');
  }
  const connection = connect({ vault: undefined });
  const started = performance.now();
  const result = await activate(connection, version);
  const overview = connection.overview(session, {});
  if (expect === 'locked-held') {
    // R017 F3: the keyring holds this sign-in, then locks. Reading it must not look like absence.
    assert.equal(result.state, 'succeeded', JSON.stringify(result));
    execFileSync('dbus-send', ['--session', '--dest=org.freedesktop.secrets', '--print-reply', '/org/freedesktop/secrets',
      'org.freedesktop.Secret.Service.Lock', 'array:objpath:/org/freedesktop/secrets/aliases/default']);
    const lockedAt = performance.now();
    const refresh = connection.refresh(session, { ...version(), scope });
    const failed = await status(connection, refresh.operationId, (value) => done.has(value.state));
    assert.equal(failed.code, 'CREDENTIAL_UNAVAILABLE', JSON.stringify(failed));
    assert.equal(failed.message, keyringLockedMessage);
    assert(performance.now() - lockedAt < 10_000, 'the native lock error answered, not the 20 s deadline');
    const out = connection.disconnect(session, version());
    const cleaned = await status(connection, out.operationId, (value) => done.has(value.state));
    assert.equal(cleaned.cleanup, 'unknown', 'a locked keyring is never confirmed clean');
    assert.equal(cleaned.message, lockedCleanupMessage);
  } else if (expect === 'secret-service') {
    assert.equal(result.state, 'succeeded', JSON.stringify(result));
    assert.equal(overview.credentialState, 'active-for-this-process');
    assert.equal(overview.credentialNote, null);
    const refresh = connection.refresh(session, { ...version(), scope });
    assert.equal((await status(connection, refresh.operationId, (value) => done.has(value.state))).state, 'succeeded');
    const out = connection.disconnect(session, version());
    assert.equal((await status(connection, out.operationId, (value) => done.has(value.state))).cleanup, 'complete');
  } else {
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.code, 'CREDENTIAL_UNAVAILABLE', JSON.stringify(result));
    // R017 F3: a locked keyring asks to be unlocked. With no desktop keyring (keyutils alone or nothing) there is no sign-in.
    assert.equal(result.message, expect === 'locked' ? keyringLockedMessage : noKeyringMessage);
    if (expect === 'locked') assert(performance.now() - started < 10_000, 'the native lock error answered, not the 20 s deadline');
    assert.notEqual(overview.credentialState, 'active-for-this-process');
  }
  const current = board.read();
  assert(!('error' in current) && current.initialized, 'the board keeps working without GitHub');
});
