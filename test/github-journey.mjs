import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserSelection } from './fixtures/journey-browser.mjs';

// GML-U03: Refresh board, Prepare export, Public report and GitHub sit in the board's More menu.
async function more(page) {
  const toggle = page.locator('#more-actions');
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
}

const deadline = performance.now() + 120_000;
const worker = fileURLToPath(new URL('./fixtures/github/host-worker.ts', import.meta.url));
const wait = (promise, label, timeout = 8000) => {
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), Math.max(1, Math.min(timeout, deadline - performance.now())));
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
};

async function verifiedClosure(exited, origin) {
  assert.deepEqual(await wait(exited, 'Fixture did not exit'), [0, null]);
  await wait(new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: Number(new URL(origin).port) });
    socket.once('connect', () => { socket.destroy(); reject(new Error('Fixture still listening')); });
    socket.once('error', (error) => { socket.destroy(); if (error.code === 'ECONNREFUSED') resolve(); else reject(error); });
    socket.setTimeout(1000, () => { socket.destroy(); reject(new Error('Listener closure uncertain')); });
  }), 'Listener closure unobserved', 1500);
}

export async function runMode(browser, mode, width, exercise) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-github-journey-'));
  console.log(JSON.stringify({ mode, root, retained: true }));
  const child = fork(worker, [root, mode], { execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const launch = once(child, 'message');
  let context;
  try {
    context = await browser.newContext({ viewport: { width, height: 820 }, acceptDownloads: true, serviceWorkers: 'block' });
    const [ready] = await wait(Promise.race([launch, exited.then(() => { throw new Error('Fixture exited before launch'); })]), 'Fixture startup expired');
    assert.equal(ready.type, 'ready');
    const { origin } = ready;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const observed = { externalAttempts: 0, dialogs: 0, additionalPages: 0, cspViolations: 0, pageErrors: 0 };
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      observed.externalAttempts++;
      return route.abort();
    });
    await context.exposeBinding('fixtureCspViolation', () => { observed.cspViolations++; });
    await context.addInitScript(() => {
      addEventListener('securitypolicyviolation', () => { void window.fixtureCspViolation(); });
    });
    const page = await context.newPage();
    context.on('page', () => { observed.additionalPages++; });
    page.setDefaultTimeout(6500);
    page.on('pageerror', () => { observed.pageErrors++; });
    page.on('dialog', (dialog) => { observed.dialogs++; void dialog.dismiss(); });
    await page.goto(ready.launchUrl);
    await page.getByLabel('Project name').fill('Fixture board');
    await page.getByRole('button', { name: 'Create blank board' }).click();
    await page.getByRole('heading', { name: 'Fixture board', exact: true }).waitFor();
    await more(page);
    await page.locator('#open-github').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.id === 'github-title');
    try {
      await exercise(page, root);
      await page.getByRole('button', { name: 'Quit', exact: true }).click();
      await verifiedClosure(exited, origin);
    }
    finally { console.log(JSON.stringify({ mode, width, ...observed })); }
    assert.deepEqual(Object.values(observed), [0, 0, 0, 0, 0]);
  } finally {
    try { await context?.close(); }
    finally {
      if (child.exitCode === null && child.signalCode === null) {
        if (child.connected) child.send({ type: 'stop' }, () => {});
        try { await wait(exited, 'Fixture did not stop', 3500); }
        catch { child.kill(); await wait(exited, 'Fixture closure unknown after termination', 2500); }
      }
    }
  }
}

async function cachedClearInterleave(page) {
  await page.getByText('Manage cached observations', { exact: true }).click();
  await page.getByLabel(/Releases \(1\)/).check();
  await page.getByLabel('Clear the selected kinds from this board.').check();
  let intercepted;
  const waiting = new Promise((resolve) => { intercepted = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let clearRequests = 0;
  const origin = new URL(page.url()).origin;
  await page.route(origin + '/api/github/clear-facts', (route) => { clearRequests++; return route.continue(); });
  await page.route(origin + '/api/github/overview', async (route) => { intercepted(); await gate; await route.continue(); }, { times: 1 });
  try {
    await page.getByRole('button', { name: 'Clear selected observations' }).click();
    await wait(waiting, 'Clear freshness request was not intercepted');
    await page.evaluate(async () => {
      const authorization = 'Bearer ' + sessionStorage.getItem('kitflint.glance.session');
      const snapshot = await fetch('/api/board', { headers: { Authorization: authorization } }).then((response) => response.json());
      const reply = await fetch('/api/change', { method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardId: snapshot.snapshot.boardId, expectedVersion: snapshot.version,
          operation: { type: 'project.edit', fields: { goal: 'Interleaved local edit' } } }) });
      if (!reply.ok) throw new Error('Interleaved edit failed');
    });
    await more(page);
    await page.getByRole('button', { name: 'Refresh board' }).click();
    await page.getByRole('button', { name: 'Clear selected observations' }).waitFor({ state: 'hidden' });
  } finally { release(); }
  await page.waitForLoadState('networkidle');
  assert.equal(clearRequests, 0);
  await page.getByText('Cached observations (1)', { exact: true }).waitFor();
}

