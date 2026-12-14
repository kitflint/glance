// GML-S04: one browser journey for the Sessions strip, with synthetic session records in a temporary state folder.
// It checks the tiles and their words, the leaving-soon pop-up and its button, keyboard use, the Hide fold and the
// 390 px layout. Every request outside the local host is blocked, and no real state folder is read.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserSelection } from './fixtures/journey-browser.mjs';
import { ingest } from '../smartzone/core/ingest.mjs';
import { writeJsonAtomic } from '../smartzone/core/atomic.mjs';

const worker = fileURLToPath(new URL('./fixtures/host-worker.ts', import.meta.url));
const ids = ['aaaaaaaa-0000-4000-8000-00000000000a', 'bbbbbbbb-0000-4000-8000-00000000000b'];
const fixture = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-sessions-journey-'));
const state = join(fixture, 'state');
const board = join(fixture, 'board');
mkdirSync(state, { mode: 0o700 });
mkdirSync(board);
mkdirSync(join(fixture, 'board-2'));
let child, second, context, stage = 'prepare synthetic sessions';

function reading(sessionId, project, tokens, minutesLeft) {
  mkdirSync(project, { recursive: true });
  const env = { ...process.env, SMARTZONE_STATE_DIR: state };
  const r = ingest('statusline', {
    session_id: sessionId, cwd: project, model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 1, cache_creation_input_tokens: 250, cache_read_input_tokens: tokens - 252 } },
    prompt_cache: { warm: true, ttl: '1h', expires_at: Math.floor(Date.now() / 1000) + minutesLeft * 60, recache_tokens_if_cold: tokens },
    workspace: { current_dir: project, project_dir: project },
  }, { env });
  assert.equal(r.ok, true);
}

