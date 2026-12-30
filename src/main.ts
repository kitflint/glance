#!/usr/bin/env node
import { lstatSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { startHost, startRefusals } from './host.ts';
import { chmodHint, isWindows, looksLikeRoot, messages, posixOwnerHome, startSupported } from './platform.ts';
import { boardFolderHint, defaultBoardFolder, ensureBoardFolder, openBrowser, parseStartArgs, removeWhenClosed, startText, stopText, sweepLaunchPages, writeLaunchPage } from './start.ts';

/** Linux (GML-U01 Fable return): launch pages go in the home folder itself, where a snap browser can read them. */
function launchPageHome(): string | undefined {
  try { return posixOwnerHome(userInfo().homedir); } catch { return undefined; }
}

const args = parseStartArgs(process.argv.slice(2));
if (!startSupported()) {
  console.error(messages.unsupported);
  process.exitCode = 1;
} else if (!args || (args.root !== undefined && !looksLikeRoot(args.root))) {
  console.error(messages.usage);
  process.exitCode = 1;
} else {
  // GML-U01: with no --root, use the per-user default board folder, made private if missing.
  const isDefault = args.root === undefined;
  const root = args.root ?? defaultBoardFolder(process.env, homedir(), isWindows);
  if (root === undefined || (isDefault && !ensureBoardFolder(root, isWindows))) {
    console.error('Glance could not prepare its default board folder' + (root ? ' at ' + root : '') + '.');
    if (root && !isWindows) {
      // R170 C13: a folder that cannot be read gives no hint, never a stack trace.
      let hint = '';
      try {
        const info = lstatSync(root, { throwIfNoEntry: false });
        hint = boardFolderHint(info && { isDirectory: info.isDirectory(), mode: info.mode }, chmodHint(root, 'folder').replace('g-w,o-w', 'go-rwx'));
      } catch {
        hint = '';
      }
      if (hint) console.error(hint);
    }
    console.error('Choose a folder instead: ' + messages.usage);
    process.exitCode = 1;
  } else {
    let started = false;
    try {
      const host = await startHost(root);
      started = true;
      const stop = () => { void host.stop().catch(() => { process.exitCode = 1; }); };
      let interrupted = false;
      const interrupt = () => { interrupted = true; stop(); };
      process.once('SIGINT', interrupt);
      process.once('SIGTERM', stop);
      try {
        const terminal = process.stdout.isTTY === true;
        let opening: 'opening' | 'not-opened' | 'skipped' = 'skipped';
        if (terminal && args.open) {
          if (isWindows) opening = await openBrowser(host.launchUrl, true, process.env.SystemRoot) ? 'opening' : 'not-opened';
          else {
            // The opener gets a private page that holds the link, never the link itself (R055 F1).
            const home = launchPageHome();
            if (home) sweepLaunchPages(home);
            const page = home ? writeLaunchPage(home, host.launchUrl) : undefined;
            opening = page && await openBrowser(page.file, false) ? 'opening' : 'not-opened';
            if (page) removeWhenClosed(host.closedPromise, page.remove);
          }
        }
        const text = startText({ terminal, root, isDefault, opening, launchUrl: host.launchUrl, origin: host.origin });
        process.stdout.write(text.stdout);
        if (text.stderr) process.stderr.write(text.stderr);
        await host.closedPromise;
        const end = stopText({ terminal, expired: host.launchExpired(), interrupted });
        const output = terminal ? process.stdout : process.stderr;
        output.once('error', () => {}); // A reader that has gone away does not change the exit code.
        output.write(end.stdout + end.stderr);
      } finally {
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', stop);
      }
    } catch (error) {
      // R153: a refused start says why, but only with one of startHost's fixed texts; deeper messages may hold a path.
      const fixed: readonly string[] = Object.values(startRefusals);
      const refusal = !started && error instanceof Error && fixed.includes(error.message) ? error.message : undefined;
      console.error(refusal ?? 'Glance could not start or confirm shutdown.');
      process.exitCode = 1;
    }
  }
}
