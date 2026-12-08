// GML-U06: Glance follows the computer's light or dark setting, and text contrast meets WCAG 2.1 AA in both. Each
// scheme is checked on the board views, the dialogs, the public report preview and the Sessions strip (with synthetic
// sessions, one of them leaving soon). Every request outside the local host is blocked.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserSelection } from './fixtures/journey-browser.mjs';
import { contrastFailures } from './fixtures/contrast.mjs';
import { ingest } from '../smartzone/core/ingest.mjs';
import { writeJsonAtomic } from '../smartzone/core/atomic.mjs';

const worker = fileURLToPath(new URL('./fixtures/host-worker.ts', import.meta.url));
const fixture = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-contrast-journey-'));
const state = join(fixture, 'state');
const board = join(fixture, 'board');
mkdirSync(state, { mode: 0o700 });
mkdirSync(board);
let child, browser, stage = 'prepare synthetic sessions';
const results = {};

function reading(sessionId, project, tokens, minutesLeft) {
  mkdirSync(project, { recursive: true });
  const r = ingest('statusline', {
    session_id: sessionId, cwd: project, model: { id: 'claude-opus-5-5' }, version: '2.1.334',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 2, output_tokens: 1, cache_creation_input_tokens: 250, cache_read_input_tokens: tokens - 252 } },
    prompt_cache: { warm: true, ttl: '1h', expires_at: Math.floor(Date.now() / 1000) + minutesLeft * 60, recache_tokens_if_cold: tokens },
    workspace: { current_dir: project, project_dir: project },
  }, { env: { ...process.env, SMARTZONE_STATE_DIR: state } });
  assert.equal(r.ok, true);
}

async function check(page, scheme, scene, scope) {
  stage = `${scheme}: ${scene}`;
  await page.waitForTimeout(150);
  const failures = await page.evaluate(contrastFailures, scope ?? null);
  results[scheme].push({ scene, failures });
}

