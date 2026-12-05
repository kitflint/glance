// GML-U05: the board updates itself. A real MCP write process changes the board while Glance is open; the page shows
// the change without a click, never overwrites an open draft, and stops checking while the tab is hidden. Every request
// outside the local host is blocked.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { browserSelection } from './fixtures/journey-browser.mjs';

const worker = fileURLToPath(new URL('./fixtures/host-worker.ts', import.meta.url));
const mcpMain = fileURLToPath(new URL('../src/mcp-main.ts', import.meta.url));
const fixture = mkdtempSync(join(realpathSync.native(tmpdir()), 'glance-live-journey-'));
const board = join(fixture, 'board');
const state = join(fixture, 'state');
mkdirSync(board);
mkdirSync(state, { mode: 0o700 });
let child, context, client, stage = 'start the host';

/** One goal change through the real MCP server with --allow-writes, bound to the version it just read. */
async function assistantSetsGoal(goal) {
  const overview = await client.callTool({ name: 'glance_read_overview', arguments: {} }, { timeout: 8000 });
  const { boardId, version } = overview.structuredContent;
  const result = await client.callTool({ name: 'glance_update_board', arguments: {
    boardId, expectedVersion: version, operation: { type: 'project.edit', fields: { goal } },
  } }, { timeout: 8000 });
  assert.equal(result.isError ?? false, false, JSON.stringify(result));
}

try {
  child = fork(worker, [board], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, KFG_TEST_SMARTZONE_DIR: state } });
  const ready = await new Promise((resolve, reject) => {
    child.on('message', (m) => { if (m?.type === 'ready') resolve(m); });
    child.once('exit', () => reject(new Error('host closed')));
    setTimeout(() => reject(new Error('host start timed out')), 15000);
  });

  stage = 'open Glance and create a blank board';
  const { entry, executablePath } = browserSelection();
  const { chromium } = await import(pathToFileURL(entry).href);
  context = await chromium.launchPersistentContext(join(fixture, 'chrome-profile'), {
    executablePath, chromiumSandbox: true, headless: true, serviceWorkers: 'block', viewport: { width: 1280, height: 900 }, timeout: 15000,
  });
  let outbound = 0;
  let boardReads = 0;
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ready.origin) { outbound++; return route.abort(); }
    if (url.pathname === '/api/board') boardReads++;
    return route.continue();
  });
  const page = context.pages()[0] ?? await context.newPage();
  const errors = [];
  let nativeDialogs = 0;
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('dialog', (d) => { nativeDialogs++; void d.dismiss(); });
  await page.goto(ready.launchUrl, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Project name', { exact: true }).fill('Live board');
  await page.getByRole('button', { name: 'Create blank board', exact: true }).click();
  await page.getByRole('heading', { name: 'Live board', exact: true }).waitFor();

  stage = 'connect a real MCP write process to the same board';
  client = new Client({ name: 'glance-live-journey', version: '0.1.0' }, { versionNegotiation: { mode: 'legacy' } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcpMain, '--root', board, '--allow-writes'], stderr: 'ignore' }), { timeout: 10000 });

  stage = 'an assistant change appears without a click, with the Updated note';
  await assistantSetsGoal('Changed by an assistant');
  await page.locator('#project-goal').filter({ hasText: /^Changed by an assistant$/ }).waitFor({ timeout: 10000 });
  await page.getByText(/^Updated: the saved board changed to revision \d+\.$/).waitFor();

  stage = 'an open draft is never overwritten; saving shows the compare screen';
  await page.getByRole('button', { name: 'Edit project', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Edit project' });
  await form.getByLabel('Goal', { exact: true }).fill('My own draft goal');
  await assistantSetsGoal('Second assistant change');
  await form.getByText(/^The saved board changed while you were editing \(revision \d+\)\./).waitFor({ timeout: 10000 });
  await page.waitForTimeout(4500); // one more check: the draft still stands
  assert.equal(await form.getByLabel('Goal', { exact: true }).inputValue(), 'My own draft goal');
  await form.getByRole('button', { name: 'Save changes', exact: true }).click();
  await form.getByRole('heading', { name: 'This board changed', exact: true }).waitFor();
  await form.getByText('Second assistant change', { exact: false }).waitFor();
  await form.getByRole('button', { name: 'Reapply draft', exact: true }).click();
  assert.equal(await form.getByLabel('Goal', { exact: true }).inputValue(), 'My own draft goal');
  await form.getByRole('button', { name: 'Save changes', exact: true }).click();
  await form.waitFor({ state: 'hidden' });
  await page.locator('#project-goal').filter({ hasText: /^My own draft goal$/ }).waitFor();

  stage = 'checking stops while the tab is hidden and resumes at once when visible';
  const setVisibility = (value) => page.evaluate((v) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  await setVisibility('hidden');
  await page.waitForTimeout(500);
  const hiddenStart = boardReads;
  await assistantSetsGoal('Changed while hidden');
  await page.waitForTimeout(9000);
  assert.equal(boardReads, hiddenStart, 'no board reads while hidden');
  assert.equal(await page.locator('#project-goal').textContent(), 'My own draft goal');
  await setVisibility('visible');
  await page.locator('#project-goal').filter({ hasText: /^Changed while hidden$/ }).waitFor({ timeout: 3000 });
  assert.ok(boardReads > hiddenStart);

  assert.deepEqual(errors, []);
  assert.equal(nativeDialogs, 0);
  assert.equal(outbound, 0);
  console.log('live journey passed');
} catch (error) {
  console.error(`live journey failed at: ${stage}`);
  console.error(error?.message ?? error);
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
  await context?.close().catch(() => {});
  if (child?.connected) child.send({ type: 'stop' });
  await new Promise((r) => setTimeout(r, 500));
  child?.kill();
  rmSync(fixture, { recursive: true, force: true });
}
