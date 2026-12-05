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
let child, context, stage = 'prepare synthetic sessions';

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
  child = fork(worker, [board], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, KFG_TEST_SMARTZONE_DIR: state } });
  const ready = await new Promise((resolve, reject) => {
    child.on('message', (m) => { if (m?.type === 'ready') resolve(m); });
    child.once('exit', () => reject(new Error('host closed')));
    setTimeout(() => reject(new Error('host start timed out')), 15000);
  });

  stage = 'open Glance in the sandboxed browser';
  const { entry, executablePath } = browserSelection();
  const { chromium } = await import(pathToFileURL(entry).href);
  context = await chromium.launchPersistentContext(join(fixture, 'chrome-profile'), {
    executablePath, chromiumSandbox: true, headless: true, serviceWorkers: 'block', viewport: { width: 1440, height: 1000 }, timeout: 15000,
  });
  let outbound = 0;
  await context.route('**/*', (route) => (new URL(route.request().url()).origin === ready.origin ? route.continue() : (outbound++, route.abort())));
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

  stage = 'the leaving-soon pop-up and its button say what really happens';
  const popup = strip.getByRole('group', { name: 'Leaving soon: big-refactor' });
  await popup.getByText('Leaving soon? Hand over now for about 1× a normal message, or pay up to about 40× after the cache expires.').waitFor();
  await popup.getByRole('button', { name: 'Save cheap handover now' }).click();
  await popup.getByText(/^Saved\. SmartZone asks for the handover when the current turn ends/).waitFor();
  assert.equal(existsSync(join(state, 'requests', ids[0] + '.json')), true);

  stage = 'keyboard: tiles take focus, and Keep working dismisses the pop-up';
  await page.keyboard.press('Tab');
  await big.locator('.session-card').focus();
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.session-tile')?.dataset.sessionId), ids[0]);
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

  stage = 'at 390 px the tiles scroll sideways and nothing overflows the page';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, view: innerWidth, list: getComputedStyle(document.querySelector('.session-tiles')).overflowX }));
  assert.ok(widths.page <= widths.view, `page wider than the viewport: ${widths.page} > ${widths.view}`);
  assert.equal(widths.list, 'auto');

  assert.deepEqual(errors, []);
  assert.equal(outbound, 0);
  console.log('sessions journey passed');
} catch (error) {
  console.error(`sessions journey failed at: ${stage}`);
  console.error(error?.message ?? error);
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  if (child?.connected) child.send({ type: 'stop' });
  await new Promise((r) => setTimeout(r, 500));
  child?.kill();
  rmSync(fixture, { recursive: true, force: true });
}