// R170 C8: an outside board change (another session of the same host) while the GitHub panel is open.
const pathOf = (request) => new URL(request.url()).pathname;

async function outsideWrite(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const authorization = 'Bearer ' + sessionStorage.getItem('kitflint.glance.session');
    const board = await fetch('/api/board', { headers: { Authorization: authorization } }).then((response) => response.json());
    const task = board.snapshot.tasks.find(({ title }) => title === body.title);
    const payload = { boardId: board.snapshot.boardId, expectedVersion: board.version };
    const sent = path === '/api/change'
      ? { ...payload, operation: { type: 'task.edit', id: task.id, fields: { title: body.next } } }
      : { ...payload, taskId: task.id, ...body.fields };
    const reply = await fetch(path, { method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify(sent) });
    if (!reply.ok) throw new Error('Outside write failed: ' + path + ' ' + reply.status);
    return board.version;
  }, { path, body });
}

const outsideTitle = (page, title, next) => outsideWrite(page, '/api/change', { title, next });
const boardVersion = (page) => page.evaluate(async () => {
  const authorization = 'Bearer ' + sessionStorage.getItem('kitflint.glance.session');
  return (await fetch('/api/board', { headers: { Authorization: authorization } }).then((response) => response.json())).version;
});
// Waits until the panel has a label with exactly this text (also inside a closed details element).
const panelLabel = (page, text) => page.waitForFunction((text) => [...document.querySelectorAll('#github-content label')]
  .some((label) => label.textContent.trim() === text), text, { timeout: 10000 });
const focusKey = (page) => page.evaluate(() => document.activeElement?.dataset.focusKey ?? null);
// R170 C8 follow-up: an outside change that is not a task title (the project goal), and a wait for the automatic reload
// whose GitHub state passes the test, until the panel has drawn it (the reload message is cleared just before the draw).
async function outsideGoal(page, goal) {
  await page.evaluate(async (goal) => {
    const authorization = 'Bearer ' + sessionStorage.getItem('kitflint.glance.session');
    const board = await fetch('/api/board', { headers: { Authorization: authorization } }).then((response) => response.json());
    const reply = await fetch('/api/change', { method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ boardId: board.snapshot.boardId, expectedVersion: board.version,
        operation: { type: 'project.edit', fields: { goal } } }) });
    if (!reply.ok) throw new Error('Outside goal edit failed: ' + reply.status);
  }, goal);
}
const overviewWith = (page, test) => page.waitForResponse(async (response) =>
  pathOf(response.request()) === '/api/github/overview' && response.ok() && test(await response.json()), { timeout: 10000 });
async function drawn(page, reload) {
  await reload;
  await page.waitForFunction(() => document.querySelector('#github-message').textContent === '');
}

