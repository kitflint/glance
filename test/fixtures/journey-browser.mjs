import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, win32 } from 'node:path';

// GML-14: the browser and Playwright chosen for the six journeys, on Windows, Linux and (on hold) macOS.
// Windows keeps the v0.1.0 rule: a canonical local drive path and chrome.exe. macOS and Linux need an absolute path
// that is already canonical, byte for byte, so no link or relative part can redirect it.

export const playwrightVersion = '1.62.1';
const posixBrowsers = new Set(['chrome', 'chromium', 'google-chrome', 'google-chrome-stable', 'chromium-browser',
  'Google Chrome', 'Chromium']);

/**
 * The viewport for a journey that runs at one width per run: desktop (1440 x 1000) by default, or narrow (390 x 844,
 * the width the other journeys check) with KFG_JOURNEY_WIDTH=narrow. Any other value is refused.
 */
export function journeyViewport() {
  const width = process.env.KFG_JOURNEY_WIDTH ?? 'desktop';
  assert(width === 'desktop' || width === 'narrow', 'KFG_JOURNEY_WIDTH must be desktop or narrow');
  return width === 'narrow' ? { width: 390, height: 844 } : { width: 1440, height: 1000 };
}

/** A canonical local file or folder named by an environment variable. */
export function localPath(value, kind) {
  let canonical;
  if (process.platform === 'win32') {
    assert(typeof value === 'string' && /^[a-z]:[\\/]/i.test(value), 'Required local Windows path');
    const normalized = win32.normalize(value);
    canonical = realpathSync.native(normalized);
    assert.equal(canonical.toLowerCase(), normalized.toLowerCase(), 'Expected canonical local path');
  } else {
    assert(typeof value === 'string' && value.startsWith('/') && !value.includes('\0'), 'Required absolute local path');
    assert.equal(posix.normalize(value), value, 'Expected a normalized path');
    canonical = realpathSync.native(value);
    assert.equal(canonical, value, 'Expected canonical local path (no link)');
  }
  const stat = lstatSync(canonical);
  assert(kind === 'directory' ? stat.isDirectory() : stat.isFile(), 'Incorrect local path type');
  return canonical;
}

/**
 * The Playwright entry and the browser: KFG_PLAYWRIGHT_ROOT names either a `playwright` package with
 * `playwright-core` beside it, or a `playwright-core` package installed on its own (O1: CI and Docker install an
 * exact-pinned playwright-core outside the lockfile). KFG_CHROME_EXECUTABLE names Chrome or Chromium.
 */
export function browserSelection() {
  const root = localPath(process.env.KFG_PLAYWRIGHT_ROOT, 'directory');
  const executablePath = localPath(process.env.KFG_CHROME_EXECUTABLE, 'file');
  if (process.platform === 'win32') assert.equal(basename(executablePath).toLowerCase(), 'chrome.exe');
  else assert(posixBrowsers.has(basename(executablePath)), 'Expected a Chrome or Chromium executable');
  const own = JSON.parse(readFileSync(localPath(join(root, 'package.json'), 'file'), 'utf8'));
  const packages = own.name === 'playwright-core' ? [[root, 'playwright-core']]
    : [[root, 'playwright'], [join(dirname(root), 'playwright-core'), 'playwright-core']];
  for (const [folder, name] of packages) {
    const pkg = JSON.parse(readFileSync(localPath(join(folder, 'package.json'), 'file'), 'utf8'));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, playwrightVersion);
  }
  return { entry: localPath(join(root, 'index.mjs'), 'file'), executablePath };
}