try {
  writeJsonAtomic(state, 'user.json', { schema: 1, level: 'handover' });
  reading(ids[0], join(fixture, 'projects', 'big-refactor'), 320000, 6);
  reading(ids[1], join(fixture, 'projects', 'small-fix'), 60000, 50);

  stage = 'start the host with the synthetic state folder';
  const startHost = (folder) => {
    const host = fork(worker, [folder], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, KFG_TEST_SMARTZONE_DIR: state } });
    const ready = new Promise((resolve, reject) => {
      host.on('message', (m) => { if (m?.type === 'ready') resolve(m); });
      host.once('exit', () => reject(new Error('host closed')));
      setTimeout(() => reject(new Error('host start timed out')), 15000);
    });
    return { host, ready };
  };
  const first = startHost(board);
  child = first.host;
  const ready = await first.ready;
  const allowed = new Set([ready.origin]);

  stage = 'open Glance in the sandboxed browser';
  const { entry, executablePath } = browserSelection();
  const { chromium } = await import(pathToFileURL(entry).href);
  context = await chromium.launchPersistentContext(join(fixture, 'chrome-profile'), {
    executablePath, chromiumSandbox: true, headless: true, serviceWorkers: 'block', viewport: { width: 1440, height: 1000 }, timeout: 15000,
  });
  let outbound = 0;
  await context.route('**/*', (route) => (allowed.has(new URL(route.request().url()).origin) ? route.continue() : (outbound++, route.abort())));
  // A recording stand-in for the Notification API, so the journey sees exactly what would be shown, and when it asks.
  await context.addInitScript(() => {
    window.__notices = [];
    window.__permissionAsked = 0;
    class FakeNotification {
      static permission = 'default';
      static async requestPermission() { window.__permissionAsked += 1; FakeNotification.permission = 'granted'; return 'granted'; }
      constructor(title, options) { window.__notices.push({ title, body: options?.body }); }
    }
    Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true });
  });
  const page = context.pages()[0] ?? await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  await page.goto(ready.launchUrl, { waitUntil: 'domcontentloaded' });

  stage = 'tiles show words, sizes and the cache line';
  const strip = page.getByRole('region', { name: 'Sessions' });
  await strip.getByRole('heading', { name: 'big-refactor' }).waitFor({ timeout: 8000 });
  const big = strip.locator('[data-session-id="' + ids[0] + '"]');
  await assert.doesNotReject(big.getByText('Hand over', { exact: true }).waitFor());
  await big.getByText('320K', { exact: true }).waitFor();
  await big.getByText(/^Cooling: [56] min left$/).waitFor();
  await big.getByText('Mark: Rule of thumb').waitFor();
  const small = strip.locator('[data-session-id="' + ids[1] + '"]');
  await small.getByText('Efficient', { exact: true }).waitFor();
  assert.equal(await strip.locator('.session-tile').first().getAttribute('data-session-id'), ids[0], 'the urgent session first');
  await strip.getByText('2 sessions · 1 needs attention').waitFor();

  stage = 'GML-S17: notices are off by default: no button and no notice';
  assert.equal(await strip.getByRole('button', { name: 'Turn on desktop notices' }).isVisible(), false);
  assert.equal(await page.evaluate(() => window.__notices.length), 0);

  stage = 'GML-S17: with notices on, the page asks only from a click, then notices the leaving-soon session once';
  writeJsonAtomic(state, 'user.json', { schema: 1, level: 'handover', notices: true });
  const allow = strip.getByRole('button', { name: 'Turn on desktop notices' });
  await allow.waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => window.__permissionAsked), 0, 'never asked without a click');
  await allow.click();
  await page.waitForFunction(() => window.__notices.length === 1, null, { timeout: 5000 });
  await page.waitForTimeout(2500);
  const notices = await page.evaluate(() => window.__notices);
  assert.deepEqual(notices, [{ title: 'SmartZone', body: 'big-refactor: leaving soon. Hand over now for about 1× a normal message.' }]);
  assert.equal(JSON.stringify(notices).includes(fixture), false, 'no path in a notice');

  stage = 'GML-S17: Pop out opens an always-on-top window with the same tiles';
  await strip.getByRole('button', { name: 'Pop out' }).click();
  await page.waitForFunction(() => window.documentPictureInPicture?.window?.document.querySelectorAll('.session-tile').length === 2, null, { timeout: 8000 });
  assert.equal(await page.evaluate(() => documentPictureInPicture.window.document.querySelector('.session-tile .session-state').textContent), 'Hand over');
  await page.evaluate(() => documentPictureInPicture.window.close());
  await page.waitForFunction(() => !window.documentPictureInPicture.window, null, { timeout: 5000 });

  stage = 'the leaving-soon pop-up and its button say what really happens';
  const popup = strip.getByRole('group', { name: 'Leaving soon: big-refactor' });
  await popup.getByText('Leaving soon? Hand over now for about 1× a normal message, or pay up to about 40× after the cache expires.').waitFor();
  // R170 C10: a quick double click sends one request; the host's answer is held for 600 ms so the second click lands
  // while the first request still runs.
  const askUrl = ready.origin + '/api/sessions/' + ids[0] + '/request';
  let asks = 0;
  page.on('request', (request) => { if (request.url() === askUrl && request.method() === 'POST') asks += 1; });
  await page.route(askUrl, async (route) => { await new Promise((resolve) => setTimeout(resolve, 600)); await route.continue(); });
  const save = popup.getByRole('button', { name: 'Save cheap handover now' });
  await save.dblclick();
  await popup.getByText(/^Saved\. SmartZone asks for the handover when the current turn ends/).waitFor();
  await page.waitForTimeout(800);
  assert.equal(asks, 1, 'a double click sends exactly one handover request');
  assert.equal(await save.isEnabled(), true, 'the button is enabled again after the answer');
  await page.unroute(askUrl);
  assert.equal(existsSync(join(state, 'requests', ids[0] + '.json')), true);

  stage = 'keyboard: tiles take focus, and Keep working dismisses the pop-up';
  await page.keyboard.press('Tab');
  await big.locator('.session-card').focus();
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.session-tile')?.dataset.sessionId), ids[0]);
  stage = 'R170 C9: a poll with nothing new leaves the focused tile in place';
  for (let attempt = 1; ; attempt++) {
    const before = await page.evaluate(() => {
      window.__c9 = document.activeElement;
      return [...document.querySelectorAll('.session-cache')].map((e) => e.textContent);
    });
    await page.waitForTimeout(4500); // two polls
    const after = await page.evaluate(() => [...document.querySelectorAll('.session-cache')].map((e) => e.textContent));
    // A minute boundary inside the wait changes a tile on purpose; then the measurement is repeated once.
    if (JSON.stringify(before) !== JSON.stringify(after) && attempt === 1) continue;
    break;
  }
  assert.deepEqual(await page.evaluate((id) => ({
    same: document.activeElement === window.__c9,
    connected: window.__c9.isConnected === true,
    inTile: window.__c9.closest('.session-tile')?.dataset.sessionId === id,
  }), ids[0]), { same: true, connected: true, inTile: true });
  stage = 'keyboard: Keep working dismisses the pop-up';
  await popup.getByRole('button', { name: 'Keep working' }).focus();
  await page.keyboard.press('Enter');
  await popup.waitFor({ state: 'detached' });
  await page.waitForTimeout(2500); // one poll later the dismissed pop-up stays away
  assert.equal(await strip.getByRole('group', { name: 'Leaving soon: big-refactor' }).count(), 0);

  stage = 'Hide folds the strip to one line, and it stays folded after a reload';
  await strip.getByRole('button', { name: 'Hide' }).click();
  await strip.locator('#session-tiles').waitFor({ state: 'hidden' });
  assert.equal(await strip.getByRole('button', { name: 'Show' }).getAttribute('aria-expanded'), 'false');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await strip.getByRole('button', { name: 'Show' }).waitFor();
  await strip.getByRole('button', { name: 'Show' }).click();
  await strip.locator('#session-tiles').waitFor();

  stage = 'GML-U10: a board linked to a project folder puts that session first, marked This board';
  await page.getByLabel('Project name', { exact: true }).fill('Sessions board');
  await page.getByRole('button', { name: 'Create blank board', exact: true }).click();
  await page.getByRole('heading', { name: 'Sessions board', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Edit project', exact: true }).click();
  const projectForm = page.getByRole('dialog', { name: 'Edit project' });
  await projectForm.getByRole('button', { name: 'Add folder', exact: true }).click();
  await projectForm.getByLabel('Folder 1', { exact: true }).fill(join(fixture, 'projects', 'small-fix'));
  await projectForm.getByRole('button', { name: 'Save changes', exact: true }).click();
  await projectForm.waitFor({ state: 'hidden' });
  await small.getByText('This board', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await strip.locator('.session-tile').first().getAttribute('data-session-id'), ids[1], 'this board first');
  assert.equal(await big.getByText('This board', { exact: true }).count(), 0);

  stage = 'at 390 px the tiles scroll sideways and nothing overflows the page';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, view: innerWidth, list: getComputedStyle(document.querySelector('.session-tiles')).overflowX }));
  assert.ok(widths.page <= widths.view, `page wider than the viewport: ${widths.page} > ${widths.view}`);
  assert.equal(widths.list, 'auto');

  // Branch review H3: a token the host no longer accepts goes back to the access screen instead of polling for ever.
  const refused = (route) => route.fulfill({ status: 401, contentType: 'application/json',
    body: JSON.stringify({ ok: false, error: { code: 'SESSION_REQUIRED', message: 'Open the existing Glance tab or restart the host.' } }) });
  stage = 'R170 C11: the pop-out opens before the page\'s session ends';
  await strip.getByRole('button', { name: 'Pop out' }).click();
  await page.waitForFunction(() => window.documentPictureInPicture?.window?.document.querySelectorAll('.session-tile').length === 2, null, { timeout: 8000 });
  stage = 'H3: the board auto-refresh gets 401 and the page returns to the access screen';
  await page.route(ready.origin + '/api/board', (route) => (route.request().headers()['x-glance-check'] === 'auto' ? refused(route) : route.continue()));
  await page.locator('#access-panel').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await page.evaluate(() => sessionStorage.getItem('kitflint.glance.session')), null, 'the token is forgotten');
  stage = 'R170 C11: the pop-out closes when the page\'s session ends';
  await page.waitForFunction(() => !window.documentPictureInPicture.window, null, { timeout: 5000 });

  stage = 'H3: the Sessions strip gets 401 and the page returns to the access screen';
  const other = startHost(join(fixture, 'board-2'));
  second = other.host;
  const readyTwo = await other.ready;
  allowed.add(readyTwo.origin);
  const pageTwo = await context.newPage();
  pageTwo.on('pageerror', (e) => errors.push(e.name));
  await pageTwo.goto(readyTwo.launchUrl, { waitUntil: 'domcontentloaded' });
  await pageTwo.getByRole('region', { name: 'Sessions' }).getByRole('heading', { name: 'big-refactor' }).waitFor({ timeout: 8000 });
  await pageTwo.route(readyTwo.origin + '/api/sessions', refused);
  await pageTwo.locator('#access-panel').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await pageTwo.evaluate(() => sessionStorage.getItem('kitflint.glance.session')), null, 'the token is forgotten');

  assert.deepEqual(errors, []);
  assert.equal(outbound, 0);
  console.log('sessions journey passed');
} catch (error) {
  console.error(`sessions journey failed at: ${stage}`);
  console.error(error?.message ?? error);
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  for (const host of [child, second]) if (host?.connected) host.send({ type: 'stop' });
  await new Promise((r) => setTimeout(r, 500));
  child?.kill();
  second?.kill();
  rmSync(fixture, { recursive: true, force: true });
}
