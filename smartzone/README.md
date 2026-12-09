# SmartZone core (work in progress, private)

SmartZone is a feature name inside Glance. This folder is its core, built against the SmartZone contract, revision 3.
It is not part of the v0.2.0 release, and it is not installed anywhere yet.
For using it, see the [SmartZone guide](../docs/SMARTZONE.md); for what it stores, see [Privacy](../docs/PRIVACY.md#smartzone-session-meter).

- **What it does:** it reads Claude Code's session log and status-line input, and keeps one small record per session
  in a private state folder. It shows tokens in use, a state word, the cache countdown and the cost of the next
  message.
  - The state folder is `%LOCALAPPDATA%\KitFlint\SmartZone` on Windows, and `~/.local/state/kitflint-smartzone` on
    Linux.
- **What it never does:** the core starts no process and makes no network call. Records hold no prompt, reply,
  tool or summary text.
- **Requirements:** plain ES modules with Node built-ins only, and nothing to install. They are written for Node 18
  or later, but only Node 24.22.1 and 24.23.0 (the newest Node 24 at the time) have been tested: both in CI run 11
  (id 48004523439, 8 December 2026, commit 349e75f) on the windows-2025, ubuntu-24.04 and ubuntu-26.04 runners, and
  24.22.1 locally on Windows 11 and in a Debian 12 container.

```sh
node smartzone/bin/statusline.mjs < status-line.json   # what Claude Code's statusLine command runs
node smartzone/bin/smartzone.mjs                       # the terminal meter; --watch, --json
node smartzone/bin/smartzone.mjs install --dry-run   # show the exact settings change; --level read|handover; --settings <path>
node smartzone/bin/smartzone.mjs uninstall           # put the backed-up settings back, byte for byte
node smartzone/bin/smartzone.mjs status            # guard state per session; also pause|resume|skip|now <session>, all with --dry-run
node smartzone/bin/smartzone.mjs watch --once      # one watcher pass; without --once it runs every 2 s; doctor checks the set-up
node smartzone/bin/smartzone.mjs --ui              # the Sessions strip on a private 127.0.0.1 page; the link works once; always light
node smartzone/bin/smartzone.mjs report            # last 7 days: cold restarts and re-reading above the line; --days N, --share, --json
npm run test:smartzone
```

- **Install** writes the absolute path to Node into each command and keeps a byte-exact copy of the old settings in
  the state folder. Read level adds only the status line; Handover level also adds the hook, `bin/hook.mjs`, after the
  person's own hooks. Uninstall refuses if the settings changed after install.
- **The Sessions strip** is also under the Glance board header. It reads the state folder after the privacy check,
  shows no paths, and polls every 2 s while the tab is visible. Its only write is a handover request for a live
  session (`requests/<id>.json`), and session data never enters a board, export or backup.
- **This board.** In Glance, **Edit project** can list the project folders the board tracks. Sessions in those folders
  come first in the strip, marked **This board**. The folders are kept in the board and its private backups, never in a
  public report, and the strip's data never carries them. An older Glance build cannot open a board that has folders set.
- **Pop out and notices.** In Chrome and Edge, **Pop out** opens the strip in a small window that stays on top
  (Document Picture-in-Picture; other browsers do not show the button). Desktop notices are off unless `user.json` has
  `"notices": true`; the page then asks the browser's permission only when you click **Turn on desktop notices**, and
  notices each leaving-soon or hand-over moment once. Notices come from an open Glance or `--ui` page; nothing else runs.
- **Leaving soon and cold.** While a large session's cache is Cooling, the status line, meter and strip offer a
  handover with both costs. In a project listed in `holdColdResume`, the first prompt to a cold, large session is held
  once with M7; pressing Enter again sends it. SmartZone never sends a message to keep a cache warm.
- **Codex (reader only).** The `smartzone` meter reads recent Codex rollouts read-only, from the end, and records
  only token counts, the window, the model, the folder, the session id and the Codex version. Codex's cache shows Likely warm, May be cold or Likely
  cold, never a minute clock; Codex sessions get no guard. Set `CODEX_HOME` if Codex keeps its files elsewhere.
- **The guard** stays read-only until the level is Handover, and then asks: it never types into a terminal. Auto mode
  needs the watcher and a verified terminal driver: tmux, on Linux. The hc and herdr drivers are not used until their
  output fields are recorded. The watcher types only `/clear` and the fixed
  resume line, and only when every check in contract 10.4 holds; anything it cannot confirm is a refusal, and the
  status line then says "type /clear".

## Linux

- **State folder:** `$XDG_STATE_HOME/kitflint-smartzone`, or `~/.local/state/kitflint-smartzone`. It must be a real
  folder you own, mode 0700, with files 0600; a folder that is not is refused with "State folder is not private", and
  a single file that is not is ignored.
- **Typing `/clear` automatically** needs the watcher (`smartzone watch`) and a terminal driver. On Linux that is tmux:
  start Claude Code inside tmux so its hooks see `TMUX_PANE`. Without a driver, SmartZone saves the handover and the
  status line and strip say "type /clear"; the person types it.
- **Tested:** in a Node 24.22.1 Debian 12 container as a non-root user. The tmux driver was tested against a scripted
  stand-in for tmux, not a real tmux server yet.
