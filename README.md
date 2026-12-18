# KitFlint Glance

**Made for human eyes. Built for clear decisions.**

[![Release](https://img.shields.io/github/v/release/kitflint/glance?include_prereleases&label=release)](https://github.com/kitflint/glance/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform: Windows x64 | Linux x64](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Linux%20x64-lightgrey)](docs/COMPATIBILITY.md)
[![Node.js 24.22.1](https://img.shields.io/badge/node-24.22.1-339933)](docs/QUICKSTART.md)
[![Local MCP](https://img.shields.io/badge/MCP-local%20stdio-6f42c1)](docs/MCP.md)

> [!IMPORTANT]
> **v0.2.0 pre-release · Windows x64 and Linux x64.** macOS isn't supported yet; Glance won't start there. Tested on Windows 11, and on Linux in Ubuntu 24.04, Ubuntu 26.04 and Fedora 45 containers and Ubuntu 24.04 under WSLg, with Node.js 24.22.1 and npm 12.2.2. No Linux desktop install has been tested yet.

![The Glance board: summary counts, current focus with next actions, milestones, workstreams and task cards showing status, review state and whether each task is linked to a GitHub issue.](docs/images/glance-board.png)

<sub>The Glance board, captured from the real v0.1.0 app with the editable sample and two example GitHub issues. All data is synthetic.</sub>

Glance is a free, MIT-licensed, local-first project board. The v0.2.0 pre-release runs on Windows x64 and Linux x64 (glibc); macOS isn't supported yet. Use the visual dashboard to see the saved revision, focus, milestones, workstreams and evidence. Create a blank board or try the editable sample without an assistant or GitHub account.

Each board also shows a small **Sessions** strip. It stays empty unless you run the SmartZone preview, which is not part of the v0.2.0 release; see the [SmartZone guide](docs/SMARTZONE.md).

**Website and setup guide with screenshots: [kitflint.com/glance](https://kitflint.com/glance/)**

## Quick start

You need Windows x64 or Linux x64 (glibc), Node.js **24.22.1** and npm **12.2.2**. Download the source archive from the [v0.2.0 release](https://github.com/kitflint/glance/releases/tag/v0.2.0), unpack it and open a terminal in that directory.

~~~sh
node --version   # v24.22.1
npm --version    # 12.2.2
npm ci --ignore-scripts --no-audit --no-fund --strict-ssl=true --engine-strict=true --registry=https://registry.npmjs.org --fetch-retries=0 --fetch-timeout=30000 --update-notifier=false
~~~

Then start Glance:

~~~sh
npm start
~~~

Glance keeps its board in a private per-user folder (`%LOCALAPPDATA%\KitFlint\Glance\Board` on Windows, `~/.local/share/kitflint-glance/board` on Linux), makes it if it is missing, and opens your browser. Add `-- --no-open` to skip the browser.

To keep a board somewhere else, pass `--root`. On Windows, use a folder that already exists on a local NTFS volume:

~~~powershell
npm start -- --root "$HOME/Boards/MyProject"
~~~

On Linux, use a private folder in your home folder:

~~~sh
mkdir -p ~/boards/my-project && chmod 700 ~/boards/my-project
npm start -- --root "$HOME/boards/my-project"
~~~

If the browser does not open, open the printed link within two minutes and keep it private: it carries a one-use launch code. The [Quickstart](docs/QUICKSTART.md) covers certificates, the Linux folder and keyring rules, restoring a backup and removing Glance.

1. Edit and save a task. Workflow status (**Planned**, **In progress**, **Needs review** or **Blocked**), GitHub issue state and current human acceptance are separate. Use **Review task** to record what you checked.
2. Use **Public report** to preview a shareable snapshot. Keep a full private JSON backup for restoration.
3. Choose **Quit** and confirm that the foreground process exits before reopening.

## Connect your AI assistant (MCP)

Glance includes a local MCP server over stdio, with no network listener. It is read-only by default with seven tools; a guarded update tool is added only with the final argument `--allow-writes`. Replace the example paths with your own absolute paths.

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

## Honest about what it is

Glance has no ads or trackers and loads no remote assets for the local board. Glance displays evidence locations without opening or verifying them. GitHub is optional and uses the KitFlint Glance GitHub App only after you sign in. On Windows, developer-operated checks covered the local board, both GitHub starting journeys against a private test repository, and local MCP with Claude Desktop and Claude Code. On Linux, the full test suite and the browser journeys passed in containers, and a first run passed under WSLg. On 8 December 2026 the live GitHub flow (sign-in, import, a title-only publication, revocation and disconnect) passed on Ubuntu 24.04 under WSL2 with WSLg and GNOME Keyring; no real Ubuntu desktop login was tested. MCP clients have not been tested on Linux yet. A fresh download of the v0.1.0 source package passed a clean install, the full test suite and the browser journeys. Pre-release usability walkthroughs were simulated, not run with real users, so independent first-user setup remains unverified. See [Compatibility](docs/COMPATIBILITY.md) for the tested scope.

Found a bug? [Open an issue](https://github.com/kitflint/glance/issues/new/choose) with synthetic data only, never launch links, codes, tokens or private board data.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md) · [kitflint.com](https://kitflint.com/)