async function scenes(page, scheme) {
  const strip = page.getByRole('region', { name: 'Sessions' });
  await strip.getByRole('heading', { name: 'big-refactor' }).waitFor({ timeout: 8000 });
  await page.locator('#summary .zero-toggle').click();
  await page.locator('#terms summary').click();
  await check(page, scheme, 'overview, zero counts and word list, Sessions strip with a leaving-soon pop-up');
  await page.locator('#more-actions').click();
  await check(page, scheme, 'More menu');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Group by status', exact: true }).click();
  await check(page, scheme, 'cards grouped by status');
  await page.getByRole('button', { name: 'Group by status', exact: true }).click();
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await check(page, scheme, 'table view');
  await page.getByRole('button', { name: 'Cards', exact: true }).click();
  const nav = page.getByRole('navigation', { name: 'Board views' });
  for (const view of ['Journey', 'Review', 'Evidence']) {
    await nav.getByRole('button', { name: view, exact: true }).click();
    await check(page, scheme, view + ' view');
  }
  await nav.getByRole('button', { name: 'Overview', exact: true }).click();

  await page.locator('#task-list .ticket .task-title').first().click();
  await page.locator('#detail-dialog[open]').waitFor();
  await check(page, scheme, 'task detail dialog', '#detail-dialog');
  await page.locator('#detail-dialog').getByRole('button', { name: 'Review task', exact: true }).click();
  await page.locator('#review-dialog[open]').waitFor();
  await check(page, scheme, 'review dialog', '#review-dialog');
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await page.locator('#review-dialog').waitFor({ state: 'hidden' });
  if (await page.locator('#detail-dialog[open]').count()) await page.locator('#detail-dialog').getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('button', { name: 'Edit project', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Edit project' });
  await form.getByLabel('Goal', { exact: true }).fill('A changed goal');
  await check(page, scheme, 'edit dialog', '#edit-dialog');
  await page.keyboard.press('Escape');
  await page.locator('#confirm-dialog[open]').waitFor();
  await check(page, scheme, 'confirmation dialog', '#confirm-dialog');
  await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await form.waitFor({ state: 'hidden' });

  await page.locator('#more-actions').click();
  await page.getByRole('button', { name: 'Public report', exact: true }).click();
  await page.getByRole('button', { name: 'Prepare public preview', exact: true }).click();
  await page.locator('#public-preview').waitFor({ timeout: 8000 });
  await check(page, scheme, 'public report preview');
  await page.getByRole('button', { name: 'Close public report', exact: true }).click();

  // GML-U06 (Fable return): the GitHub panel (not connected), and the recovery and shutdown screens. The two screens
  // cannot be reached without a damaged board or stopping the host mid-run, so they are shown in place by unhiding
  // them, and only their own colours are checked.
  await page.locator('#more-actions').click();
  await page.getByRole('button', { name: 'GitHub', exact: true }).click();
  await page.locator('#github-panel').waitFor();
  await page.waitForFunction(() => document.querySelector('#github-message')?.textContent?.trim() || document.querySelector('#github-content')?.childElementCount);
  await check(page, scheme, 'GitHub panel, not connected', '#github-panel');
  await page.getByRole('button', { name: 'Close GitHub', exact: true }).click();
  for (const [id, scene] of [['recovery', 'recovery screen'], ['shutdown', 'shutdown screen']]) {
    await page.evaluate((target) => { document.getElementById(target).hidden = false; }, id);
    await check(page, scheme, scene, '#' + id);
    await page.evaluate((target) => { document.getElementById(target).hidden = true; }, id);
  }
}

/**
 * GML-U06 (Fable return): the Sessions pop-out window. Document Picture-in-Picture cannot be driven headless, so a
 * second tab on the host's own origin is emptied to a fresh document and set up with the same preparePopOutDocument
 * and compact strip the pop-out uses, then checked like any other scene. Like the real pop-out, it has no board
 * stylesheet, so an unset background is the browser's white.
 */
async function popOutScene(context, scheme, origin, token) {
  const pop = await context.newPage();
  try {
    await pop.goto(origin + '/sessions-strip.css', { waitUntil: 'domcontentloaded' });
    await pop.evaluate(async (token) => {
      document.documentElement.replaceChildren(document.createElement('head'), document.createElement('body'));
      for (const name of [...document.documentElement.getAttributeNames()]) document.documentElement.removeAttribute(name);
      const { mountStrip, preparePopOutDocument } = await import('/sessions-strip.js');
      const box = preparePopOutDocument(document, location.href);
      const load = () => fetch('/api/sessions', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' }).then((r) => r.json());
      mountStrip(box, { load, ask: async () => ({ ok: false, message: 'not in this check' }), doc: document, compact: true, popOut: false });
    }, token);
    await pop.getByRole('heading', { name: 'big-refactor' }).waitFor({ timeout: 8000 });
    const page = pop;
    stage = `${scheme}: Sessions pop-out window`;
    await page.waitForTimeout(150);
    results[scheme].push({ scene: 'Sessions pop-out window', failures: await page.evaluate(contrastFailures, null) });
  } finally {
    await pop.close();
  }
}

try {
  writeJsonAtomic(state, 'user.json', { schema: 1, level: 'handover' });
  reading('aaaaaaaa-0000-4000-8000-00000000000a', join(fixture, 'projects', 'big-refactor'), 320000, 6);
  reading('bbbbbbbb-0000-4000-8000-00000000000b', join(fixture, 'projects', 'small-fix'), 60000, 50);

  stage = 'start the host';
  child = fork(worker, [board], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, KFG_TEST_SMARTZONE_DIR: state } });
  const ready = await new Promise((resolve, reject) => {
    child.on('message', (m) => { if (m?.type === 'ready') resolve(m); });
    child.once('exit', () => reject(new Error('host closed')));
    setTimeout(() => reject(new Error('host start timed out')), 15000);
  });
  const { entry, executablePath } = browserSelection();
  const { chromium } = await import(pathToFileURL(entry).href);
  browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true, timeout: 15000 });
  let outbound = 0;
  let session;
  for (const scheme of ['light', 'dark']) {
    results[scheme] = [];
    const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 1280, height: 900 } });
    await context.route('**/*', (route) => (new URL(route.request().url()).origin === ready.origin ? route.continue() : (outbound++, route.abort())));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.name));
    if (!session) {
      stage = 'light: start screen';
      await page.goto(ready.launchUrl, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Create sample board' }).waitFor();
      await check(page, scheme, 'start screen');
      await page.getByRole('button', { name: 'Create sample board' }).click();
      await page.locator('#project-name').waitFor();
      session = await page.evaluate(() => Object.keys(sessionStorage).map((k) => [k, sessionStorage.getItem(k)]));
    } else {
      await page.goto(ready.origin, { waitUntil: 'domcontentloaded' });
      await page.evaluate((pairs) => { for (const [k, v] of pairs) sessionStorage.setItem(k, v); }, session);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#project-name').waitFor();
    }
    stage = scheme + ': the checker catches a known failure (negative control)';
    const control = await page.evaluate((check) => {
      const probe = document.createElement('p');
      probe.id = 'contrast-probe';
      probe.textContent = 'Low contrast probe';
      probe.style.cssText = 'color:#aaaaaa;background:#ffffff;font-size:16px';
      document.body.append(probe);
      const found = (0, eval)('(' + check + ')')('#contrast-probe');
      probe.remove();
      return found;
    }, contrastFailures.toString());
    assert.equal(control.length, 1, 'the checker must report the probe');
    assert.ok(control[0].ratio < 2.5);
    stage = scheme + ': the page follows the setting';
    const canvas = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.equal(canvas === 'rgb(250, 250, 250)', scheme === 'light', `${scheme} canvas is ${canvas}`);
    await scenes(page, scheme);
    await popOutScene(context, scheme, ready.origin, await page.evaluate(() => sessionStorage.getItem('kitflint.glance.session')));
    assert.deepEqual(errors, []);
    await context.close();
  }
  assert.equal(outbound, 0);
  const failing = Object.entries(results).flatMap(([scheme, list]) => list.filter((r) => r.failures.length).map((r) => ({ scheme, ...r })));
  console.log(JSON.stringify({ scenes: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.length])), failing }, null, 1));
  if (failing.length) { stage = 'contrast'; throw new Error('Contrast below WCAG 2.1 AA in ' + failing.length + ' scene(s)'); }
  console.log('contrast journey passed');
} catch (error) {
  console.error(`contrast journey failed at: ${stage}`);
  const sofar = Object.entries(results).flatMap(([scheme, list]) => list.filter((r) => r.failures.length).map((r) => ({ scheme, ...r })));
  if (stage !== 'contrast' && sofar.length) console.error(JSON.stringify({ failingSoFar: sofar }, null, 1));
  console.error(error?.message ?? error);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (child?.connected) child.send({ type: 'stop' });
  await new Promise((r) => setTimeout(r, 500));
  child?.kill();
  rmSync(fixture, { recursive: true, force: true });
}
