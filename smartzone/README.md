# SmartZone core (work in progress, private)

SmartZone is a feature name inside Glance. This folder is its core, built against the SmartZone contract, revision 3.
It is not part of the v0.2.0 release, and it is not installed anywhere yet.

- **What it does:** it reads Claude Code's session log and status-line input, and keeps one small record per session
  in a private state folder. It shows tokens in use, a state word, the cache countdown and the cost of the next
  message.
  - The state folder is `%LOCALAPPDATA%\KitFlint\SmartZone` on Windows, and `~/.local/state/kitflint-smartzone` on
    Linux.
- **What it never does:** the core starts no process and makes no network call. Records hold no prompt, reply,
  tool or summary text.
- **Requirements:** plain ES modules with Node built-ins only, and nothing to install. They are written for Node 18
  or later, but only Node 24.22.1 has been tested, on Windows 11 and in a Debian 12 container.

```sh
node smartzone/bin/statusline.mjs < status-line.json   # what Claude Code's statusLine command runs
node smartzone/bin/smartzone.mjs                       # the terminal meter; --watch, --json
node smartzone/bin/smartzone.mjs install --dry-run   # show the exact settings change; --level read|handover; --settings <path>
node smartzone/bin/smartzone.mjs uninstall           # put the backed-up settings back, byte for byte
npm run test:smartzone
```

- **Install** writes the absolute path to Node into each command and keeps a byte-exact copy of the old settings in
  the state folder. Read level adds only the status line; Handover level also adds the hook, `bin/hook.mjs`, after the
  person's own hooks. Uninstall refuses if the settings changed after install.
- **The guard** stays read-only until the level is Handover, and then asks: it never types into a terminal. Auto mode
  needs the watcher and terminal drivers (GML-S07).
