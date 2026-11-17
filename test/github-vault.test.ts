// GML-10: Linux credential vault. Store choice, the Linux-only deadline, and the session-only (keyutils) note.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openBoard } from '../src/board.ts';
import { createGithubConnection, keyringLockedMessage, openLinuxEntry, sessionOnlyCredentialNote } from '../src/github.ts';
import type { GithubDependencies } from '../src/github.ts';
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

test('V01 Linux store choice: Secret Service first, keyutils only on purpose, never a file', () => {
  const tried: string[] = [];
  const secret = openLinuxEntry((store) => { tried.push(store); return store; });
  assert.deepEqual(secret, { entry: 'secret-service', lostOnRestart: false });
  assert.deepEqual(tried, ['secret-service']);
  tried.length = 0;
  const kernel = openLinuxEntry((store) => {
    tried.push(store);
    if (store === 'secret-service') throw new Error('DBus error: no session bus');
    return store;
  });
  assert.deepEqual(kernel, { entry: 'keyutils', lostOnRestart: true });
  assert.deepEqual(tried, ['secret-service', 'keyutils']);
  assert.throws(() => openLinuxEntry(() => { throw new Error('PermissionDenied'); }), /PermissionDenied/);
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
  : !expect ? 'SKIP: set KFG_KEYRING_EXPECT=secret-service|keyutils|locked|none to name this runner\'s keyring set-up' : false;
withBoard('V05 native Linux vault: ' + (expect ?? 'unset'), { skip: nativeSkip }, async ({ connect, board, version }) => {
  const connection = connect({ vault: undefined });
  const result = await activate(connection, version);
  const overview = connection.overview(session, {});
  if (expect === 'secret-service' || expect === 'keyutils') {
    assert.equal(result.state, 'succeeded', JSON.stringify(result));
    assert.equal(overview.credentialState, 'active-for-this-process');
    assert.equal(overview.credentialNote, expect === 'keyutils' ? sessionOnlyCredentialNote : null);
    const refresh = connection.refresh(session, { ...version(), scope });
    assert.equal((await status(connection, refresh.operationId, (value) => done.has(value.state))).state, 'succeeded');
    const out = connection.disconnect(session, version());
    assert.equal((await status(connection, out.operationId, (value) => done.has(value.state))).cleanup, 'complete');
  } else {
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert(result.code === 'CREDENTIAL_UNAVAILABLE' || result.code === 'CREDENTIAL_ROTATION_UNCERTAIN', String(result.code));
    assert.notEqual(overview.credentialState, 'active-for-this-process');
    if (expect === 'none') assert.equal(result.code, 'CREDENTIAL_UNAVAILABLE');
  }
  const current = board.read();
  assert(!('error' in current) && current.initialized, 'the board keeps working without GitHub');
});
