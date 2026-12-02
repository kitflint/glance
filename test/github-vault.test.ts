// GML-10: Linux credential vault. Store choice, the Linux-only deadline, and the session-only (keyutils) note.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openBoard } from '../src/board.ts';
import { createGithubConnection, keyringLockedMessage, linuxVault, lockedCleanupMessage, partialCleanupMessage, sessionOnlyCredentialNote } from '../src/github.ts';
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

test('V01 Linux store choice: Secret Service first, keyutils only on purpose, never a file', async () => {
  const secret = fakeStore(), kernel = fakeStore();
  const both = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  assert.equal(both.lostOnRestart, false);
  await both.write(Buffer.from('token'));
  assert.equal(secret.writes, 1, 'Secret Service takes the write');
  assert.equal(kernel.writes, 0);
  const bare = fakeStore();
  const kernelOnly = linuxVault(fakeOpen({ 'secret-service': null, keyutils: bare }));
  assert.equal(kernelOnly.lostOnRestart, true, 'keyutils only when Secret Service cannot be opened');
  await kernelOnly.write(Buffer.from('token'));
  assert.equal(bare.writes, 1);
  assert.throws(() => linuxVault(fakeOpen({ 'secret-service': null, keyutils: null })),
    (error: unknown) => error instanceof Error && error.message === 'Protected GitHub credentials are unavailable.');
});

test('V06 Linux cleanup looks in both stores and is confirmed only when both answer (R017 F2, F3)', async () => {
  // A copy in the other store is found, and a write removes it.
  let secret = fakeStore(), kernel = fakeStore('older');
  let vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  assert.equal((await vault.read())?.toString(), 'older', 'a sign-in kept in keyutils is still found from the desktop');
  await vault.write(Buffer.from('newer'));
  assert.equal(kernel.items.size, 0, 'the older copy in keyutils is removed after the write');
  assert.equal((await vault.read())?.toString(), 'newer');
  // Both stores hold a copy: both are listed and both are deleted.
  secret = fakeStore('a'); kernel = fakeStore('b');
  vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  assert.deepEqual((await vault.readAll!()).items.map(String), ['a', 'b']);
  assert.equal(await vault.remove(), true);
  assert.equal(secret.items.size + kernel.items.size, 0);
  assert.deepEqual(await vault.readAll!(), { items: [], complete: true }, 'absence is confirmed when both stores answer');
  // The R017 F2 case: signed in on the desktop, disconnected where Secret Service cannot be opened.
  vault = linuxVault(fakeOpen({ 'secret-service': null, keyutils: fakeStore() }));
  assert.deepEqual(await vault.readAll!(), { items: [], complete: false }, 'an unreachable store is never confirmed absent');
  assert.equal(await vault.remove(), false);
  // A failed delete of the older copy does not undo or fail the write.
  secret = fakeStore(); kernel = fakeStore('older'); kernel.fail = new Error('keyctl: operation not permitted');
  vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: kernel }));
  await vault.write(Buffer.from('newer'));
  assert.equal(secret.items.get('k')?.toString(), 'newer');
  // A refused keyctl call is not reported as a locked keyring: only Secret Service has a lock.
  kernel = fakeStore(); kernel.fail = new Error("Couldn't access platform storage: keyutils: permission denied");
  vault = linuxVault(fakeOpen({ 'secret-service': null, keyutils: kernel }));
  await assert.rejects(vault.read(), (error: unknown) => error instanceof Error && error.message === 'Protected GitHub credentials are unavailable.');
  // The other store fails while answering: not confirmed.
  kernel = fakeStore(); kernel.fail = new Error('keyctl: operation not permitted');
  vault = linuxVault(fakeOpen({ 'secret-service': fakeStore(), keyutils: kernel }));
  assert.equal((await vault.readAll!()).complete, false);
  assert.equal(await vault.remove(), false);
  assert.equal(await vault.read(), null, 'a failing keyutils does not stop Secret Service sign-in');
  // F3: a locked keyring that holds the item fails loudly; Glance shows the unlock text, never "absent".
  secret = fakeStore('held'); secret.fail = lockedError();
  vault = linuxVault(fakeOpen({ 'secret-service': secret, keyutils: fakeStore() }));
  for (const call of [() => vault.read(), () => vault.readAll!(), () => vault.remove(), () => vault.write(Buffer.from('x'))]) {
    await assert.rejects(call(), (error: unknown) => error instanceof Error && error.message === keyringLockedMessage
      && (error as { code?: string }).code === 'CREDENTIAL_UNAVAILABLE');
  }
});

