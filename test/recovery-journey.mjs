// R146 item 10: the recovery screen, walked with the keyboard only. A board with two saved revisions has its newest
// revision damaged (the way store.test.ts "cold recovery freezes a validated predecessor and restores into a fresh
// generation" does it); Glance shows the recovery screen, the recovery backup is downloaded with Tab and Enter, and
// imported into a new empty folder with "Restore original board identity", which brings back the earlier revision.
// A 1-byte glance.sqlite shows the recovery screen with no restore; a 0-byte glance.sqlite left by a first setup that
// was cut short (R157 S1) shows the first-setup screen. Every request outside the local hosts is blocked.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openBoard } from '../src/board.ts';
import { browserSelection, journeyViewport } from './fixtures/journey-browser.mjs';

const worker = fileURLToPath(new URL('./fixtures/host-worker.ts', import.meta.url));
const fixture = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-recovery-journey-'));
const damagedRoot = join(fixture, 'damaged');
const restoreRoot = join(fixture, 'restore');
const emptyFileRoot = join(fixture, 'empty-file');
const zeroFileRoot = join(fixture, 'zero-byte-file');
const state = join(fixture, 'state');
for (const folder of [damagedRoot, restoreRoot, emptyFileRoot, zeroFileRoot]) mkdirSync(folder);
mkdirSync(state, { mode: 0o700 });

const recoveryText = 'The latest changes are unknown. Quit and keep the original directory. Launch against a new empty directory and import a backup using Restore original board identity.';
const noRevisionText = 'No validated previous revision is available. Use an earlier portable backup if you have one.';

let stage = 'seed a board with two saved revisions';
let context;
const hosts = [];
const origins = new Set();
let outbound = 0;
let nativeDialogs = 0;
const errors = [];

/** One host on the given folder, in its own process, with a synthetic SmartZone state folder inside the fixture. */
function childHost(root) {
  const child = fork(worker, [root], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, KFG_TEST_SMARTZONE_DIR: state } });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const ready = new Promise((resolve, reject) => {
    child.on('message', (m) => { if (m?.type === 'ready') resolve(m); });
    child.once('exit', () => reject(new Error('host closed before it was ready')));
    setTimeout(() => reject(new Error('host start timed out')), 15000);
  });
  const host = {
    ready,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (child.connected) child.send({ type: 'stop' }, () => {});
      const ended = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
      if (!ended) { child.kill(); await exited; }
    },
  };
  hosts.push(host);
  return host;
}

/** Presses Tab until the element is focused; fails if it is not reached in a bounded number of presses. */
async function tabTo(page, selector, limit = 40) {
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate((s) => document.activeElement === document.querySelector(s), selector)) return;
  }
  throw new Error(`${selector} was not reached with Tab`);
}

async function openOn(root) {
  const ready = await childHost(root).ready;
  origins.add(ready.origin);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('dialog', (d) => { nativeDialogs++; void d.dismiss(); });
  await page.goto(ready.launchUrl, { waitUntil: 'domcontentloaded' });
  return page;
}

const edit = (from, goal) => ({ boardId: from.snapshot.boardId, expectedVersion: from.version, operation: { type: 'project.edit', fields: { goal } } });

