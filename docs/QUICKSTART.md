# Quickstart

**v0.3.1 · Windows x64 and Linux x64.** macOS isn't supported yet; Glance won't start there.

| System | You need |
| --- | --- |
| Windows | Windows x64, Node.js 24, from **24.22.1** up, npm **12.2.2** for the source archive, and a writable directory on a local NTFS volume outside synchronization folders. |
| Linux | Linux x64 with glibc, such as Ubuntu, Debian or Fedora, plus Node.js 24, from **24.22.1** up, and npm **12.2.2** for the source archive. Use a private folder inside your home folder on a local filesystem. See [Linux notes](#linux-notes). Linux with musl, such as Alpine, is not supported. |

Choose one separate empty directory for each new board or restore. Replace the example paths with absolute paths you control.

## Start from npm

You need Windows x64 or Linux x64 (glibc) and Node.js 24, from **24.22.1** up. Start Glance with one command:

~~~sh
npx kitflint-glance
~~~

Glance keeps its board in a private per-user folder (`%LOCALAPPDATA%\KitFlint\Glance\Board` on Windows, `~/.local/share/kitflint-glance/board` on Linux), makes it if it is missing, and opens your browser. Opening the browser by itself was checked on Windows; it is not tested on Ubuntu yet. Add `--no-open` to skip the browser. To stop Glance, press Ctrl+C in that terminal or choose **Quit** on the page.

To keep a board somewhere else, use `npx kitflint-glance --root` with the folder's absolute path. The folder rules and the next steps are in [Open a board](#open-a-board).

For v0.3.0, an install from the npm registry was not tested before the release. After the package was published there, `npx kitflint-glance@0.3.0` was started once from the registry on Windows 11 and once on Linux in a Debian 12 container, with npm 12.2.2; each time the board page answered. v0.3.1 was not started from the registry before its own release. To run Glance from the source archive instead, go on with the next section.

## Prepare the source directory

In the source-package layout, the directory you enter contains, among other files, `package.json`, `package-lock.json`, `README.md`, `src/`, `web/`, `smartzone/`, `test/`, `docs/`, `LICENSE` and `THIRD-PARTY-NOTICES.md`. Node, browsers and installed dependencies are external to that archive. Keep the app directory separate from the directory that holds the board.

Open an interactive terminal in your freshly unpacked source directory. Check that your terminal selects the tested Node and npm versions before installing dependencies. The commands are the same in PowerShell and in a Linux shell.

~~~sh
node --version
npm --version
~~~

Use the tools that report `v24.22.1` or a later v24, and `12.2.2`. If npm is 12.2.2 already, skip the two blocks for Windows and Linux below and go on with the `npm ci` command after them.

If `npm --version` shows another version, put npm 12.2.2 into a folder of its own. Your global npm stays as it is. Replace the example paths with yours.

Windows:

~~~powershell
npm install --prefix "C:/Tools/npm-12.2.2" npm@12.2.2
& "C:/Tools/node/node.exe" "C:/Tools/npm-12.2.2/node_modules/npm/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund --strict-ssl=true --engine-strict=true --registry=https://registry.npmjs.org --fetch-retries=0 --fetch-timeout=30000 --update-notifier=false
~~~

If the first line stops with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, run `$env:NODE_OPTIONS = '--use-system-ca'` in the same PowerShell window and run the line again. The setting ends when you close the window. On 30 December 2026 the first line passed once on Windows 11 with this setting, on a day when it also passed without it.

Linux:

~~~sh
npm install --prefix "$HOME/tools/npm-12.2.2" npm@12.2.2
node "$HOME/tools/npm-12.2.2/node_modules/npm/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund --strict-ssl=true --engine-strict=true --registry=https://registry.npmjs.org --fetch-retries=0 --fetch-timeout=30000 --update-notifier=false
~~~

The install was checked with npm 12.2.2 only. On Linux, `npm start` was also tried once with npm 11.19.1 after such an install, and the board page answered.

If your npm is 12.2.2 already, run this command in the fresh directory for a clean install from the source package. If you have just run the two lines above, the install is done: go on with [Open a board](#open-a-board).

~~~sh
npm ci --ignore-scripts --no-audit --no-fund --strict-ssl=true --engine-strict=true --registry=https://registry.npmjs.org --fetch-retries=0 --fetch-timeout=30000 --update-notifier=false
~~~

This command uses the package lockfile and can replace an existing `node_modules` directory. When the install has worked, npm reports `added 19 packages` and the time it took. npm installs only the keyring binding for your system: the Windows x64 binding on Windows, and the Linux x64 (glibc) binding on Linux. The v0.2.0 source package passed this clean install on Windows with a fresh cache. On Linux, the checks used an npm cache prepared from the same lockfile, because the test PC could not reach the registry from Linux. For v0.2.0, an install from the registry on Linux was not tested. On 30 December 2026 the v0.3.0 source archive from the release page passed this install from the registry once on Windows 11 and once in a Debian 12 container, each with npm 12.2.2 in a folder of its own; the container was given the test PC's root certificate. See [Compatibility](COMPATIBILITY.md) and the [npm ci documentation](https://docs.npmjs.com/cli/v11/commands/npm-ci/).

On Windows, if `npm ci` stops and its output shows `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, Node.js could not check the certificate it was given for the registry. A virus scanner that inspects secure connections can cause this. Then run the install in the form below. For this one command, `--use-system-ca` uses the certificates trusted by Windows. The clean-install check on Windows used this form. Use the `npm-cli.js` from your selected npm 12.2.2 installation, and replace the example executable paths with yours. This form was not tested on Linux.

~~~powershell
& "C:/Tools/node/node.exe" --use-system-ca "C:/Tools/node/node_modules/npm/bin/npm-cli.js" ci --ignore-scripts --no-audit --no-fund --strict-ssl=true --engine-strict=true --registry=https://registry.npmjs.org --fetch-retries=0 --fetch-timeout=30000 --update-notifier=false
~~~

Keep strict certificate verification enabled. Leave global Node, npm and system trust settings alone. [Node CLI documentation](https://nodejs.org/docs/latest-v24.x/api/cli.html#--use-system-ca)

## Open a board

Developer-operated checks ran the foreground `npm start` workflow on a synthetic board. On Windows they covered saving and reopening, private backup, local public JSON export, restoring into a separate directory and exiting through **Quit**. On Ubuntu 24.04 under WSLg, they covered the sample board, saving and reopening, the HTML, Markdown and JSON downloads, and **Quit**. Use the [first-use checklist](FIRST-USE-CHECKLIST.md) to record your own results. Independent first-user setup remains unverified.

1. In the app directory, run `npm start`. With no folder given, Glance uses a private per-user board folder (`%LOCALAPPDATA%\KitFlint\Glance\Board` on Windows; `$XDG_DATA_HOME/kitflint-glance/board`, or `~/.local/share/kitflint-glance/board`, on Linux) and makes it if it is missing; on Linux each new folder gets mode 0700 and must pass the folder rule below. To use your own board folder, pass its absolute path instead. To keep the browser closed, add `--no-open` as step 2 shows.

   Windows. Create the board folder first and keep it inside your own user folder:

   ~~~powershell
   New-Item -ItemType Directory -Force "$HOME/Boards/MyProject"
   npm start -- --root "$HOME/Boards/MyProject"
   ~~~

   Linux. Create the board folder first and keep it private:

   ~~~sh
   mkdir -p ~/boards/my-project && chmod 700 ~/boards/my-project
   npm start -- --root "$HOME/boards/my-project"
   ~~~

2. In a terminal, Glance opens your browser on the launch link and prints the same link. If the browser did not open, open the link yourself within two minutes. If the link is not opened in that time, Glance stops by itself and says so in the terminal. Run the start command again for a new link.
   1. To skip the browser, add `--no-open` at the end of the start command: `npm start -- --no-open`, or with your own folder `npm start -- --root "$HOME/Boards/MyProject" --no-open` on Windows and `npm start -- --root "$HOME/boards/my-project" --no-open` on Linux. The `--` stands only once. Without the `--`, npm 12.2.2 takes the option for itself and stops with an error.
   2. The full link contains a one-use launch code. Keep it private and out of logs, chats and issue reports. The code works once only and stops working after two minutes.
   3. On Windows the browser is handed the link itself, so the code is on a process command line, which other programs on the same PC may be able to read. To keep it off the command line, start with `--no-open` and open the printed link yourself.
   4. On Linux the browser is handed a private launch page rather than the link, so the one-use code never appears in the process list other users can read. The page is `launch.html` (mode 0600) in a new folder named `kitflint-glance-open-` plus six characters (mode 0700), directly in your home folder, so that a sandboxed browser such as Ubuntu's default Firefox snap can open it. It is removed when Glance stops or after two minutes, and a folder left behind by a Glance that was killed is removed at the next start. Glance does not write the page if others can change your home folder. If the browser still shows an error, the printed link works.
   5. On Linux, an existing default board folder must be mode 0700.
   6. When you pipe the output, standard output holds only the address, and Glance opens no browser. The other lines, such as **Glance has stopped.**, go to standard error.
   7. Glance accepts at most 16 open connections at once on its local port and closes any further one straight away. If a page stops loading while many Glance tabs or tools are open, close some of them and reload.
3. Choose **Create sample board** to explore synthetic tasks or enter a project name and choose **Create blank board**. For an existing private backup, see [Backup and recovery](BACKUP-RECOVERY.md).
4. Choose **Add task** to add a task, or **Edit task** to change one, and then **Save changes**. Inspect the saved revision, task details, evidence and next actions on the dashboard. If the board was changed somewhere else while you were editing, Glance shows the current values beside your draft. Compare them. Then choose **Reload saved board** to set your draft aside, or, if the edit still fits, **Reapply draft** to put your values back into the form and save again. If Glance says that the save outcome is unknown, it cannot tell whether your change was saved: use **Compare with saved board** before you make another change. On **Overview**, **What these words mean** explains words such as **Accepted** and **Criteria**.
5. Open **More** and choose **Prepare export**, then choose **Download JSON backup** to save the full private backup. For a shareable copy, choose **Public report** in the same menu, then **Prepare public preview**, inspect the preview and tick **I reviewed these exact public contents and want to download them.** before downloading. See [Export and restore](BACKUP-RECOVERY.md#export-and-restore).
6. Choose **Quit**, then check in the terminal that Glance has stopped. It has stopped when the terminal shows **Glance has stopped.** Ctrl+C in that terminal also asks Glance to stop. Closing the tab alone does not show that Glance has stopped. To reopen, start Glance with the same board directory and open its new launch link.

Reload the original tab to keep using its session. If that tab is lost, or the first opening of the launch link was cut off, stop Glance, check in the terminal that it has stopped, and start it again. Glance stores its live board in `glance.sqlite` in the selected board directory. SQLite can keep helper files beside it; their names start with `glance.sqlite-`.

## Linux notes

**Board folder.** The folder you pass to `--root` must belong to you, and other users must not be able to change it.

- **The rule:**
  - Group write is allowed only for your own private group, the one named after you with no other members.
  - Every folder above it must belong to you or to root. If others can write to one, it must be sticky and owned by root, like `/tmp`.
  - Glance refuses any other folder and shows the fix, such as `chmod g-w,o-w` on the folder it names.
- **Keep the board private:** run `chmod 700` on the board folder. Glance creates `glance.sqlite` readable only by you.
- **Copied board files:** a board file you copy in from elsewhere keeps its own mode. Run `chmod 600` on it.
- **ACLs:** do not give other users write access with ACLs (`setfacl`). Glance checks only the mode bits, which do not show ACL entries. Check a folder with `getfacl`.
- **Rootless containers:** toolbox, distrobox and Flatpak are not supported. There, folders that lie outside the container can appear as owned by `nobody`.

**Filesystems.** The tests used ext4.
- Use a local Linux filesystem in your home folder.
- Not supported:
  - network filesystems;
  - synchronized folders;
  - Windows drives seen from WSL, such as `/mnt/c`;
  - removable drives formatted FAT, exFAT or NTFS;
  - folders set to ignore upper and lower case in names (ext4 with casefold).

**GitHub sign-in needs a desktop keyring.**
- **Where the sign-in is kept:** only in a Secret Service keyring that your session can reach, such as GNOME Keyring or KWallet. Only GNOME Keyring has been tested. Live GitHub sign-in was tested on 8 December 2026 on Ubuntu 24.04 under WSL2 with WSLg and GNOME Keyring; no real Ubuntu desktop login was tested.
- **No keyring:** over SSH, on a headless server, or in a session without a keyring, GitHub sign-in is not available, and Glance shows **No desktop keyring can be reached from this session**. It never keeps the sign-in in a file.
- **A locked keyring:** Glance asks you to unlock it.
- **Unlocking at login:** a keyring unlocked by a normal desktop login has not been tested. The test runs unlocked it by hand.
- **KeePassXC and similar:** a keyring that hides its items while locked, such as KeePassXC with a locked database, can make **Disconnect locally** report that cleanup is complete while the database still holds the sign-in. Unlock it before you disconnect.

**Lock folder.**
- **Where it is:** GitHub connections take a per-user lock in `~/.local/state/kitflint-glance/locks`. Glance creates it readable only by you.
- **Removing it:** do so only after every Glance process has exited. Removing it while Glance runs lets a second process take the lock too.

**WSL.** WSL is not a supported target. Ubuntu under WSLg was used only for testing, and it is not a real desktop login.

## Remove Glance

1. Choose **Quit** in each open board, then check in the terminal that Glance has stopped.
2. If a board was connected to GitHub, open it once more and choose **Disconnect locally**, then **Quit**. This removes that board's saved sign-in from Windows Credential Manager, or from the desktop keyring on Linux. To remove GitHub access entirely, revoke **KitFlint Glance** under **Authorized GitHub Apps** in your GitHub settings.
3. Delete the app directory, including `node_modules`. Glance installs no service, scheduled task or registry entry. If you started Glance with `npx`, there is no app directory: npm keeps the package in its own cache, which Glance does not manage.
4. On Linux, check that no Glance process is left. For example, `pgrep -fa 'src/main.ts|src/mcp-main.ts'` should print nothing. Then delete the lock folder with `rm -r ~/.local/state/kitflint-glance`. To check the keyring, if `secret-tool` is installed, `secret-tool search --all service KitFlint.Glance.GitHub.v1` should find nothing.
5. Your boards are separate directories. Keep them, back them up, or delete them yourself.

[Back to README](../README.md)
