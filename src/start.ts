// GML-U01: one-command start. `npm start` with no folder uses a per-user default board folder, opens the browser when
// run in a terminal, and says in plain words what is happening. Every function here takes its inputs as arguments, so
// tests never touch the real environment, home folder or desktop.
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { ensurePrivateFolder, posixChainView, sameCanonicalFor, verifyPosixChain, type ChainView } from './platform.ts';

export type StartArgs = { root?: string; open: boolean };

/** Parses the start arguments: optional `--root <folder>` and optional `--no-open`, once each, in any order. */
export function parseStartArgs(argv: readonly string[]): StartArgs | undefined {
  const parsed: StartArgs = { open: true };
  let seenRoot = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-open' && parsed.open) parsed.open = false;
    else if (arg === '--root' && !seenRoot && i + 1 < argv.length && argv[i + 1] !== '' && !argv[i + 1].startsWith('--')) {
      seenRoot = true;
      parsed.root = argv[i + 1];
      i += 1;
    } else return undefined;
  }
  return parsed;
}

const drivePath = /^[a-z]:\\/i;

/** The per-user default board folder, or undefined when the environment gives no safe absolute base. */
export function defaultBoardFolder(env: Record<string, string | undefined>, home: string, windows: boolean): string | undefined {
  if (windows) {
    const base = env.LOCALAPPDATA;
    if (!base || !drivePath.test(base) || base.includes('\0')) return undefined;
    return win32.join(base, 'KitFlint', 'Glance', 'Board');
  }
  const xdg = env.XDG_DATA_HOME;
  const base = xdg && xdg.startsWith('/') && !xdg.includes('\0') ? xdg
    : home.startsWith('/') && !home.includes('\0') ? posix.join(home, '.local', 'share') : undefined;
  if (!base) return undefined;
  const folder = posix.normalize(posix.join(base, 'kitflint-glance', 'board')).replace(/\/+$/, '');
  return folder === '' || folder === '/' ? undefined : folder;
}

/**
 * Makes the default board folder if it is missing. Windows (R055 F2): one segment at a time from the drive root, with
 * a non-recursive mkdir; every existing segment must be a real folder, not a link or junction, whose real path is the
 * same path (the store's own root rule), so nothing is ever created through a redirect. New folders inherit
 * %LOCALAPPDATA%'s per-user access list. POSIX: one segment at a time with mode 0700 under the chain rule shared with
 * the lock folder (R017 F6), and the board folder itself must be 0700 even if it already existed (R055 F4).
 */
