// Test helpers: a fresh private state folder per test, and the stripped GML-S01 fixtures in time order.
// No test touches the person's own settings, a real terminal or the network.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const fixtureDir = new URL('./fixtures/s01/', import.meta.url);

export function tempState(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartzone-'));
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  t?.after?.(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { SMARTZONE_STATE_DIR: dir, LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME } };
}

export function fixtures() {
  return readdirSync(fixtureDir).filter((f) => f.endsWith('.json')).sort()
    .map((name) => ({ name, ...JSON.parse(readFileSync(new URL(name, fixtureDir), 'utf8')) }));
}

export const nowOf = (fixture) => Date.parse(fixture.receivedAt);