withBoard('V07 a disconnect that cannot check Secret Service reports cleanup unknown with the keyring text (R017 F2)', {},
  async ({ fixture, connect, version }) => {
    const stores: Record<LinuxStore, FakeStore> = { 'secret-service': fakeStore(), keyutils: fakeStore() };
    const desktop = connect({ vault: async () => linuxVault(fakeOpen(stores)) });
    assert.equal((await activate(desktop, version)).state, 'succeeded');
    assert.equal(stores['secret-service']!.items.size, 1, 'signed in on the desktop: the token is in Secret Service');
    await desktop.close();
    const ssh = connect({ vault: async () => linuxVault(fakeOpen({ ...stores, 'secret-service': null })) });
    const out = ssh.disconnect(session, version());
    const done1 = await status(ssh, out.operationId, (value) => value.cleanup === 'complete' || value.cleanup === 'unknown');
    assert.equal(done1.cleanup, 'unknown', 'not reported complete while Secret Service may hold the token');
    assert.equal(done1.message, partialCleanupMessage);
    assert.equal(stores['secret-service']!.items.size, 1);
    await ssh.close();
    // Back on the desktop: signing in removes the old copy, and the next disconnect is complete.
    const again = connect({ vault: async () => linuxVault(fakeOpen(stores)) });
    assert.equal((await activate(again, version)).state, 'succeeded');
    const out2 = again.disconnect(session, version());
    assert.equal((await status(again, out2.operationId, (value) => value.cleanup === 'complete' || value.cleanup === 'unknown')).cleanup,
      'complete');
    assert.equal(stores['secret-service']!.items.size + stores.keyutils!.items.size, 0, 'no copy is left in either store');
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

withBoard('V04 the keyutils store is reported as session-only; Secret Service shows no note', {}, async ({ fixture, connect, version }) => {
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
withBoard('V05 native Linux vault: ' + (expect ?? 'unset'), { skip: nativeSkip }, async ({ connect, board, version }) => {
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
  } else if (expect === 'secret-service' || expect === 'keyutils') {
    assert.equal(result.state, 'succeeded', JSON.stringify(result));
    assert.equal(overview.credentialState, 'active-for-this-process');
    assert.equal(overview.credentialNote, expect === 'keyutils' ? sessionOnlyCredentialNote : null);
    const refresh = connection.refresh(session, { ...version(), scope });
    assert.equal((await status(connection, refresh.operationId, (value) => done.has(value.state))).state, 'succeeded');
    const out = connection.disconnect(session, version());
    const cleaned = await status(connection, out.operationId, (value) => done.has(value.state));
    // With no session bus, Secret Service cannot be checked, so cleanup is never reported complete (R017 F2).
    assert.equal(cleaned.cleanup, expect === 'keyutils' ? 'unknown' : 'complete', JSON.stringify(cleaned));
    if (expect === 'keyutils') assert.equal(cleaned.message, partialCleanupMessage);
  } else {
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.code, 'CREDENTIAL_UNAVAILABLE', JSON.stringify(result));
    // R017 F3: a locked keyring asks to be unlocked; with no keyring at all the plain text stays.
    assert.equal(result.message, expect === 'locked' ? keyringLockedMessage : 'Protected GitHub credentials are unavailable.');
    if (expect === 'locked') assert(performance.now() - started < 10_000, 'the native lock error answered, not the 20 s deadline');
    assert.notEqual(overview.credentialState, 'active-for-this-process');
  }
  const current = board.read();
  assert(!('error' in current) && current.initialized, 'the board keeps working without GitHub');
});
