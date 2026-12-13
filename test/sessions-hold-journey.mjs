// R146 item 8: a Sessions-strip 401 does not clear a lost-response review hold without a fresh read. A review is
// submitted and its response is lost after the host saved it (the page's own "unknown" branch); the Sessions strip then
// gets a 401 and the page goes to the access screen with the review and its message still shown; the person comes back
// with a new host's launch link in the same tab, and the page exchanges it and reads the saved board before anything
// else, so the new review starts from the revision that holds the lost submission. Every request outside the local
// hosts is blocked.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openBoard } from '../src/board.ts';
import { browserSelection, journeyViewport } from './fixtures/journey-browser.mjs';

const worker = fileURLToPath(new URL('./fixtures/host-worker.ts', import.meta.url));
const fixture = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-sessions-hold-journey-'));
const root = join(fixture, 'board');
const state = join(fixture, 'state');
mkdirSync(root);
mkdirSync(state, { mode: 0o700 });

const boardName = 'Sessions hold board';
const taskTitle = 'Hold journey task';
const lostText = 'The response was lost. Check the saved review history; this submission cannot be confirmed.';
const accessText = 'Return to the tab that opened this board, or restart the local host and use its new launch link.';

let stage = 'seed a board with one task to review';
let context;
const hosts = [];
const origins = new Set();
const requests = [];
let outbound = 0;
const errors = [];

