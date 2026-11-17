import { posix, win32 } from 'node:path';

// Every operating-system difference lives here (GML-06 design). The Windows branches keep the
// v0.1.0 logic and messages unchanged; macOS and Linux get checks that are at least as strict.
// Pure helpers take an explicit `windows` flag so both branches can be unit-tested on any system.

export const isWindows = process.platform === 'win32';

export type PlatformId = 'win32-x64' | 'darwin-arm64' | 'darwin-x64' | 'linux-x64';

function glibcRuntime(): boolean {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return typeof header?.glibcVersionRuntime === 'string' && header.glibcVersionRuntime.length > 0;
}

/** The supported platform, or undefined. */
export function currentPlatform(): PlatformId | undefined {
  const id = process.platform + '-' + process.arch;
  if (id === 'win32-x64' || id === 'darwin-arm64' || id === 'darwin-x64') return id;
  if (id === 'linux-x64' && glibcRuntime()) return id;
  return undefined;
}

/** Start-up gate for macOS and Linux. Windows always passes, as in v0.1.0. */
export function startSupported(): boolean {
  return isWindows || currentPlatform() !== undefined;
}

/** The path module used for board paths. */
export const boardPath = isWindows ? win32 : posix;

export const messages = isWindows ? {
  usage: 'Usage: npm start -- --root <absolute local Windows directory>',
  badRoot: 'Select an absolute local Windows directory.',
  unsupported: 'This system is not supported.', // never shown: Windows is not gated
} : {
  usage: 'Usage: npm start -- --root <absolute local directory>',
  badRoot: 'Select an absolute local directory.',
  unsupported: 'This system is not supported. Glance runs on Windows x64, macOS and Linux x64 (glibc).',
};

const posixMaxRootBytes = 1024;
const driveLetter = /^[a-z]:[\\/]/i;

/** The quick shape check used before start-up (the v0.1.0 main.ts check on Windows). */
export function looksLikeRootFor(windows: boolean, value: string): boolean {
  return windows ? driveLetter.test(value) : value.startsWith('/');
}

/**
 * Full syntax check of a board root, with no filesystem access.
 * Windows: the v0.1.0 rule (drive letter, no further ':', no NUL, no segment ending in '.' or ' ').
 * POSIX: absolute, no NUL, at most 1024 bytes, not '/', no empty, '.' or '..' segments
 * (one trailing '/' is allowed).
 */
export function validRootSyntaxFor(windows: boolean, value: string): boolean {
  if (typeof value !== 'string') return false;
  if (windows) {
    return driveLetter.test(value) && !value.slice(2).includes(':') && !value.includes('\0') &&
      !value.slice(3).split(/[\\/]/).some((part) => /[. ]$/.test(part));
  }
  if (!value.startsWith('/') || value.includes('\0') || Buffer.byteLength(value) > posixMaxRootBytes) return false;
  const trimmed = value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
  if (trimmed === '/') return false;
  return trimmed.slice(1).split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/**
 * Splits a syntactically valid root into its filesystem root, the normalized root and its segments.
 * The Windows branch is the v0.1.0 store logic unchanged.
 */
export function rootPartsFor(windows: boolean, selected: string): { drive: string; root: string; segments: string[] } {
  if (windows) {
    const normalized = win32.normalize(selected);
    const drive = win32.parse(normalized).root;
    const root = normalized === drive ? drive : normalized.replace(/\\+$/, '');
    return { drive, root, segments: root.slice(drive.length).split('\\').filter(Boolean) };
  }
  const root = selected.length > 1 && selected.endsWith('/') ? selected.slice(0, -1) : selected;
  return { drive: '/', root, segments: root.slice(1).split('/') };
}

export const looksLikeRoot = (value: string): boolean => looksLikeRootFor(isWindows, value);
export const validRootSyntax = (value: string): boolean => validRootSyntaxFor(isWindows, value);
export const rootParts = (selected: string): { drive: string; root: string; segments: string[] } =>
  rootPartsFor(isWindows, selected);
