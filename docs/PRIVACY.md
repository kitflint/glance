# Privacy

## Local board and sessions

Glance stores live board data in the directory you choose. It includes your project and task text, criteria, evidence references, review history and any cached GitHub data. Full private backups and private HTML or Markdown exports can contain confidential material. Keep board directories and exports away from shared or synchronized locations unless you intend that disclosure. On Linux, keep the board folder readable only by you with `chmod 700`; a board file copied in keeps its own mode. See [Linux notes](QUICKSTART.md#linux-notes).

The visual board uses an authenticated loopback host. Keep the one-use launch link and the browser session private. A same-user process with direct disk or browser-session access can read or forge local data. Reviewer names and evidence references are user-entered data. Glance does not verify an identity or fetch external evidence automatically.

The local board has no ads, analytics, trackers, remote assets or KitFlint-hosted assistant calls. Following an external link is an explicit browser action.

## SmartZone (session meter)

SmartZone is a preview for private use and is not part of the v0.2.0 release. See the [SmartZone guide](SMARTZONE.md).

- **What a session record holds:** token counts and lines, the cache expiry time, the model, the tool version, the plan usage-limit readings the tool reports, the session id, the project name and folder, the path to Claude Code's session log, the Claude Code process id, which terminal it runs in, times and the guard state. It never holds prompt, reply, tool or summary text. SmartZone reads Claude Code's session log only for those numbers. The Codex reader keeps only token counts, the window, the model, the folder, the session id and the Codex version, plus how far it has read each file.
- **What else is kept:** when a handover file passes its content checks, a copy of it, up to its first 256 KB (the model wrote it, with the session's state and next steps), even if the git check that follows fails; and when it passes, the list of changed file names from `git status`. Also the backup of your Claude Code settings from install. The hooks keep each session's Claude Code process id, when they first saw it, and the terminal or pane id. If you run the watcher, it also keeps each process's start time, which it uses to make sure it types into the right terminal.
- **Where it is kept:** in a private state folder, `%LOCALAPPDATA%\KitFlint\SmartZone` on Windows, and `$XDG_STATE_HOME/kitflint-smartzone` or `~/.local/state/kitflint-smartzone` on Linux. The `SMARTZONE_STATE_DIR` environment variable can name another folder, which must pass the same check. Every reader checks the folder first and refuses one that fails. On Linux the check is that you own it, it is not a link and only you can read or write it. On Windows it is that the folder is inside `%LOCALAPPDATA%` with no link or junction on the way; the folder's access list is not read, so keep `%LOCALAPPDATA%` private to your account.
- **Nothing leaves the computer:** SmartZone makes no network call. The core starts no process. Other parts start only local ones: the hooks run `git status` in your project (with your repository's fsmonitor command turned off, without rewriting the index, and without entering submodules; a clean filter your repository's own config defines can still run, as it does for your own `git status`, so only use SmartZone in repositories whose config you trust), the watcher runs PowerShell (Windows) and tmux, and the status line runs your own previous status-line command if you had one. That command gets 2 seconds (`SMARTZONE_PREVIOUS_TIMEOUT_MS` can set 0.5 to 10); if it takes longer, it is ended together with every process it started, on Windows with `taskkill`. `smartzone --ui` listens only on 127.0.0.1. The Sessions strip reads the state folder through Glance's existing private loopback connection.
- **Glance's one write:** a handover request file for a live session. Session data never enters a board, an export, a backup or a public report, and the strip's data carries no folder path. Each board's strip shows every live SmartZone session on the computer, this board's first, so it names the folders of other projects too (folder names only); keep that in mind when you share your screen. A handover request can be made from any board for any live Claude Code session.
- **Notices are optional and off by default.** They turn on only with `"notices": true` in your personal settings, and the browser asks permission only when you click **Turn on desktop notices**.
- **Typing into terminals:** only at Auto level, only for projects you allowed, and only `/clear` and a fixed resume line, when every check holds.

## Assistant and GitHub access

An MCP client receives saved fields as entered. They may contain private paths, notes, SQL, identifiers or secrets. A connected assistant may transmit those fields to its own provider under that client's settings. Grant read or write access explicitly in the client and choose a board you are willing to disclose. A separate public report gives you a narrower sharing option. See [Local MCP tools](MCP.md).

With a configured GitHub App, explicit sign-in, selection, refresh, publication and inspection operations can contact GitHub. The publication preview shows the intended destination and selected fields. A title or description can disclose private material even when you exclude other board fields. Review repository visibility and the exact values before confirming. The optional connector keeps credentials in Windows Credential Manager on Windows, and in a Secret Service desktop keyring on Linux, never in a file. Local disconnect and remote access revocation are separate actions. See [GitHub connection](GITHUB.md).

## Public report

The public formats contain the declared project stage, snapshot dates and revision, task priorities and states, review states, counts, focus, group membership and prerequisites. They use public ordinal IDs and generic labels by default. You can supply public labels or explicitly load current names for review. Check labels and relationships for details that reveal confidential work.

The public report excludes private notes and descriptions, evidence and criterion contents and paths, blocker contents, reviewer identities and review history, GitHub connection data, cached GitHub observations and publication history. Counts and relationships can still reveal information. The report represents recorded local acceptance and the declared project stage. It does not validate proof or announce a release. Preview and confirm the exact snapshot and check the files before sharing. Downloading does not upload anything.

[Back to README](../README.md)