export function ensureBoardFolder(folder: string, windows: boolean, view?: ChainView): boolean {
  if (windows) {
    if (!drivePath.test(folder) || win32.normalize(folder) !== folder || folder.endsWith('\\')) return false;
    const [drive, ...segments] = folder.split('\\');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
    for (let count = 1; count <= segments.length; count += 1) {
      const path = drive + '\\' + segments.slice(0, count).join('\\');
      try {
        mkdirSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      }
      try {
        const info = lstatSync(path);
        if (!info.isDirectory() || info.isSymbolicLink() || !sameCanonicalFor(true, path, realpathSync.native(path))) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
  // R170 C13: a folder in the chain that cannot be read (lstat EACCES) means "could not prepare", never a throw.
  try {
    const chain = view ?? posixChainView();
    if (!ensurePrivateFolder(folder, chain)) return false;
    const info = chain.lstat(folder);
    return info !== undefined && info.isDirectory && !info.isSymbolicLink && (info.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/** Glance's own launch link: the only thing the opener is ever given (R055 F3). */
export const launchLinkPattern = /^http:\/\/127\.0\.0\.1:\d{1,5}\/#launch=[A-Za-z0-9_-]+$/;

/**
 * The system browser opener: an argument list, never a shell command line. Windows runs rundll32 by absolute path
 * from the system folder (R055 F3). Linux is handed the path of a private launch file, never the link itself, so the
 * one-use code does not appear in process command lines that other local users can read (R055 F1).
 */
export function openerCommand(target: string, windows: boolean, systemRoot?: string): { command: string; args: string[] } {
  const root = systemRoot && /^[a-z]:\\[^"]*$/i.test(systemRoot) ? systemRoot.replace(/\\+$/, '') : 'C:\\Windows';
  return windows
    ? { command: root + '\\System32\\rundll32.exe', args: ['url.dll,FileProtocolHandler', target] }
    : { command: 'xdg-open', args: [target] };
}

/** The launch folder's name in the home folder: visible, because a snap browser reads no hidden path there. */
const launchFolderPrefix = 'kitflint-glance-open-';
const launchFolderName = /^kitflint-glance-open-[A-Za-z0-9]{6}$/;

/**
 * Linux (R055 F1; GML-U01 Fable return): writes a 0600 page that moves the browser on to the launch link, in a new
 * 0700 folder with a visible name directly in the home folder, and returns its path and a remover. Ubuntu's default
 * Firefox is a snap, which can read non-hidden files in the home folder but no hidden folder there and not the
 * system /tmp. The home folder must already exist and pass the POSIX chain rule (owned by the user, not writable by
 * others); it is never created. The link is checked first, so the page holds nothing else. Undefined when it cannot
 * be written safely.
 */
export function writeLaunchPage(home: string, link: string, view?: ChainView): { file: string; remove: () => void } | undefined {
  if (!launchLinkPattern.test(link) || !home.startsWith('/') || posix.normalize(home) !== home || home === '/' || home.endsWith('/')) return undefined;
  const segments = home.slice(1).split('/');
  if (segments.some((segment) => segment.startsWith('.'))) return undefined;
  const chainView = view ?? posixChainView();
  if (!verifyPosixChain(segments, chainView).ok) return undefined;
  try {
    const folder = mkdtempSync(home + '/' + launchFolderPrefix);
    const info = chainView.lstat(folder);
    if (!info?.isDirectory || info.isSymbolicLink || info.uid !== chainView.uid || (info.mode & 0o077) !== 0) {
      rmSync(folder, { recursive: true, force: true });
      return undefined;
    }
    const file = folder + '/launch.html';
    writeFileSync(file, '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">'
      + '<meta http-equiv="refresh" content="0;url=' + link + '"><title>Opening Glance</title>'
      + '<p><a href="' + link + '">Open Glance</a></p>\n', { mode: 0o600, flag: 'wx' });
    return { file, remove: () => { try { rmSync(folder, { recursive: true, force: true }); } catch { /* best effort */ } } };
  } catch {
    return undefined;
  }
}

/**
 * Removes launch folders a killed run left in the home folder (GML-U01 Fable return). Only a real folder (never a
 * link) with the exact generated name, owned by this user, older than `maxAgeMs`, and holding nothing but
 * launch.html, is removed. Anything else is left alone. Best effort: it never throws.
 */
export function sweepLaunchPages(home: string, now = Date.now(), maxAgeMs = 600_000): void {
  const uid = process.getuid?.();
  let names: string[];
  try { names = readdirSync(home); } catch { return; }
  for (const name of names) {
    if (!launchFolderName.test(name)) continue;
    const folder = home + '/' + name;
    try {
      const info = lstatSync(folder);
      if (!info.isDirectory() || info.isSymbolicLink() || (uid !== undefined && info.uid !== uid) || now - info.mtimeMs <= maxAgeMs) continue;
      const entries = readdirSync(folder);
      if (entries.some((entry) => entry !== 'launch.html')) continue;
      if (entries.length && !lstatSync(folder + '/launch.html').isFile()) continue;
      rmSync(folder, { recursive: true, force: true });
    } catch { /* left alone */ }
  }
}

/** The only Linux opener target: a launch page in a folder made by writeLaunchPage, with no hidden folder on the way. */
const launchPagePattern = /^(\/[^/.][^/]*)+\/kitflint-glance-open-[A-Za-z0-9]{6}\/launch\.html$/;

/**
 * Removes the launch page after `ms`, or when the host closes, whether closing succeeded or failed. Both outcomes are
 * handled, so a failed close never becomes an unhandled rejection (R056 Minor 1).
 */
export function removeWhenClosed(closed: Promise<unknown>, remove: () => void, ms = 120_000): void {
  const timer = setTimeout(remove, ms);
  timer.unref();
  const done = () => { clearTimeout(timer); remove(); };
  closed.then(done, done);
}

/**
 * The extra line printed when the Linux default folder could not be prepared: the chmod hint only when the folder
 * exists and others can use it, the real cause in that case (R056 Minor 2). Empty otherwise.
 */
export function boardFolderHint(info: { isDirectory: boolean; mode: number } | undefined, hint: string): string {
  return info?.isDirectory && (info.mode & 0o077) !== 0 ? 'It must be a folder only you can use (mode 0700). ' + hint : '';
}

/** Starts the opener detached, with no shell and no output. Resolves false if it could not be started. */
export function openBrowser(target: string, windows: boolean, systemRoot?: string): Promise<boolean> {
  if (windows ? !launchLinkPattern.test(target) : !launchPagePattern.test(target)) return Promise.resolve(false);
  const { command, args } = openerCommand(target, windows, systemRoot);
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { shell: false, detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    } catch {
      resolve(false);
    }
  });
}

export type StartTextInput = {
  terminal: boolean; root: string; isDefault: boolean; opening: 'opening' | 'not-opened' | 'skipped';
  launchUrl: string; origin: string;
};

/**
 * What Glance prints once it is running. In a terminal everything goes to stdout, including the one-use launch link.
 * When stdout is piped, stdout carries only the origin (as before) and the plain words go to stderr without the link.
 */
export function startText(input: StartTextInput): { stdout: string; stderr: string } {
  const folder = 'Board folder: ' + input.root + (input.isDefault ? ' (default)' : '');
  const stop = 'To stop Glance, press Ctrl+C here or choose Quit on the page.';
  if (!input.terminal) return { stdout: input.origin + '\n', stderr: ['Glance is running.', folder, stop].join('\n') + '\n' };
  const opening = input.opening === 'opening' ? 'Trying to open your browser…'
    : input.opening === 'skipped' ? 'Browser not opened (--no-open).' : 'Glance could not open your browser.';
  const link = (input.opening === 'opening' ? 'If the browser did not open, open this link in it: ' : 'Open this link in your browser: ') + input.launchUrl;
  const once = 'The link works once, and only for two minutes. If it is not opened in that time, Glance stops.';
  return { stdout: ['Glance is running.', folder, opening, link, once, stop].join('\n') + '\n', stderr: '' };
}

/**
 * GML-U17: what Glance prints once it has stopped, and why. Piped, it goes to stderr: stdout carries only the origin.
 * GML-U18: a terminal writes ^C itself after Ctrl+C, so the text then starts on a new line.
 */
export function stopText(input: { terminal: boolean; expired: boolean; interrupted?: boolean }): { stdout: string; stderr: string } {
  const text = (input.expired
    ? 'The launch link was not used within two minutes, so Glance has stopped. Start it again for a new link.'
    : 'Glance has stopped.') + '\n';
  return input.terminal ? { stdout: (input.interrupted ? '\n' : '') + text, stderr: '' } : { stdout: '', stderr: text };
}
