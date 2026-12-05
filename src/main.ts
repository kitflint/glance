import { homedir } from 'node:os';
import { startHost } from './host.ts';
import { isWindows, looksLikeRoot, messages, startSupported } from './platform.ts';
import { defaultBoardFolder, ensureBoardFolder, openBrowser, parseStartArgs, startText } from './start.ts';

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
    console.error('Choose a folder instead: ' + messages.usage);
    process.exitCode = 1;
  } else {
    try {
      const host = await startHost(root);
      const stop = () => { void host.stop().catch(() => { process.exitCode = 1; }); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        const terminal = process.stdout.isTTY === true;
        const opening = !terminal ? 'skipped' : !args.open ? 'skipped'
          : await openBrowser(host.launchUrl, isWindows) ? 'opening' : 'not-opened';
        const text = startText({ terminal, root, isDefault, opening, launchUrl: host.launchUrl, origin: host.origin });
        process.stdout.write(text.stdout);
        if (text.stderr) process.stderr.write(text.stderr);
        await host.closedPromise;
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    } catch {
      console.error('Glance could not start or confirm shutdown.');
      process.exitCode = 1;
    }
  }
}