/** One host on the board folder, in its own process, with a synthetic SmartZone state folder inside the fixture. */
function childHost() {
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

const ok = (result) => { assert(!('error' in result), JSON.stringify(result)); return result; };

/** The saved board, read by the test through the page's session (the host holds the board folder). */
async function readSavedBoard(page) {
  return page.evaluate(async () => {
    const token = sessionStorage.getItem('kitflint.glance.session');
    const response = await fetch('/api/board', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    if (!response.ok) throw new Error('Saved board read failed');
    return response.json();
  });
}

/** The local API requests made since the mark, as "METHOD /path". */
const apiSince = (mark) => requests.slice(mark).map(({ method, path }) => method + ' ' + path);

try {
  const seeded = openBoard(root);
  let base;
  try {
    base = ok(seeded.initialize({ kind: 'blank', name: boardName }));
    const change = (operation) => { base = ok(seeded.change({ boardId: base.snapshot.boardId, expectedVersion: base.version, operation })); return base.createdIds; };
    const { evidenceId } = change({ type: 'evidence.add', fields: { title: 'Passed check', scope: 'local', outcome: 'passed', location: 'notes/checked.txt' } });
    change({ type: 'task.add', fields: { title: taskTitle, criteria: [{ requirement: 'Review the saved evidence', evidenceIds: [evidenceId] }] } });
  } finally {
    assert.deepEqual(seeded.close(), { closed: true });
  }

  stage = 'start the browser and the first host';
  const { entry, executablePath } = browserSelection();
  const { chromium } = await import(pathToFileURL(entry).href);
  context = await chromium.launchPersistentContext(join(fixture, 'chrome-profile'), {
    executablePath, chromiumSandbox: true, headless: true, serviceWorkers: 'block', viewport: journeyViewport(), timeout: 15000,
  });
  context.setDefaultTimeout(8000);
  await context.route('**/*', (route) => {
    if (origins.has(new URL(route.request().url()).origin)) return route.continue();
    outbound++;
    return route.abort();
  });
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (origins.has(url.origin) && url.pathname.startsWith('/api/')) requests.push({ method: request.method(), path: url.pathname });
  });
  const first = await childHost().ready;
  origins.add(first.origin);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('dialog', (d) => { void d.accept(); }); // the review draft asks before the page is left (beforeunload)
  await page.goto(first.launchUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: boardName, exact: true }).waitFor();

  stage = 'a review is saved by the host but its response is lost: the page holds';
  await page.locator('#task-list').getByRole('button', { name: taskTitle, exact: true }).click();
  await page.getByRole('dialog', { name: taskTitle, exact: true }).getByRole('button', { name: 'Review task', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review task', exact: true });
  await review.waitFor();
  await review.getByLabel('Reviewer name').fill('Hold reviewer');
  await review.getByLabel('Reviewed scope').fill('Hold scope');
  await review.getByLabel('Review note').fill('Hold note, response lost');
  await review.getByLabel('Decision').selectOption('accepted');
  await review.getByRole('checkbox').check();
  let savedByHost;
  await page.route('**/api/review', async (route) => {
    try {
      const response = await route.fetch({ maxRetries: 0, timeout: 4500 });
      assert.equal(response.status(), 200);
      savedByHost = await response.json();
    } finally { await route.abort('failed'); }
  });
  const confirm = review.getByRole('button', { name: 'Confirm review', exact: true });
  await confirm.click();
  await review.locator('#review-message').filter({ hasText: lostText }).waitFor();
  assert.equal(savedByHost?.committed, true, 'the host saved the review whose response was lost');
  assert(await confirm.isDisabled(), 'no second submission while the outcome is unknown');

  stage = 'the Sessions strip gets 401: access screen, the review and its message stay';
  await page.route(first.origin + '/api/sessions', (route) => route.fulfill({ status: 401, contentType: 'application/json',
    body: JSON.stringify({ ok: false, error: { code: 'SESSION_REQUIRED', message: 'Open the existing Glance tab or restart the host.' } }) }));
  await page.locator('#access-panel').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.locator('#access-message').textContent(), accessText);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('kitflint.glance.session')), null, 'the token is forgotten');
  assert.equal(await page.locator('#board').isHidden(), true, 'the board and its controls are not reachable');
  assert(await review.isVisible(), 'the open review is kept');
  assert.equal(await review.locator('#review-message').textContent(), lostText);
  assert.equal(await review.getByLabel('Review note').inputValue(), 'Hold note, response lost');
  assert(await confirm.isDisabled(), 'still no second submission');

  stage = 'the person comes back with a new launch link: the saved board is read before anything else';
  await hosts[0].stop();
  const second = await childHost().ready;
  origins.add(second.origin);
  const mark = requests.length;
  await page.goto(second.launchUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: boardName, exact: true }).waitFor();
  assert.deepEqual(apiSince(mark).slice(0, 2), ['POST /api/session', 'GET /api/board'], 'a fresh read comes first');
  assert.equal(apiSince(mark).some((line) => /^POST \/api\/(change|review|initialize)$/.test(line)), false, 'no write after coming back');
  const fresh = await readSavedBoard(page);
  assert.equal(fresh.snapshot.revision, base.snapshot.revision + 1, 'the lost review was saved');

  stage = 'a new review starts from the fresh revision, empty';
  await page.locator('#task-list').getByRole('button', { name: taskTitle, exact: true }).click();
  await page.getByRole('dialog', { name: taskTitle, exact: true }).getByRole('button', { name: 'Review task', exact: true }).click();
  await review.waitFor();
  assert.equal(await review.getByLabel('Review note').inputValue(), '');
  assert.match(await review.locator('#review-version').textContent(), new RegExp('Board revision ' + fresh.snapshot.revision + ' . ' + fresh.version + '$'));
  assert.equal(fresh.snapshot.reviews.at(-1)?.note, 'Hold note, response lost');
  await page.keyboard.press('Escape');
  await review.waitFor({ state: 'hidden' });

  assert.deepEqual(errors, []);
  assert.equal(outbound, 0);
  console.log('sessions hold journey passed (a Sessions 401 keeps the lost-response hold; coming back reads the saved board first)');
} catch (error) {
  console.error(`sessions hold journey failed at: ${stage}`);
  console.error(error?.message ?? error);
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  for (const host of hosts) await host.stop().catch(() => {});
  rmSync(fixture, { recursive: true, force: true });
}