try {
  const original = openBoard(damagedRoot);
  let first;
  try {
    first = original.initialize({ kind: 'blank', name: 'Recovery board' });
    assert(!('error' in first), JSON.stringify(first));
    const latest = original.change(edit(first, 'Latest goal, lost to the damage'));
    assert(!('error' in latest), JSON.stringify(latest));
    assert.equal(latest.snapshot.revision, 2);
  } finally {
    assert.deepEqual(original.close(), { closed: true });
  }

  stage = 'damage the newest revision (store.test.ts: cold recovery freezes a validated predecessor)';
  const db = new DatabaseSync(join(damagedRoot, 'glance.sqlite'));
  try { db.exec("UPDATE state SET sha256='wrong' WHERE slot=1"); } finally { db.close(); }

  stage = 'start the browser';
  const { entry, executablePath } = browserSelection();
  const { chromium } = await import(pathToFileURL(entry).href);
  context = await chromium.launchPersistentContext(join(fixture, 'chrome-profile'), {
    executablePath, chromiumSandbox: true, headless: true, acceptDownloads: true, serviceWorkers: 'block',
    viewport: journeyViewport(), timeout: 15000,
  });
  context.setDefaultTimeout(8000);
  await context.route('**/*', (route) => {
    if (origins.has(new URL(route.request().url()).origin)) return route.continue();
    outbound++;
    return route.abort();
  });

  stage = 'the damaged board opens on the recovery screen with an earlier revision';
  const recoveryPage = await openOn(damagedRoot);
  await recoveryPage.getByRole('heading', { name: 'Recovery only', exact: true }).waitFor();
  await recoveryPage.locator('#recovery').getByText(recoveryText, { exact: true }).waitFor();
  assert.equal(await recoveryPage.locator('#recovery-detail').textContent(), 'A validated previous revision is available.');
  assert.equal(await recoveryPage.getByRole('heading', { name: 'Recovery board', exact: true }).count(), 0, 'no board is shown');

  stage = 'the recovery backup is downloaded with the keyboard only (Tab, Enter)';
  await tabTo(recoveryPage, '#recover-download');
  const pending = recoveryPage.waitForEvent('download', { timeout: 8000 });
  await recoveryPage.keyboard.press('Enter');
  const download = await pending;
  assert.equal(download.suggestedFilename(), 'glance-recovery.json');
  const backupPath = join(fixture, 'glance-recovery.json');
  await download.saveAs(backupPath);
  await recoveryPage.getByText(`Recovery backup download initiated for ${first.version}.`, { exact: true }).waitFor();
  const backup = JSON.parse(readFileSync(backupPath, 'utf8'));
  assert.equal(typeof backup, 'object');
  await recoveryPage.close();
  await hosts[0].stop();

  stage = 'the backup is imported into a new empty folder as the original board, with the keyboard only';
  const restorePage = await openOn(restoreRoot);
  await restorePage.getByRole('heading', { name: 'Start a local board', exact: true }).waitFor();
  await tabTo(restorePage, '#backup-file');
  const chooser = restorePage.waitForEvent('filechooser', { timeout: 8000 });
  await restorePage.keyboard.press('Space');
  await (await chooser).setFiles(backupPath);
  await tabTo(restorePage, '#import-identity', 3);
  await restorePage.keyboard.press('ArrowDown');
  assert.equal(await restorePage.locator('#import-identity').inputValue(), 'restore');
  await tabTo(restorePage, '#import-form button[type="submit"]', 3);
  await restorePage.keyboard.press('Enter');

  stage = 'the board shows the earlier revision';
  await restorePage.getByRole('heading', { name: 'Recovery board', exact: true }).waitFor();
  await restorePage.getByText('Saved revision 1.', { exact: true }).waitFor();
  assert.notEqual((await restorePage.locator('#project-goal').textContent())?.trim(), 'Latest goal, lost to the damage');
  await restorePage.close();
  await hosts[1].stop();
  const restored = openBoard(restoreRoot);
  try {
    const read = restored.read();
    assert(!('error' in read), JSON.stringify(read));
    assert.equal(read.snapshot.boardId, first.snapshot.boardId, 'the original board identity is restored');
    assert.equal(read.snapshot.revision, 1);
    assert.equal(read.snapshot.project.name, 'Recovery board');
    assert.notEqual(read.snapshot.project.goal, 'Latest goal, lost to the damage');
  } finally {
    assert.deepEqual(restored.close(), { closed: true });
  }

  stage = 'a 1-byte glance.sqlite shows the recovery screen with no restore';
  writeFileSync(join(emptyFileRoot, 'glance.sqlite'), Buffer.from('x'), { flag: 'wx' });
  const emptyPage = await openOn(emptyFileRoot);
  await emptyPage.getByRole('heading', { name: 'Recovery only', exact: true }).waitFor();
  await emptyPage.locator('#recovery-detail').filter({ hasText: noRevisionText }).waitFor();
  assert.equal(await emptyPage.locator('#recovery-detail').textContent(), noRevisionText);
  assert.equal(await emptyPage.locator('#recover-download').isHidden(), true, 'no restore is offered');
  assert.equal(await emptyPage.locator('#recovery').getByRole('button').count(), 0, 'no control on the recovery screen');
  for (let i = 0; i < 12; i++) {
    await emptyPage.keyboard.press('Tab');
    assert.equal(await emptyPage.evaluate(() => document.activeElement?.id === 'recover-download'), false, 'Tab never reaches a restore control');
  }
  await emptyPage.close();
  assert.deepEqual(readFileSync(join(emptyFileRoot, 'glance.sqlite')), Buffer.from('x'), 'the 1-byte file is left as it was');

  stage = 'R157: a 0-byte glance.sqlite left by a first setup that was cut short shows the first-setup screen';
  writeFileSync(join(zeroFileRoot, 'glance.sqlite'), Buffer.alloc(0), { flag: 'wx' });
  const zeroPage = await openOn(zeroFileRoot);
  await zeroPage.getByRole('heading', { name: 'Start a local board', exact: true }).waitFor();
  assert.equal(await zeroPage.locator('#recovery').isVisible(), false, 'no recovery screen');
  await zeroPage.close();
  assert.equal(readFileSync(join(zeroFileRoot, 'glance.sqlite')).length, 0, 'the 0-byte file is left as it was');

  assert.deepEqual(errors, []);
  assert.equal(nativeDialogs, 0);
  assert.equal(outbound, 0);
  console.log('recovery journey passed (restore and no-revision cases, keyboard only)');
} catch (error) {
  console.error(`recovery journey failed at: ${stage}`);
  console.error(error?.message ?? error);
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  for (const host of hosts) await host.stop().catch(() => {});
  rmSync(fixture, { recursive: true, force: true });
}
