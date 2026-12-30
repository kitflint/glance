# Compatibility

| Area | Current evidence and limits |
| --- | --- |
| Platform | **v0.3.0 · Windows x64 and Linux x64.** macOS isn't supported yet; Glance won't start there, nor on Linux with musl or on other processors. Windows checks used Windows 11 x64 and writable local NTFS board directories. Linux checks used ext4 board folders; see [Linux test scope](#linux-test-scope). The checks on this page used Node.js 24.22.1, except where a version is named. GitHub's automated run tests Node.js 24.22.1 and the newest Node.js 24 on windows-2025, ubuntu-24.04 and ubuntu-26.04. Other filesystems and synchronized board directories are outside the verified scope. |
| Local visual board | Synthetic checks covered create, edit, reopen, review and local security. All six browser journeys (core, public report, review, security, GitHub connection and GitHub publication) passed at desktop and narrow widths, on Windows with Chrome 158, and on Ubuntu 24.04 and 26.04 with Chrome 158 in containers. A first run on Ubuntu 24.04 under WSLg passed with a visible Chrome window. |
| Automated checks | The typecheck and the full serial suite, 22 files with 211 cases, run on both systems with Node.js 24.22.1. On Windows x64, 186 cases passed and 25 Linux-only cases were skipped, with none failing. On Linux, 209 cases passed and 2 were skipped (a macOS case and a Windows case) on Ubuntu 24.04 and on Fedora 45. On Ubuntu 26.04 one timing case failed under load; it passed after its wait limit was raised. One case was added after those runs (a check that the Linux test set-up without a keyring leaves no session bus to reach): the suite of 22 files with 212 cases then passed on Windows 11 x64 (187 passed, the same 25 cases skipped) and in a Debian 12 container (210 passed, 2 skipped), with none failing. The v0.1.0 release had 159 cases in 15 files. Those counts are for v0.2.0 and v0.1.0. For v0.3.0, on 30 December 2026 at commit `43c21d2` on Windows 11 x64 with Node.js 24.22.1, the typecheck passed; the full suite, 26 files with 323 cases, gave 295 passed, 28 skipped and none failed; and the SmartZone suite, 24 files with 350 cases, gave 340 passed, 10 skipped and none failed. |
| Local MCP | Two actual assistant products completed a read and a guarded title update on a synthetic board on Windows: **Claude Desktop** 5.11492.5.0 (x64) and **Claude Code** 2.1.325. Each update committed exactly one revision, and the task stayed unreviewed. Earlier bundled Codex CLI attempts produced no verifiable Glance calls. **On Linux no MCP client has been tested yet.** The MCP server's automated tests pass there. Other clients are untested. See [Local MCP tools](MCP.md#tested-clients). |
| Public report export | The corrected package passed the local public-report browser journey, including desktop and narrow layout, keyboard navigation and exact HTML, Markdown and JSON downloads. |
| GitHub import | Live checks against a private test repository used the KitFlint Glance GitHub App, device sign-in and Windows Credential Manager. Issues imported with identity and freshness. Pull requests, a pull-request review, workflow runs and an empty releases scope were observed with commit identity. A pull request was not counted as an issue. A saved sign-in kept working about 12 and 20 hours after it was saved, beyond the access-token lifetime, which indicates automatic renewal. The renewal exchange itself was not observed; automated tests cover the renewal path. **On Linux, the live checks ran on 8 December 2026 on Ubuntu 24.04 under WSL2 with WSLg and GNOME Keyring,** against the same private test repository: device sign-in, issue import, a title-only publication confirmed by readback, a refresh from the keyring after a restart, a refresh after the app authorization was revoked that failed safely and kept the board, and **Disconnect locally** with confirmed credential cleanup. No real Ubuntu desktop login was tested; the test script unlocked the keyring. Renewal beyond the access-token lifetime was observed on Windows only. Earlier, sign-in, refresh and disconnect were also checked on Linux against a synthetic GitHub provider with GNOME Keyring: the keyring held the sign-in, no file held the token, and disconnect removed it. |
| GitHub issue publication | Live checks created one issue with its title only and later updated that issue's title through the reviewed preview. Each result was confirmed by readback, and a refresh reconciled the saved board. After the app authorization was revoked on GitHub, a refresh failed safely, asked for a new sign-in, did not retry and kept all board data. **Disconnect locally** confirmed credential cleanup and kept cached observations. |
| Source-package installation and release | The v0.2.0 source package passed a clean dependency install with Node.js 24.22.1 and npm 12.2.2: on Windows with a fresh cache, and on Linux with an npm cache prepared from the same lockfile. Each system installed only its own keyring binding. An install from the registry on Linux is untested. The public v0.1.0 release package, downloaded fresh, passed a clean install, the full test suite and the browser journeys on Windows. The v0.3.0 npm package is started from its package file with npx in GitHub's automated run, on Windows and on Linux; an install from the npm registry was not tested before the release. Independent first-user setup remains unverified. See the [Quickstart](QUICKSTART.md). |

The development compiler is TypeScript 5.9.3 with Node types 24.10.1. Browser verification used Chrome 158 with Playwright 1.62.1 on Windows and playwright-core 1.62.1 on Linux. The v0.1.0 checks used Chrome 157.0.8103.51. See [Contributing](../CONTRIBUTING.md) for the existing commands and [Third-party notices](../THIRD-PARTY-NOTICES.md) for the dependency versions. The source archive does not bundle Node, Chrome or Playwright.

## Linux test scope

| Check | Where it ran | What it does not show |
| --- | --- | --- |
| Full suite, keyring states, journeys | Docker containers on a Windows PC: Ubuntu 24.04, Ubuntu 26.04 and Fedora 45, as a non-root user. Fedora ran the suite only. | Docker Desktop's kernel, not a distribution kernel. No desktop session: the keyring ran without a login. Chrome needed a relaxed container sandbox setting. |
| First run | Ubuntu 24.04.5 under WSL2 with WSLg. `npm start`, sample board, save, reopen, three exports and **Quit**, then GNOME Keyring sign-in and disconnect with a synthetic provider, then removal. | WSLg is not a real desktop login, and the keyring was unlocked by hand. WSL is not a supported target. |
| Live GitHub | Ubuntu 24.04 under WSL2 with WSLg and GNOME Keyring, on 8 December 2026. Device sign-in, import from a private test repository owned by an organization, a title-only publication with readback, a restart, a safe refresh after revocation and **Disconnect locally**. | No real Ubuntu desktop login was tested; the test script unlocked the keyring. One repository and one account type. WSL is not a supported target. |
| Security | A synthetic sign-in on Ubuntu with umask 0002. Files Glance made were readable only by the user, the token text was in no file, and disconnect removed the keyring item. | A board folder you choose, or a board file you copy in, keeps the mode you gave it. |

Not yet tested on Linux: a real desktop install, a keyring unlocked at login, KWallet and other keyrings, live GitHub outside WSLg, MCP clients, an install from the registry, filesystems other than ext4, and performance.

## Developer-operated first-use checks

The foreground `npm start` walkthrough used a disposable synthetic board. After an interrupted launch, a later run verified that a task edit and linked failed observation survived reopening, with the task still unreviewed. Its private download failed.

The follow-up used the private source package with reused, verified dependencies. The private JSON backup matched the saved board at revision 3. The downloaded local public JSON matched the preview’s SHA-256 and excluded private notes, evidence details and paths, and review history. A restore through the UI kept the board, task and evidence IDs in a fresh generation at revision 1. HTML and Markdown downloads were covered by the earlier browser journey.

Both follow-up hosts exited with code `0` after **Quit**. The identified hosts, listeners and nine observed Chrome processes were absent afterward. Process snapshots can miss short-lived descendants. A later removal check on 15 November 2026 followed [Remove Glance](QUICKSTART.md#remove-glance) on a disposable package copy. The app directory was removed, and no Glance process, service, scheduled task or current-user registry key remained. On Linux under WSLg, removal left no Glance process, keyring item or file. The [independent pilot](PILOT-FEEDBACK.md) remains pending.

## Local resource baseline

Measured on 14 November 2026 on one Windows x64 machine with 32 GiB RAM, using a synthetic 36-task board. Linux was not measured.

| Measurement | HTTP host | Local MCP process |
| --- | ---: | ---: |
| Startup | 1.654 s to HTTP 200 | 1.747 s to first overview |
| Maximum sampled working set | 73.8 MiB | 86.5 MiB |
| Maximum sampled private memory | 80.9 MiB | 96.8 MiB |
| CPU time over about 30 seconds idle | 31.25 ms | 15.625 ms |
| Normal exit | 29.4 ms after Quit | 35.5 ms after EOF |
| Listener refused a new connection | 32.8 ms after Quit | Stdio only |

Each app process had 31 samples. All six observed processes exited. Browser memory and OS-wide network activity were not measured. In the live checks, GitHub traffic happened only after an explicit refresh or publish action, and each host exited with code `0` after **Quit**. This baseline covers the tested workload and machine. Performance on low-memory PCs and at maximum board size remains unverified.

[Back to README](../README.md)
