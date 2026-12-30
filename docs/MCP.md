# Local MCP tools

A compatible local MCP client can start a stdio connection against a saved board. The connection exposes board data to the client you choose and may expose it to that client's assistant provider. Use a board you are willing to share and grant access explicitly in your client. Glance leaves client settings and permissions under your control. See [Privacy](PRIVACY.md) and [Compatibility](COMPATIBILITY.md) before connecting.

## Start a read-only connection

The quickest way is the connection helper. It prints the exact Claude Code command and the Claude Desktop JSON for your board, with the real paths of your Node executable, Glance and the board filled in. It writes nothing, so you stay in charge of your assistant's settings:

The examples below are for the source archive, where the paths point into the unpacked directory. The npm package holds the same two programs under the names `kitflint-glance-mcp` and `kitflint-glance-mcp-setup`. Connecting an assistant to a Glance that was started with `npx` has not been tested yet.

~~~powershell
& "C:/Tools/node/node.exe" "D:/Apps/kitflint-glance/src/mcp-setup.ts" --root "$HOME/Boards/MyProject"
~~~

On Linux: `/usr/local/bin/node "$HOME/apps/kitflint-glance/src/mcp-setup.ts" --root "$HOME/boards/my-project"`. Add `--allow-writes` at the end only if you want the printed lines to grant write access (see below). Run it with the Node you will connect with, because that executable's path goes into the lines. The shapes below are the same lines written by hand.

After the dependencies are available, use Node.js 24, from **24.22.1** up, directly. Put your own absolute executable, script and board paths in the client's command and arguments fields. This is an example command shape for a local stdio client on Windows. Each client supplies its own settings format.

~~~json
{
  "command": "C:/Tools/node/node.exe",
  "args": [
    "D:/Apps/kitflint-glance/src/mcp-main.ts",
    "--root",
    "C:/Users/YourName/Boards/MyProject"
  ]
}
~~~

Put your own Windows user name in place of YourName.

On Linux, use the same shape with your own absolute paths:

~~~json
{
  "command": "/usr/local/bin/node",
  "args": [
    "/home/you/apps/kitflint-glance/src/mcp-main.ts",
    "--root",
    "/home/you/boards/my-project"
  ]
}
~~~

From the app directory a developer can also start it with `npm run mcp -- --root "$HOME/Boards/MyProject"`. The direct executable form keeps npm's script banner out of a client connection. The server uses `stdout` for MCP protocol messages and has no network listener. The default connection uses the restricted reader and performs no repair or file changes.

## Tested clients

These clients completed a read and a guarded title update on Windows x64 with a synthetic board. **No client has been tested on Linux yet.** Use your own absolute paths.

| Client | Tested version | Where to add the server |
| --- | --- | --- |
| Claude Desktop | 5.11492.5.0 (x64) | **Settings** → **Developer** → **Edit Config**, add the server under `mcpServers`, then restart Claude Desktop. Approve each tool call when asked. |
| Claude Code | 2.1.325 on Windows; untested on Linux | Run `claude mcp add glance -- "C:/Tools/node/node.exe" "D:/Apps/kitflint-glance/src/mcp-main.ts" --root "$HOME/Boards/MyProject"`, or pass a JSON file with `--mcp-config`. On Linux the same command takes Linux paths, for example `claude mcp add glance -- /usr/local/bin/node "$HOME/apps/kitflint-glance/src/mcp-main.ts" --root "$HOME/boards/my-project"`. Allow the Glance tools when prompted, or list them with `--allowedTools`. |

Ask the assistant to call `glance_list_tasks` before reading or editing a task, so that it can find the task ID. Other MCP clients that support local stdio servers are untested.

## Seven read tools

| Tool | Saved data returned |
| --- | --- |
| `glance_read_overview` | Project, progress, milestones and workstreams |
| `glance_list_tasks` | Task summaries and review states in saved order |
| `glance_read_task` | One full task with current review state and latest review metadata |
| `glance_list_evidence` | Evidence in saved order, including failed and superseded entries |
| `glance_github_overview` | Cached repository, collection scopes and times, counts and publication summary |
| `glance_github_list` | Paged cached issue mappings or GitHub facts |
| `glance_github_task` | Saved issue mapping, local values, pending fields and cached publication information for one task |

Start lists at offset zero. Use the returned version as `expectedVersion` for subsequent pages and task details. `glance_read_task` takes `id`, and `glance_github_task` takes `taskId`. The GitHub list takes `kind` (`mappings` or `facts`), `offset` and `limit`. A revision conflict means the saved board advanced. Start paging again at offset zero. If a writer is busy, wait for it to finish and make a new explicit read. If the board stays busy while nothing is writing to it (no Glance is open on it and no assistant is saving), a save was cut off, for example by a crash or a power cut. Start Glance on that board folder, let the board load and save one change: that clears what the unfinished save left behind. Then make a new read. If a result exceeds the MCP limit, request a smaller page or use the local board or an export. If a tool reports that the board requires recovery, recover it in the local board, then start a new MCP connection: a running connection does not pick the board up again.

GitHub reads use only saved data in either MCP mode. The tools do not sign in, select a repository, refresh, publish, disconnect, open evidence locations or verify them. The GitHub controls are in the local visual board.

## Opt in to an eighth tool

Only add the exact final argument `--allow-writes` when you intend to grant local write access. A direct PowerShell example is:

~~~powershell
& "C:/Tools/node/node.exe" "D:/Apps/kitflint-glance/src/mcp-main.ts" --root "$HOME/Boards/MyProject" --allow-writes
~~~

The equivalent developer command is `npm run mcp -- --root "$HOME/Boards/MyProject" --allow-writes`. Write mode opens the existing board in writable mode for both reads and updates. Even a read in that mode can apply SQLite rollback-journal recovery or writable configuration.

An open Glance tab shows an assistant's saved change within a few seconds while the tab is visible. If you are editing in Glance at that moment, your draft is kept, and saving shows both versions to compare first.

`glance_update_board` takes `boardId`, `expectedVersion` and one operation. It can edit the project (including its linked project folders), add or edit milestones, workstreams, tasks and criteria, and append evidence, optionally linked to one task with `taskId`. It cannot initialize, import, recover, restore, export or delete a board, record human acceptance, verify evidence, execute commands or mutate GitHub. The response includes the saved board ID, version and timestamp, whether the change committed and any created IDs. A valid no-op retains the saved version. A refused update names the request fields that failed in `fields` (names only, never values).

On a version conflict, read the saved board and decide whether the change still applies. After a lost response, unknown outcome or disconnect, read and compare the saved board before issuing another update. The adapter never retries or replays a change. The adapter closes its own connection when a client sends a line that is not valid JSON or more than 64 KiB without a line end, sends more than 32 messages in one second, reuses the id of a request that is still pending, has more than 8 requests pending or more than 128 KiB of pending requests, or cancels a pending request. It also closes the connection when one of its answers is larger than 512 KiB, when more than 1 MiB of answers wait to be sent, when an answer cannot be sent within 2 seconds, or when sending fails or the connection reports an error. Closing the connection cannot undo a committed change. Wait for the previous process to exit before starting another connection. The adapter does not reconnect automatically, and forced termination, such as Windows ending the process or `kill -9` on Linux, can exit without application cleanup.

[Back to README](../README.md)
