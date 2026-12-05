// GML-U01: one-command start. `npm start` with no folder uses a per-user default board folder, opens the browser when
// run in a terminal, and says in plain words what is happening. Every function here takes its inputs as arguments, so
// tests never touch the real environment, home folder or desktop.
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { ensurePrivateFolder, posixChainView, type ChainView } from './platform.ts';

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
 * Makes the default board folder if it is missing. Windows: a plain mkdir under %LOCALAPPDATA%, whose per-user access
 * list the new folders inherit; the result must be a real folder, not a link. POSIX: one segment at a time with mode
 * 0700 under the chain rule shared with the lock folder (R017 F6).
 */
export function ensureBoardFolder(folder: string, windows: boolean, view?: ChainView): boolean {
  if (windows) {
    try {
      mkdirSync(folder, { recursive: true });
      const info = lstatSync(folder);
      return info.isDirectory() && !info.isSymbolicLink();
    } catch {
      return false;
    }
  }
  return ensurePrivateFolder(folder, view ?? posixChainView());
}

/** The system browser opener for a link: an argument list, never a shell command line. */
export function openerCommand(link: string, windows: boolean): { command: string; args: string[] } {
  return windows
    ? { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', link] }
    : { command: 'xdg-open', args: [link] };
}

/** Starts the opener detached, with no shell and no output. Resolves false if it could not be started. */
export function openBrowser(link: string, windows: boolean): Promise<boolean> {
  const { command, args } = openerCommand(link, windows);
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
  const opening = input.opening === 'opening' ? 'Opening your browser…'
    : input.opening === 'skipped' ? 'Browser not opened (--no-open).' : 'Glance could not open your browser.';
  return {
    stdout: ['Glance is running.', folder, opening, 'If the browser did not open, open this link in it: ' + input.launchUrl, stop].join('\n') + '\n',
    stderr: '',
  };
}
