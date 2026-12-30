# KitFlint Glance

**Made for human eyes. Built for clear decisions.**

[![Release](https://img.shields.io/github/v/release/kitflint/glance?include_prereleases&label=release)](https://github.com/kitflint/glance/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform: Windows x64 | Linux x64](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Linux%20x64-lightgrey)](docs/COMPATIBILITY.md)
[![Node.js 24, from 24.22.1](https://img.shields.io/badge/node-24%2C%20from%2024.22.1-339933)](docs/QUICKSTART.md)
[![Local MCP](https://img.shields.io/badge/MCP-local%20stdio-6f42c1)](docs/MCP.md)

> [!IMPORTANT]
> **v0.3.1 · Windows x64 and Linux x64.** macOS isn't supported yet; Glance won't start there. The v0.3.1 code was tested on Windows 11, and in GitHub's automated run on Windows Server 2025, Ubuntu 24.04 and Ubuntu 26.04, with Node.js 24.22.1, the newest Node.js 24 and npm 12.2.2. Fedora 45 and a first run on Ubuntu 24.04 under WSLg were last tested with v0.2.0. No Linux desktop install has been tested yet.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/glance-board-dark.png">
  <img alt="The Glance board: the Sessions strip, empty, saying no AI sessions are running, the project heading with one main action and a More menu, compact counts, current focus with next actions, milestones, workstreams and task cards showing status and review state." src="docs/images/glance-board-light.png">
</picture>

<sub>The Glance board in light mode (dark mode follows your computer's setting: [dark picture](docs/images/glance-board-dark.png)), captured from smartzone commit bbaf42c with the editable sample board and no sessions running: the Sessions strip stays empty unless you run the SmartZone preview. All data is synthetic.</sub>

Glance is a free, MIT-licensed, local-first project board. v0.3.1 runs on Windows x64 and Linux x64 (glibc); macOS isn't supported yet. Use the visual dashboard to see the saved revision, focus, milestones, workstreams and evidence. Create a blank board or try the editable sample without an assistant or GitHub account.

**Website and setup guide with screenshots: [kitflint.com/glance](https://kitflint.com/glance/)**

## Quick start

You need Windows x64 or Linux x64 (glibc) and Node.js 24, from **24.22.1** up. Start Glance with one command:

~~~sh
npx kitflint-glance
~~~

Glance keeps its board in a private per-user folder (`%LOCALAPPDATA%\KitFlint\Glance\Board` on Windows, `~/.local/share/kitflint-glance/board` on Linux), makes it if it is missing, and opens your browser. Opening the browser by itself was checked on Windows; it is not tested on Ubuntu yet. Add `--no-open` to skip the browser. To stop Glance, press Ctrl+C in that terminal or choose **Quit** on the page.

To keep a board somewhere else, pass `--root`. On Windows, use a folder on a local NTFS volume and make it first (the first line, in PowerShell):

~~~powershell
New-Item -ItemType Directory -Force "$HOME/Boards/MyProject"
npx kitflint-glance --root "$HOME/Boards/MyProject"
~~~

On Linux, use a private folder in your home folder:

~~~sh
mkdir -p ~/boards/my-project && chmod 700 ~/boards/my-project
npx kitflint-glance --root "$HOME/boards/my-project"
~~~

If the browser does not open, open the printed link within two minutes and keep it private: it carries a one-use launch code. If the link is not opened in that time, Glance stops by itself and says so in the terminal; start it again for a new link. The [Quickstart](docs/QUICKSTART.md) covers certificates, the Linux folder and keyring rules, restoring a backup and removing Glance.

### From the source archive

You need Windows x64 or Linux x64 (glibc), Node.js 24, from **24.22.1** up, and npm **12.2.2**. If `npm --version` shows another version, the [Quickstart](docs/QUICKSTART.md#prepare-the-source-directory) shows how to put npm 12.2.2 into a folder of its own. Download the source archive `kitflint-glance-0.3.1-source.zip` from the [v0.3.1 release](https://github.com/kitflint/glance/releases/tag/v0.3.1), unpack it and open a terminal in that directory.

~~~sh
node --version   # v24.22.1 or a later v24
npm --version    # 12.2.2
npm ci --ignore-scripts --no-audit --no-fund --strict-ssl=true --engine-strict=true --registry=https://registry.npmjs.org --fetch-retries=0 --fetch-timeout=30000 --update-notifier=false
~~~

Then start Glance with one command:

~~~sh
npm start
~~~

The default board folder and the launch link are as described for `npx` above. For this way, `npm start -- --root <folder>` and `npm start -- --no-open` are the forms; `<folder>` stands for the absolute path of your board folder. Both together: `npm start -- --root <folder> --no-open`, with only one `--`.

### First steps on the board

1. On a new board, choose **Create sample board**, or enter a project name and choose **Create blank board**. Then edit and save a task. Three things are kept apart: the task's workflow status (**Planned**, **In progress**, **Needs review** or **Blocked**), whether its linked GitHub issue is open or closed, and whether a person has accepted the work and that acceptance is still up to date. Use **Review task** to record what you checked. On **Overview**, **What these words mean** explains **Accepted** and **Review out of date**.
2. Open **More** and choose **Public report** to preview a shareable snapshot. For restoration, keep a full private JSON backup: **More**, then **Prepare export**.
3. Choose **Quit**, then check in the terminal that Glance has stopped before you open the board again. It has stopped when the terminal shows **Glance has stopped.**

## The Sessions strip

Each board also shows a small **Sessions** strip: one tile for each SmartZone session of the last 24 hours on this computer, with how large it has grown and whether its prompt cache is still warm. When a large session's cache is about to expire or has expired, a note under its tile says what the next message is likely to cost compared with a normal one. The strip names the project folders of your other sessions too (folder names only), so keep that in mind when you share your screen. It stays empty unless you run the SmartZone preview; see the [SmartZone guide](docs/SMARTZONE.md).

![The Sessions strip with three example sessions. The first is Cooling with 6 minutes left, so it offers a cheap handover now; the others are Warm.](docs/images/sessions-strip.png)

<sub>The Sessions strip with three synthetic sessions, captured from smartzone commit 9746c01. Costs are estimates in times a normal message; the mark on each bar is an adjustable rule of thumb. A short recording (11 seconds, synthetic data): [docs/images/sessions-strip.webm](docs/images/sessions-strip.webm).</sub>

## What Glance does to your computer

- **Folders it makes.** The board folder above, only if you did not pass `--root`; Glance keeps the live board in `glance.sqlite` in the board folder. SQLite can keep helper files beside it; their names start with `glance.sqlite-`. On Linux, when it opens the browser, it writes a private launch page in a new folder named `kitflint-glance-open-` plus six characters in your home folder, removed when Glance stops or after two minutes. On Linux, GitHub connections take a per-user lock in `~/.local/state/kitflint-glance/locks`.
- **It listens only on this computer.** The board is served by an authenticated loopback host, opened with the one-use launch link. The MCP server talks over stdio and has no network listener.
- **One keyring item when you sign in to GitHub.** The sign-in is kept in Windows Credential Manager on Windows, or in a Secret Service desktop keyring on Linux, never in a file. **Disconnect locally** removes it.
- **One small file for SmartZone, only when you ask.** If you run the SmartZone preview and choose **Save cheap handover now** on a session, Glance writes one handover request file into SmartZone's private state folder. Without that click Glance writes nothing there.
- **The local board loads nothing from the network.** No ads, analytics, trackers or remote assets. GitHub is contacted only by the sign-in, selection, refresh, publication and inspection actions you start.
- **No service, scheduled task or registry entry.** Glance installs none. It runs as a foreground process in its terminal until you choose **Quit** or press Ctrl+C.
- **Removing it.** Choose **Quit** in each open board; if a board was connected to GitHub, open it once more and choose **Disconnect locally**, then **Quit**. Then delete the app directory, including `node_modules`. If you started Glance with `npx`, there is no app directory: npm keeps the package in its own cache, which Glance does not manage. On Linux, also delete `~/.local/state/kitflint-glance`. Your boards are separate folders: keep them, back them up or delete them yourself. Full steps: [Remove Glance](docs/QUICKSTART.md#remove-glance).

## Connect your AI assistant (MCP)

Glance includes a local MCP server over stdio, with no network listener. It is read-only by default with seven tools; a guarded update tool is added only with the final argument `--allow-writes`. Replace the example paths with your own absolute paths.

The examples below are for the source archive, where the paths point into the unpacked directory. The npm package holds the same two programs under the names `kitflint-glance-mcp` and `kitflint-glance-mcp-setup`. Connecting an assistant to a Glance that was started with `npx` has not been tested yet.

Claude Code (tested 2.1.325 on Windows):

~~~powershell
claude mcp add glance -- "C:/Tools/node/node.exe" "D:/Apps/kitflint-glance/src/mcp-main.ts" --root "$HOME/Boards/MyProject"
~~~

On Linux the command has the same shape. Claude Code with Glance has not been tested on Linux yet:

~~~sh
claude mcp add glance -- /usr/local/bin/node "$HOME/apps/kitflint-glance/src/mcp-main.ts" --root "$HOME/boards/my-project"
~~~

Claude Desktop (tested 5.11492.5.0 on Windows): **Settings** → **Developer** → **Edit Config**, add this under `mcpServers`, then restart.

~~~json
{
  "mcpServers": {
    "glance": {
      "command": "C:/Tools/node/node.exe",
      "args": ["D:/Apps/kitflint-glance/src/mcp-main.ts", "--root", "C:/Users/YourName/Boards/MyProject"]
    }
  }
}
~~~

Put your own Windows user name in place of YourName.

Other clients that launch a local stdio server, such as Cursor, are untested. Ask the assistant to call `glance_list_tasks` first. The update tool cannot record human acceptance, publish to GitHub, delete a board or run commands. See [Local MCP tools](docs/MCP.md) and the [instructions for AI agents](https://kitflint.com/glance/AGENTS.md).

## Documentation

| If you want to | Read |
| --- | --- |
| Try the first-use workflow on a disposable board | [First-use checklist](docs/FIRST-USE-CHECKLIST.md) |
| Give feedback in the independent local pilot | [Pilot feedback worksheet](docs/PILOT-FEEDBACK.md) |
| Record scoped human acceptance, export or recover a board | [Backup and recovery](docs/BACKUP-RECOVERY.md) |
| Read a saved board with a local assistant or opt in to local updates | [Local MCP tools](docs/MCP.md) |
| Understand issue import, reviewed publication and the current GitHub setup limit | [GitHub connection](docs/GITHUB.md) |
| Decide which data to share | [Privacy](docs/PRIVACY.md) |
| Check the Windows and Linux test scope and its limits | [Compatibility](docs/COMPATIBILITY.md) |
| Meter your Claude Code sessions and hand a long one over (preview) | [SmartZone guide](docs/SMARTZONE.md) |
| See what changed in each version | [Changelog](docs/CHANGELOG.md) |

## Honest about what it is

Glance has no ads or trackers and loads no remote assets for the local board. Glance displays evidence locations without opening or verifying them. GitHub is optional and uses the KitFlint Glance GitHub App only after you sign in. On Windows, developer-operated checks covered the local board, both GitHub starting journeys against a private test repository, and local MCP with Claude Desktop and Claude Code. On Linux, the full test suite and the browser journeys passed in containers, and a first run passed under WSLg. On 8 December 2026 the live GitHub flow (sign-in, import, a title-only publication, revocation and disconnect) passed on Ubuntu 24.04 under WSL2 with WSLg and GNOME Keyring; no real Ubuntu desktop login was tested. MCP clients have not been tested on Linux yet. A fresh download of the v0.1.0 source package passed a clean install, the full test suite and the browser journeys. The npm package was started from its package file with npx in the automated checks, on Windows and on Linux, with npm 12.2.2. For v0.3.0, an install from the npm registry was not tested before the release. After the package was published there, `npx kitflint-glance@0.3.0` was started once from the registry on Windows 11 and once on Linux in a Debian 12 container, with npm 12.2.2; each time the board page answered. v0.3.1 was not started from the registry before its own release. Pre-release usability walkthroughs were simulated, not run with real users, so independent first-user setup remains unverified. See [Compatibility](docs/COMPATIBILITY.md) for the tested scope.

Found a bug? [Open an issue](https://github.com/kitflint/glance/issues/new/choose) with synthetic data only, never launch links, codes, tokens or private board data.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md) · [kitflint.com](https://kitflint.com/)
