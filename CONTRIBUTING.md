# Contributing

Keep each change scoped to a reproducible problem or a clearly described workflow. Use a disposable local board and synthetic data. Preserve failed results and report the command, runtime version and scope actually checked. When changing a dependency, update and review the package lock, license and bundled notices together.

## Local checks

Use Windows x64 with a local NTFS directory, or Linux x64 (glibc) with a private folder in your home folder, with Node.js 24, from 24.22.1 up, and npm 12.2.2. Follow the dependency setup in the [Quickstart](docs/QUICKSTART.md). The typecheck command is:

~~~sh
npm run typecheck
~~~

Run the full serial suite, every file matching `test/*.test.ts`, from the app directory:

~~~sh
npm run test:all
~~~

The package's `npm test` script runs the smaller board, store and host subset. Use `npm run test:all` when reporting the full suite. Some cases run only on one system and are reported as skipped on the other.

**Linux test variables.** `.github/workflows/ci.yml` shows the full Linux set-up.

- **`KFG_KEYRING_EXPECT`:** states which keyring the run should find, so the vault test checks that the result matches.
  - `none`: no session bus.
  - `secret-service`: an unlocked GNOME Keyring, for example started with `dbus-run-session` and `gnome-keyring-daemon --unlock`.
- **`KFG_FOREIGN_PARENT_BOARD`:** a board folder of yours inside a folder owned by another account, such as `nobody`. It runs the check that Glance refuses such a parent. It needs `sudo` to set up, so leave it unset if you can't.

Optional browser journeys use a separately installed local Playwright package directory and Chrome executable. Point `KFG_PLAYWRIGHT_ROOT` and `KFG_CHROME_EXECUTABLE` at the installations you intend to use. These variables are for the process you run the journeys from. The scripts have no browser download or discovery fallback. Set `KFG_JOURNEY_WIDTH=narrow` to run the review and security journeys at a 390-pixel width.

~~~powershell
$env:KFG_PLAYWRIGHT_ROOT = "D:/Tools/browser-check/node_modules/playwright"
$env:KFG_CHROME_EXECUTABLE = "C:/Tools/Chrome/chrome.exe"
node test/journey.mjs
~~~

~~~sh
npm install --no-save --ignore-scripts --prefix "$HOME/pw" playwright-core@1.62.1
KFG_PLAYWRIGHT_ROOT="$HOME/pw/node_modules/playwright-core" KFG_CHROME_EXECUTABLE=/opt/google/chrome/chrome node test/journey.mjs
~~~

**Test-only tools.** Playwright is the only test-only tool, and it is not in `package.json` or the lockfile. On Linux, CI and Docker install exactly `playwright-core@1.62.1` into a separate folder with `npm install --no-save --ignore-scripts --prefix <folder> playwright-core@1.62.1`, then point `KFG_PLAYWRIGHT_ROOT` at `<folder>/node_modules/playwright-core` and `KFG_CHROME_EXECUTABLE` at Chrome or Chromium (for example `/opt/google/chrome/chrome`). The journeys refuse any other Playwright version. Do not add a test-only tool to the lockfile.

The existing targeted scripts are `test/review-journey.mjs`, `test/security-journey.mjs`, `test/github-journey.mjs`, `test/github-publication-journey.mjs` and `test/public-journey.mjs`. Use only local synthetic fixtures. A fixture's success marker does not establish live provider behavior, named assistant-client compatibility or public release. On Linux, Chrome's sandbox needs unprivileged user namespaces; Ubuntu 24.04 and later restrict them through AppArmor, so CI turns that restriction off for the run. Report any timeout, incomplete capture or unconfirmed shutdown alongside the observed results. See [Compatibility](docs/COMPATIBILITY.md) for the recorded scope.

**Package build.** `npm run build` compiles `src/` to plain JavaScript in `dist/` with the project's own TypeScript, rewriting `.ts` imports to `.js`. `node test/package-check.mjs` rebuilds, compares `npm pack --dry-run` with the allowed file list, packs, unpacks and starts the packed `dist/main.js`. Add `--npx` to also install the package file offline and run `npx --offline kitflint-glance`. Use `--tgz <file>` on a system without npm. The owner publishes the package to npm by hand, from the package file that GitHub's run tested and kept. No workflow publishes it and no token is stored on GitHub. Publishing needs the owner's separate approval each time.

## Board interface

Module callers can use [openBoard(root)](src/board.ts) with the selected absolute local directory. Supply the board ID and expected saved version for edits, and close the Board when finished. The shared Board handles validation, persistence, recovery and export. The HTTP host authenticates browser requests, and the local browser session provides dedicated review and backup-only export actions.

Use the issue forms for ordinary bugs and feature requests where they are available. Provide versions, your system (Windows, or the Linux distribution and version) and reproduction using synthetic data. See [Security](SECURITY.md) before sharing anything sensitive.

[Back to README](README.md)
