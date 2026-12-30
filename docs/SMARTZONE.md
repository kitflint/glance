# SmartZone guide (preview)

SmartZone is the session meter inside Glance. It shows how large each Claude Code session has grown, whether its prompt
cache is still warm, and what the next message is likely to cost. When you allow it, it also helps you hand a long
session over to a fresh one.

- **Status:** SmartZone is a preview in v0.3.1.
- **What it never does:** it never sends a message to keep a cache warm, and it never makes a network call.
- **What it reads and keeps:** it reads Claude Code's session log only for token counts, and its records hold no
  prompt or reply text. When a handover file passes its content checks, a copy of it (up to its first 256 KB) is kept
  in the private state folder, even if the git check that follows then fails; when it passes, the list of changed
  file names from `git status` is kept too. See [Privacy](PRIVACY.md#smartzone-session-meter).

## Install and uninstall

All commands run from the Glance folder with Node.

```sh
node smartzone/bin/smartzone.mjs install --dry-run     # show the exact settings change first
node smartzone/bin/smartzone.mjs install               # Read level: adds the status line only
node smartzone/bin/smartzone.mjs install --level handover
node smartzone/bin/smartzone.mjs doctor                # checks the set-up and names anything it cannot use
node smartzone/bin/smartzone.mjs uninstall             # puts the backed-up settings back, byte for byte, and sets the level to Read
```

- **What install writes:**
  - It writes the absolute path to Node into each command.
  - It keeps a byte-exact copy of your old Claude Code settings in the state folder.
  - An existing status-line command of yours is kept and shown beside SmartZone's, unless SmartZone's state folder
    cannot be used.
- **Uninstall:** it refuses if the settings changed after install, so it never overwrites your later edits.
- **One install at a time:** only the newest install is tracked. Uninstall from one settings file before installing
  into another.
- **A settings file of its own:** `install --settings <file>` and `uninstall --settings <file>` work on the file you name
  in place of your Claude Code settings. If that file is new and outside every `.claude` folder, only a session started
  with `claude --settings <file>` loads SmartZone. Seen working on 27 December 2026 with Claude Code 2.1.358 on Windows.

## Levels and modes

| Level | What is installed | What it may do |
| --- | --- | --- |
| **Read** (default) | The status line | Show the meter, the cache line and costs. Nothing is ever blocked, held or added to a session. |
| **Handover** | Read, plus Claude Code hooks | Ask for a handover, check it, and resume after a `/clear` that **you** type. |
| **Auto** | Handover, plus the watcher | The watcher may type `/clear` and a fixed resume line, for projects you allowed. |

- **Ask mode.** For each session the guard is `ask` unless you allowed `auto` for that project and a terminal driver
  is verified for that session.
  - In `ask`, nothing blocks on its own. The status line and the strip say **Hand over**, and you run `smartzone now <session>`.
    While a large session is Cooling, the strip also offers **Save cheap handover now**.
- **Long turns.** SmartZone checks the lines at the end of a turn, so one long turn can run past them.
  - Once you have asked for a handover and the session is past its handover line, SmartZone adds one note after the
    session's next tool call and asks it to end the turn. The handover is then asked for as usual. The note never blocks
    anything, and without a request from you it is not sent, unless you set `"noteAtHandoverLine": true` in
    `user.json`. Then SmartZone adds a note at the first tool call past the handover line, also when nobody
    asked, once until the next compaction: it asks the session to finish its step, end the turn and tell you that a
    handover is due. It is not sent after `smartzone skip`, until the session starts again or is compacted. It is off
    by default because it can end a turn that nobody is watching.
  - One turn that reads a lot can pass both lines and be compacted by Claude Code before a handover. In the trial one
    turn went from 249,959 to 316,188 and then to 358,396 tokens, and Claude Code compacted it at 364,339. The note
    SmartZone sends at the overdue line, whether or not you asked for a handover, came one step before that.
  - Shorter tasks keep a large session inside its lines.
- **Time limit of the hooks.** SmartZone's hooks have a time limit: 15 seconds at the end of a turn, at a new prompt and
  at the start and end of a session, 5 seconds for the others. An install made before this version keeps 5 seconds for
  all of them until you uninstall and install again. On a very busy computer Claude Code can cancel a hook run that
  takes longer. SmartZone then misses that one moment, and most things are caught up at the next hook. A note inside a
  long turn, a cold-resume hold or the first message after /clear can be lost this way. If a new session after /clear
  does not start from the handover, tell it to read the handover file.
- **Turning Auto on.** `install` sets Read or Handover only. For Auto, set `"level": "auto"` and
  `"autoProjects": ["<the project's real path>"]` in `user.json` in the state folder, then run `smartzone watch`. The
  path must match the folder exactly as the system resolves it.
  - For now Auto can type only on Linux inside tmux, and that has not yet been shown on a real Claude Code screen. On
    Windows and macOS, sessions stay in ask mode. The December 2026 trial ran on Windows in ask mode and did not use
    Auto or tmux.
  - Even at Auto, the guard does not ask for a handover by itself: you still request one with `smartzone now` or the
    strip's button. Auto only means the watcher may type `/clear` and the resume line after that.
- **Off.** The guard is always off for Read level, for Codex and for headless runs (`claude -p`).
- **Project files.** A project can lower SmartZone's behaviour with `.kitflint/smartzone.json`. It can turn the guard
  off or set a stricter line (it can also set its own handover headings and a minimum size down to 100 bytes), but a cloned repository can never turn the guard on, raise a line or choose `auto`.

## State words

The meter always shows a word, never colour alone. T is the tokens the next request sends.

| Word | When |
| --- | --- |
| Efficient | T is below two thirds of the handover line |
| Getting expensive | T is from two thirds of the handover line up to the line |
| Hand over | T has reached the handover line |
| Overdue | T has reached the overdue line |
| No reading yet | No reading, an unknown format, a reading from before the last turn, or just after a compaction or `/clear` |

- **Where the lines come from:**
  - If you set no line, the handover line is 60% of the session's effective limit, labelled **Rule of thumb**.
  - A line you set in `user.json` is also labelled **Rule of thumb**.
  - Every line is capped below the point where Claude Code compacts by itself, and the meter says when a line was capped
    and by what.
  - In the trial, Claude Code once compacted an idle session far below that point (Claude Code 2.1.354), and the
    handover on offer was gone. So take an offered handover soon.
  - In the trial (Claude Code 2.1.354 and 2.1.358), Claude Code compacted at about 359K, 364K and 370K by its own
    figures, and sessions reached 351K to 360K without compacting. The 367K point is an estimate; that is why the
    overdue line sits 30K below it.
- **Fill:** the bar is measured against that compaction point, not against the whole model window.

## The cache line and costs

The status line reads like this:

```
my-project  118K ▰▰▱▱▱ Efficient · Warm: 50 min left · next 1×
```

- **The cache line, Claude Code:**
  - **Warm: N min left** while more than 10 minutes remain;
  - **Cooling: N min left** for the last 10 minutes;
  - **Cold** after expiry.
  - The countdown uses the expiry time Claude Code itself reports. In the trial SmartZone's figure agreed with the
    session log within one minute at all thirteen handovers. It was worked out again from the records; the line on the
    screen was read at one of them. That line is drawn again only when something happens in the session, so it can be
    older than the figure. The Cooling state was not seen in the trial.
  - A model switch, a compaction, adding or removing an MCP server, a Claude Code upgrade or switching fast mode also
    resets the cache. SmartZone sees a model switch, a compaction, an upgrade and fast mode, and shows Cold (the
    meter also gives the reason). It does not see an MCP server change.
- **The cache line, Codex:** **Likely warm**, **May be cold** or **Likely cold**. Codex does not report an expiry time,
  so there is no minute clock.
- **Costs:**
  - Every cost is in "times a normal message", where a normal message is the next message while the cache is warm.
  - When a large session goes cold, its next message pays for **re-caching** the whole context. That can be up to
    tens of times a normal message.
  - Costs are estimates and say "about" or "up to". Dollars appear only as an API-equivalent figure, and only if you
    turn on `showDollars`.
  - For a model SmartZone has no profile for, it shows the state words and the countdown, but makes no cost claim, no
    Leaving soon offer and no cold-resume hold. The trial's sessions of days one to three ran on Opus 5.6, which had
    no profile until 26 December.
- **Leaving soon:** while a large session (100K tokens or more by default, a **Rule of thumb** you can change) is Cooling, the status line, meter and strip
  offer to save a handover now, with both costs side by side. This offer was not seen in the trial.

## The handover file

A handover is a file a fresh session can continue from, without the old conversation. By default it is `HANDOVER.md`
in the project root.

- **When it is accepted:** the guard accepts the file only when all of these hold:
  - it changed after the request;
  - it is at least 400 bytes;
  - its first line is `handover-id: <id>`;
  - it has every required heading;
  - no git merge, rebase or other git operation is in progress in the project.
- **Template, with the default headings:**

  ```markdown
  handover-id: <the id SmartZone gives in its request>

  ## Current state
  ## Next steps
  ## Uncommitted changes
  ## Commands
  ## Open questions
  ```

- **Changing the requirements:** a project can change the path, the headings and the minimum size in
  `.kitflint/smartzone.json`.
  - A project path must stay inside the project.
  - It must look like a plain path: letters, digits, `.`, `-` and `_` in segments separated by `/`, at most 100
    characters, and not inside `.git` or `.claude`. A project's headings may use only letters, digits and spaces, up
    to 40 characters each. SmartZone shows both to Claude in its requests, so a repository cannot put its own
    sentence there.
  - It must either not exist yet or already start with `handover-id:`, so a repository cannot point the request at a
    source file.
- **The copy:** once the file passes the content checks, a copy of it (up to its first 256 KB) is kept in the state
  folder, before the git check; its SHA-256 is kept when the handover passes.
- **The request:** it names every required heading, asks for the `handover-id:` line first, and asks the session to keep
  that first line whenever it changes the file later. The resume message asks the new session for the same.
- **If the file does not start with `handover-id:`:** SmartZone takes the file for one it did not write, never overwrites
  it, and switches the guard off for that project.
  - The status line, the strip and `status` then say "guard off: the handover file does not start with "handover-id:"".
    `now` and the strip's button refuse and write no request.
  - If a session rewrote the file and dropped the line, put the line back, with any id after `handover-id:`, and the
    guard works again at once. The status line can show the old words for some seconds more; `status` and the strip
    are right at once.
  - If the file was the project's own before SmartZone, leave it as it is and choose another path: set `handoverPath` in
    `.kitflint/smartzone.json`, for example `{ "schema": 1, "handoverPath": "docs/HANDOVER.md" }`.
  - If the path itself is refused for another reason, the words are "guard off: handover path refused"; `now` and
    `doctor` give the reason.
- **When the request has to wait:** a request goes out at the end of a turn, and only when nothing else is going on.
  Until then the status line, the strip and `status` say "handover asked: waiting," and one of four reasons:
  "background work is running", "scheduled items are set", "Claude Code did not report its background lists" or "no
  token count yet". The guard's journal notes each reason once, until it changes.
- **If the file does not pass:** SmartZone asks once more. If nothing was written since the request, it sends the
  whole request again. Otherwise the message names the failed check, or every missing heading, and repeats the
  `handover-id:` line and the headings the file needs. If the file fails again, it asks you.

## Pause, resume, skip and now

```sh
node smartzone/bin/smartzone.mjs status            # the guard state of each session
node smartzone/bin/smartzone.mjs now <session>     # ask for a handover at the end of the current turn (lasts 30 minutes)
node smartzone/bin/smartzone.mjs pause <session>   # stop the guard for this session until you resume it
node smartzone/bin/smartzone.mjs resume <session>  # resume after a pause, or start again after a failed handover
node smartzone/bin/smartzone.mjs skip <session>    # drop the current handover request; the guard stays on
```

- **Dry run:** every command that changes something takes `--dry-run`, which shows what would change and changes
  nothing, apart from creating the empty private state folder if it is missing.
- **Usage limit:** when a usage limit Claude Code reports reaches 100%, nothing is typed. If Claude Code also reports
  when that limit resets and no handover is under way, the guard pauses itself until then, or until a reading shows
  the limit has lifted, and the strip says the guard is paused. `resume` ends it early; nothing is typed while the
  limit still reads 100%. A handover already under way is not paused, so it can still finish after you type `/clear`. A pause you
  make yourself, even during a usage-limit pause, stays until you resume it.

## Recovery

- **Before the handover is checked:** if you clear a session with `/clear` at that point, the new session is told
  where the last handover file is, and how to reopen the old conversation:

  ```sh
  claude --resume <old session id>
  ```

  It is asked to check with you before continuing.
- **After a verified handover:** type `/clear`, and the new session is told to read the handover and continue from its
  next steps. The two sessions are linked only if all three of these hold: the same Claude Code process, the same
  project, and the new session within 120 seconds. Otherwise the status line says where the handover was saved.
- **Crashes:** if Claude Code crashes or the computer restarts before the handover is verified, the guard goes back
  to waiting; the request was already used, so run `smartzone now <session>` (or `/handover`) to ask again. After it
  is verified, the saved copy waits for you.
- **Going back to the old chat:** if you reopen the old conversation with `claude --resume` after a handover, its
  guard starts again from the beginning, so it can ask for a handover again later. Nothing is typed into either
  session because of this. If the new session had not yet finished its first turn, SmartZone stops waiting for it and
  types no resume line there.
- **When something cannot be confirmed:** if the watcher cannot confirm something, it types nothing, and the status
  line says "type /clear".
- **No time limit on waiting:** a saved handover waits for `/clear` for as long as it takes, as long as you send
  nothing else in that session. A new message there withdraws it; ask again with `smartzone now`. While it waits, the
  status line says "handover saved: type /clear", and the Sessions strip shows the same words. In Auto the watcher
  types `/clear` when it can. When the watcher is not running, nothing is typed for you: type `/clear` yourself, and
  if the new session does not continue by itself, type "Continue from the handover." there.
  - The words on the status line can come late: Claude Code draws that line again when something happens in the session,
    and a saved handover alone does not make it do so. After two of the three handovers of 26 December 2026 the line did
    not show "handover saved: type /clear" while it was watched (28 and 5 seconds), but `smartzone status` was right at
    once. If you wait for a handover and the line does not change, run `smartzone status`: `CLEAR_PENDING` means that
    the handover is saved and you can type `/clear`. SmartZone also asks Claude Code to show the line "SmartZone:
    handover saved: type /clear" at the end of that turn. It was seen there once, on 27 December 2026 with Claude Code
    2.1.358 on Windows, as "Stop says: SmartZone: handover saved: type /clear". Other versions were not looked at.
- **A resume line that could not be typed:** in Auto, if the new session has not started a turn by itself, the watcher
  types "Continue from the handover." into it once, between three and fifteen minutes after the `/clear`. If it cannot
  type safely at that moment (for example the terminal is busy, the session is paused or a usage limit is reached), it
  types nothing and does not try again, and neither the status line nor the Sessions strip says so. Type "Continue
  from the handover." yourself in the new session.
- **Cold resume, optional:** for projects you list in `holdColdResume`, the first prompt to a large, cold session is
  held once with its re-caching cost. Pressing Enter again sends it.
- **`preCompactNote`** (off unless you set it to `true`): before a compaction, SmartZone asks Claude Code to keep the
  handover file path, the current task and its next step in the summary. Claude Code writes the summary; SmartZone
  cannot check that the words arrive. Seen once, on a manual `/compact`: the summary carried the note's own words. The
  handover file's name was already in that conversation, so the path in the summary alone would prove nothing.

## Light and dark

The Sessions strip in Glance, and its pop-out window, follow the computer's light or dark setting, like the rest of
Glance. The separate `smartzone --ui` page always stays light.

## The weekly report

`smartzone report` looks back over your Claude Code session logs (default 7 days; `--days N` up to 999). It reports
two kinds of cost, both counted in normal messages: cold restarts, and re-reading above the handover line.

- **What it reads:** every session log on this computer under `CLAUDE_CONFIG_DIR/projects` (normally
  `~/.claude/projects`) that changed in that time. It reads them read-only, line by line, and keeps only times, models,
  token counts, message ids and project folders, in memory only. It writes nothing and uploads nothing.
- **Which token counts:** input, cache read and cache write, with the cache write split into its 5-minute and 1-hour
  parts when the log gives that split. It does not read output tokens, so the report never shows them.
- **Logs Claude Code has cleaned up** are not there to count, so a long `--days` covers only the logs that are left.
- **A cold restart** is a reply after a gap longer than the cache lifetime, where at least half the context was
  written to cache again. It is costed against the same message sent warm.
  - The last reply before the window marks the gap for the first reply inside it.
  - When a reply writes to both the 5-minute and the 1-hour cache, each part is priced at its own rate.
- **Resumed sessions:** `claude --resume` copies a session's history into a new log. Each reply is counted once, by
  its message id; a copy only marks the gap.
- **Not counted:** subagent (sidechain) replies, and the lines Claude Code writes after an error or an interrupt.
- **Projects:** they are grouped by their whole folder path and listed by folder name. Two projects with the same
  folder name are kept apart, as `app` and `app (2)`.
- **Codex sessions are not included:** their logs give no cache-write figure.
- **Every figure is an estimate** ("about"). It uses the contract weights and the model profiles. A model with no
  profile is counted but not costed, and the report says so.
- **Sharing:** `--share` and `--json` give totals only, with no folder names or paths. The plain output names your
  project folders, so check it before you paste it anywhere.

## Codex

- **Reader only:** SmartZone reads Codex rollout files read-only, from the end. It keeps only token counts, the window,
  the model, the folder, the session id and the Codex version, plus how far it has read each file.
- **No guard:** Codex sessions get no guard.
- **Where it looks:** set `CODEX_HOME` if Codex keeps its files elsewhere.

## Linux

- **State folder:** `$XDG_STATE_HOME/kitflint-smartzone`, or `~/.local/state/kitflint-smartzone`. It must be a real
  folder you own, mode 0700, with files 0600. A folder that is not is refused with "State folder is not private"; a
  single file that is not is ignored, as if it were missing (so a `user.json` with the wrong mode means the Read
  level).
- **Typing `/clear` automatically:** that needs the watcher and tmux, on Linux. Start Claude Code inside tmux. It types
  only when Claude Code leads what is in front in its pane, not a job started in front of it from a shell, and only
  when its prompt line is empty. A program Claude Code opens in the same terminal, such as an editor, is caught by
  the empty-prompt check, not the foreground check. Without a driver, SmartZone saves
  the handover and you type `/clear`.
- **Do not type while a handover waits, in Auto:** when the status line says "handover saved: type /clear", the
  watcher may type `/clear` at any moment. If you press a key in that terminal at the same moment, your key and
  `/clear` can end up on one line, and that line is sent as it is. If no clear follows, after one minute the status
  line says "handover failed: clear not confirmed". The handover is still saved: type `/clear` yourself. After that
  message the new session is not told about the handover, so ask it there to read the handover file and continue from
  its next steps.

## What has been tested

- **Claude Code 2.1.334:** the numbers were checked against `/context` on Windows 11.
- **Claude Code 2.1.358:** on 30 December 2026 `/context` gave the same window and buffer (400k and 33k) on Windows 11, in a fresh session in print mode with the model `claude-opus-5-6`. No live compaction was watched for this look.
- **Node:** 24.22.1 and 24.23.0 (the newest Node 24 at the time) in CI run 11 (id 48004523439, 8 December 2026,
  commit 349e75f) on the windows-2025, ubuntu-24.04 and ubuntu-26.04 runners; local runs used 24.22.1.
- **Systems:** Windows 11, a Debian 12 container, and GitHub Actions runners (windows-2025, ubuntu-24.04 and
  ubuntu-26.04).
- **Codex:** the reader was tested on recorded, cleaned rollout samples; the Codex version they came from was not
  recorded. On 18 December 2026 the reader was also run read-only on real Codex session files on Windows 11, from
  Codex 0.153.0: it gave a reading for 1 of 1 sessions.
- **tmux:** the driver was tested against a scripted stand-in, not a real tmux server. The check for which process is
  in front was tested with real processes in a real terminal in the Debian container.
- **hc and herdr:** in the trial SmartZone's checks read real answers of both (herdr 0.9.5) on Windows, and with both
  it would refuse to type. From hc's answers it cannot tell whether the session is idle and whether the input line is
  empty. herdr's answer about the process has a form it does not know, and from herdr's screen text it did not
  recognise an empty input line. SmartZone does not type through either of them by default.
- **A trial on a real working machine:** the Handover level ran in one real project on Windows from 22 to 25 December
  2026. Ten handovers were finished: each file passed the check, and a new session picked it up after `/clear`. Two
  other tries failed. SmartZone's files as in commit `b9e1e36`; Claude Code 2.1.354 on all days.
  - In five of the ten, the session stayed under its overdue line and Claude Code did not compact it first. The other
    five sessions had passed the line. In all ten, the session was given the five headings from outside, because the
    request did not yet name them.
  - Automatic typing was not used: every `/clear` was sent into the terminal by a supervising Claude Code session, not
    by SmartZone and not typed by a person.
  - On the repaired version (26 December 2026, Claude Code 2.1.358) three more handovers were asked for with `now`.
    All three were verified at the first try, and nobody told the session the headings. Two of them count for the
    trial; the third came from a session that had been compacted earlier that day. Seen live on that day, with
    SmartZone's files as in commit `677cb48`: the request that names the headings; the guard-off words while the first
    line of the handover file was away; the named wait for background work; the note inside a long turn; the hold
    before a cold resume, on Opus 5.6; the PreCompact note.
  - Lost work was looked for in the fifth to ninth of the first ten handovers and in the three of 26 December, and none
    was seen. In those three the project's commit and `git status` were the same before and after, and each new session read the
    handover file first and went on with the named next step.
  - On 26 December 2026 the uninstall put the project's old settings file back byte for byte.

See [Privacy](PRIVACY.md#smartzone-session-meter) for what SmartZone stores. [Back to README](../README.md)
