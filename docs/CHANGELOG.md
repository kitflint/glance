# Changelog

What a user can see in each version, newest first. What was tested is in [Compatibility](COMPATIBILITY.md).

## 0.3.1

**In the terminal**

- When Glance has stopped, the terminal says so: "Glance has stopped." After Ctrl+C this stands on a line of its own.
- If the launch link is not used within two minutes, the terminal says that this is why Glance has stopped, and that a new start gives a new link.
- The start text says that the link works once, and only for two minutes. With `--no-open`, or when the browser could not be opened, the line with the link begins "Open this link in your browser:".

**On the page**

- The page says "Glance" where it said "host".

**In the guides**

- The Quickstart shows how to put npm 12.2.2 into a folder of its own, gives the `--root` example for Windows and for Linux, and uses the names of the buttons as they stand on the page.

**Moving from 0.3.0**

- A board made with 0.3.0 opens in 0.3.1 without a conversion step.
- With npm, `npx kitflint-glance@0.3.1` starts this version.
- If you use the source archive, unpack the new one into a new directory, install it there, and start it with the same board folder as before.

## 0.3.0 (30 December 2026)

**Start and install**

- One command starts Glance. With no folder given, it uses a private per-user board folder, makes it if it is missing, and opens your browser. `--root` chooses another folder and `--no-open` leaves the browser closed.
- Glance has an npm package, `kitflint-glance`, so `npx kitflint-glance` starts it. The source archive stays as the second way.
- Glance runs on Node.js 24, from 24.22.1 up. Version 0.2.0 asked for exactly 24.22.1.
- If the folder you name does not exist, Glance says so and asks you to make it first.
- If the first setup was cut short, Glance shows the first-setup screen again.

**The board**

- The project name is the page heading, with one main action and a **More** menu. The counts are one short row that shows what is not zero and folds the rest away.
- Task cards have plain titles, show the status as a word and a coloured edge, open with a click anywhere on the card, and can be grouped by status.
- The page updates itself within a few seconds when an assistant or another tab saves a change. An open draft is never overwritten.
- Dark mode follows your computer's setting.
- Questions such as discarding a draft are asked inside the page, not in browser pop-ups.
- Labels are in plainer words.
- An accepted task is no longer also counted as In progress, Blocked or Needs review.
- A task cannot be newly accepted while a current evidence record linked to it is not passed. Earlier acceptances are kept.
- A board can list the project folders it tracks. They stay in the board and its private backup, never in a public report.

**Assistants and sessions**

- A connection helper prints the exact Claude Code command and Claude Desktop settings for your board. It writes nothing.
- Each board shows a **Sessions** strip. It stays empty unless you run SmartZone.
- SmartZone comes with Glance as a preview. It shows how large a Claude Code session has grown, how long its prompt cache stays warm and what the next message is likely to cost, and it can help you hand a long session over to a fresh one. It also reads the size of Codex sessions, prints a report of past Claude Code sessions and has optional desktop notices, off by default. It does nothing until you install it, and it types into a terminal only if you turn that on. See the [SmartZone guide](SMARTZONE.md).

**Moving from 0.2.0**

- A board made with 0.2.0 opens in 0.3.0 without a conversion step. Keep a full private backup first.
- With no folder given, 0.3.0 uses the default board folder. To open the board you already have, pass its folder with `--root`.
- Once a board lists project folders, 0.2.0 refuses to open it and says that the board requires recovery. The board still opens in 0.3.0.

## 0.2.0 (11 December 2026)

- Glance runs on Linux x64 (glibc) as well as Windows x64, from one source archive.
- Refreshing a GitHub repository with more than one page of issues, pull requests, workflow runs or releases works. It failed in 0.1.0.

## 0.1.0

- The first public version: a source archive for Windows x64.
- A local project board with human review, backups, a public report, an optional GitHub connection and local MCP tools.

[Back to README](../README.md)