async function outsideChangeKeepsForms(page) {
  const panel = page.locator('#github-panel');
  const firstPage = page.getByLabel('First page');
  const category = page.getByLabel('Category');
  const issueGroup = panel.getByRole('group', { name: 'Issue #31', exact: true });
  // Stage 1: a choice, typed text, two ticks and the focus survive an outside task title change.
  await category.selectOption('workflow-runs');
  await firstPage.fill('7');
  await panel.getByText('Review GitHub changes', { exact: true }).click();
  await issueGroup.getByLabel('Local edit', { exact: true }).check();
  await issueGroup.getByLabel('Title', { exact: true }).check();
  await firstPage.focus();
  const keyBefore = await focusKey(page);
  await outsideTitle(page, 'Local edit', 'Outside title');
  await panelLabel(page, 'Outside title');
  await page.waitForFunction(() => document.querySelector('#github-message').textContent === '');
  assert.equal(await category.inputValue(), 'workflow-runs');
  assert.equal(await firstPage.inputValue(), '7');
  assert(await issueGroup.getByLabel('Outside title', { exact: true }).isChecked());
  assert(await issueGroup.getByLabel('Title', { exact: true }).isChecked());
  assert.equal(keyBefore, 'github-scope-page');
  assert.equal(await focusKey(page), keyBefore);
  assert(await firstPage.evaluate((element) => element === document.activeElement));

  // Stage 2: typing while the automatic reload runs is kept; a command from the old controls sends nothing.
  const origin = new URL(page.url()).origin;
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const refreshes = [];
  const record = (request) => { if (pathOf(request) === '/api/github/refresh') refreshes.push(request); };
  page.on('request', record);
  await page.route(origin + '/api/github/overview', async (route) => { entered.resolve(); await gate.promise; await route.continue(); }, { times: 1 });
  try {
    await outsideTitle(page, 'Outside title', 'Outside title 2');
    await wait(entered.promise, 'The automatic reload did not start', 10000);
    await firstPage.fill('12');
    await page.getByRole('button', { name: 'Refresh selected scope' }).click();
  } finally { gate.resolve(); }
  await panelLabel(page, 'Outside title 2');
  await page.waitForFunction(() => document.querySelector('#github-message').textContent === '');
  page.off('request', record);
  assert.equal(await firstPage.inputValue(), '12');
  assert.equal(refreshes.length, 0);

  // Stage 3: the next command from the panel carries the new version and succeeds.
  // Stage 6: the person's own command still reloads the panel as today (the form comes back with its defaults).
  await firstPage.fill('1');
  await category.selectOption('releases');
  const version = await boardVersion(page);
  const sent = page.waitForRequest((request) => pathOf(request) === '/api/github/refresh');
  const replied = page.waitForResponse((response) => pathOf(response.request()) === '/api/github/refresh');
  await page.getByRole('button', { name: 'Refresh selected scope' }).click();
  assert.equal((await sent).postDataJSON().expectedVersion, version);
  assert((await replied).ok());
  await page.waitForFunction(() => document.querySelector('#github-message').textContent === '');
  assert.equal(await category.inputValue(), 'issues');
  assert.equal(await panel.getByText('Review GitHub changes', { exact: true }).locator('..').evaluate((details) => details.open), false);

  // Stage 7 (C8 follow-up): an untouched control shows the new saved value after an outside change. The outside session
  // sets the linked issue's local state through /api/github/issue-state (the write behind "Save issue state").
  const issueState = panel.locator('select[data-focus-key^="github-issue-state-choice-"]');
  assert.equal(await issueState.inputValue(), 'open');
  const closedShown = overviewWith(page, (view) => view.issues.some((mapping) => mapping.local.state === 'closed'));
  await outsideWrite(page, '/api/github/issue-state', { title: 'Outside title 2', fields: { state: 'closed' } });
  await drawn(page, closedShown);
  assert.equal(await issueState.inputValue(), 'closed');

  // Stage 4: the outside change removes what a tick belonged to (the issue is unlinked): that tick is dropped, the
  // other values stay and the page logs no error.
  const errors = [];
  const logged = (message) => { if (message.type() === 'error') errors.push(message.text()); };
  page.on('console', logged);
  await firstPage.fill('5');
  await panel.getByLabel('#31 Outside title 2', { exact: true }).check();
  await outsideWrite(page, '/api/github/unlink', { title: 'Outside title 2' });
  await panel.getByRole('heading', { name: 'Linked issues' }).waitFor({ state: 'detached', timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('#github-message').textContent === '');
  page.off('console', logged);
  assert.equal(await panel.getByLabel('#31 Outside title 2', { exact: true }).count(), 0);
  assert.equal(await category.inputValue(), 'issues');
  assert.equal(await firstPage.inputValue(), '5');
  assert.deepEqual(errors, []);

  // Stage 8 (C8 follow-up): a value the person changed survives two outside changes in a row (two automatic reloads).
  await firstPage.fill('9');
  for (const goal of ['Outside goal 1', 'Outside goal 2']) {
    const before = await boardVersion(page);
    const reloaded = overviewWith(page, (view) => view.version !== before);
    await outsideGoal(page, goal);
    await drawn(page, reloaded);
    assert.equal(await firstPage.inputValue(), '9');
  }

  // Stage 9 (C8 follow-up): the tick "Clear the selected kinds from this board." is never carried over an outside change;
  // the Clear button is disabled until the person ticks again. The kind tick beside it is carried.
  const cacheSummary = panel.getByText('Manage cached observations', { exact: true });
  if (!await cacheSummary.locator('..').evaluate((details) => details.open)) await cacheSummary.click();
  const kind = panel.getByLabel(/Releases \(/);
  const clearTick = panel.getByLabel('Clear the selected kinds from this board.', { exact: true });
  const clearButton = panel.getByRole('button', { name: 'Clear selected observations' });
  await kind.check();
  await clearTick.check();
  assert(await clearButton.isEnabled());
  const beforeClear = await boardVersion(page);
  const reloadedClear = overviewWith(page, (view) => view.version !== beforeClear);
  await outsideGoal(page, 'Outside goal 3');
  await drawn(page, reloadedClear);
  assert(await kind.isChecked());
  assert.equal(await clearTick.isChecked(), false);
  assert(await clearButton.isDisabled());
  // Stage 5 (an open publish preview is still invalidated by an outside change) needs the publication fixture: the
  // configured one lacks the read permission a preview needs. It is the unchanged stage "Board acceptance invalidates an
  // already-reviewed preview" in github-publication-journey.mjs, whose board edit takes the same automatic reload path.
}

async function connected(page, root) {
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('TEST-1234', { exact: true }).waitFor();
  await page.getByText(/If access is pending/).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Create a repository' }).getAttribute('href'), 'https://github.com/new');
  await page.getByRole('button', { name: 'Check again' }).click();
  await page.getByRole('button', { name: 'fixture-org · Organization' }).click();
  await page.getByText(/No accessible repositories on this page/).waitFor();
  await page.getByRole('button', { name: 'Check again' }).click();
  await page.getByRole('button', { name: 'fixture-org · Organization' }).click();
  const confirm = page.getByRole('button', { name: 'Confirm repository' });
  assert(await confirm.isDisabled());
  await page.getByLabel(/Use fixture-org\/private-fixture-repo/).check();
  await confirm.click();
  await page.getByText('Credential verified in this session.').waitFor();
  await page.screenshot({ path: join(root, 'connected.png'), fullPage: true });
  await page.getByRole('button', { name: 'Refresh selected scope' }).click();
  await page.getByLabel(/Fixture issue/).check();
  assert.equal(await page.locator('#github-content img').count(), 0);
  await page.getByRole('button', { name: 'Import selected issues' }).click();
  await page.getByRole('heading', { name: 'Linked issues' }).waitFor();
  await page.getByRole('button', { name: 'Close GitHub' }).click();
  await page.locator('#task-list').getByRole('button', { name: /Fixture issue/ }).click();
  await page.getByRole('button', { name: 'Edit task', exact: true }).click();
  await page.getByLabel('Task title').fill('Local edit');
  await page.locator('#edit-form button[type=submit]').click();
  await page.locator('#edit-dialog').waitFor({ state: 'hidden' });
  if (await page.locator('#detail-dialog').isVisible()) await page.locator('#close-detail').click();
  await more(page);
  await page.getByRole('button', { name: 'GitHub', exact: true }).click();
  await page.getByLabel(/#31 Local edit/).check();
  await page.getByRole('button', { name: 'Refresh selected scope' }).click();
  await page.getByRole('heading', { name: 'Conflict in title' }).waitFor();
  await page.screenshot({ path: join(root, 'conflict.png'), fullPage: true });
  await page.getByRole('button', { name: 'Keep local' }).click();
  await page.getByText('Local edits pending for title.').waitFor();
  await page.getByLabel('Category').selectOption('releases');
  await page.getByRole('button', { name: 'Refresh selected scope' }).click();
  await page.getByText('Cached observations (1)', { exact: true }).waitFor();
  await cachedClearInterleave(page);
  // Pull-request facts carry no title; the review picker must still label them meaningfully.
  await page.getByLabel('Category').selectOption('pull-requests');
  await page.getByRole('button', { name: 'Refresh selected scope' }).click();
  await page.getByText('Cached observations (2)', { exact: true }).waitFor();
  await page.getByLabel('Category').selectOption('pull-request-reviews');
  assert.deepEqual(await page.locator('#github-panel select option', { hasText: '#41' }).allInnerTexts(), ['#41 · open · into main']);
  await outsideChangeKeepsForms(page);
  await page.getByRole('button', { name: 'Disconnect locally' }).click();
  await page.getByText('Local credential cleanup confirmed.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Review or revoke access on GitHub' }).getAttribute('href'),
    'https://github.com/settings/installations');
  await page.getByRole('button', { name: 'Close GitHub' }).click();
  await more(page);
  await page.getByRole('button', { name: 'Public report', exact: true }).click();
  await page.getByRole('button', { name: 'Prepare public preview' }).click();
  await page.locator('#public-preview-content').waitFor();
  const published = await page.locator('#public-preview-content').innerText();
  for (const privateValue of ['private-fixture-repo', 'fixture-org', 'Private fixture issue body', 'Local edit', 'v1.0']) {
    assert(!published.includes(privateValue));
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

export async function selectedBrowser() {
  const { entry, executablePath } = browserSelection();
  const { chromium } = await import(pathToFileURL(entry).href);
  return chromium.launch({ executablePath, headless: true, chromiumSandbox: true, timeout: 12000 });
}
if (import.meta.main) {
  const browser = await selectedBrowser();
  try {
    await runMode(browser, 'offline', 390, async (page) => {
      await page.getByText('GitHub connection is not configured in this build.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Sign in' }).count(), 0);
      await page.getByRole('button', { name: 'Close GitHub' }).click();
      // GML-U03: the GitHub button is folded in the More menu, so focus returns to More.
      assert.equal(await page.evaluate(() => document.activeElement.id), 'more-actions');
    });
    for (const width of [1440, 390]) await runMode(browser, 'configured', width, connected);
  } finally { await browser.close(); }
  console.log(JSON.stringify({ G12: 'passed', provider: 'synthetic' }));
}
