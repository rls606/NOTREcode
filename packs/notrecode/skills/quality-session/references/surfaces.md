# Driving each surface

Build once (`pnpm install --frozen-lockfile` + `node apps/cli/build.ts --no-binaries`), then drive
`apps/cli/dist/notre.mjs` by absolute path so no `PNPM`/`node_modules/.bin` shim hides which build answered.

## CLI

1. Start from the doc, not from `--help`: `docs/start/quick-start.md`, `docs/guide/plugin-author.md`, then
   `notre <command> --help` for each step. Paste the exact command the page prints.
2. Reach the states a tutorial never does: fresh directory with no `.notrecode`, empty home, second `notre serve`, archive
   the only thread, remove a built-in plugin, pipe `notre setup` (`</dev/null`), unknown command with `--help`.
3. Read exit codes out loud (`cmd; echo EXIT=$?`): a message that contradicts its exit code is a finding.
4. Times: `/usr/bin/time -p notre status` three times on macOS; on Linux, spawn-and-read-`/proc`. Report the median, never
   a single run.
5. Generated help is a contract: `notre --help` in an empty directory must list the generated commands, and
   `pnpm run regen -- --check` must be current.

## Web

1. `notre serve --port 7398` in tmux; open the printed `#login=` link (one use, 10 minutes).
2. Playwright (`pnpm exec playwright --version`, 1.65.1 in this repo) at **1280x900** and **390x844**, real Chrome UA.
   Launch once, open a fresh context per state, and collect all four evidence streams on every page:
   `console` (`error`/`warning`), `pageerror`, `requestfailed`, `response` with status ≥ 400. A run with four empty
   arrays is the only run you may describe as clean.
3. Walk the first-run path with no model account: send a message from a thread and read what comes back. Then Settings
   (16 sections), Plugins (enable `backlog`), the board the launcher opens, the bell with a pending sign-in request
   (`POST /web/request`), ⌘K, `/` in an empty composer, inline rename, archive + Undo, "Share as draft".
4. Phone pass at 390: the top strip, the Menu drawer, a thread, the composer, the settings sheet. Check page
   `scrollWidth <= clientWidth`, and measure interactive targets (`>= 44 px` under a finger).
5. Screenshot every finding as `NN-state-name.png` into `qa-<surface>-shots/` beside the report, named after the state,
   not the number, and capture the settled state for anything that paints later.
6. Before filing a layout bug, measure: the element's box, its parent's box, and the overlap. "Looks clipped" needs the
   numbers from the running page, not from the source.

## TUI

1. tmux is the terminal: `tmux new-session -d -s qa-tui -x 100 -y 30 "NOTRECODE_HOME=… node apps/cli/dist/notre.mjs tui"`,
   then `tmux send-keys -t qa-tui ...` and `tmux capture-pane -p -t qa-tui -S -100`.
2. Capture the frame, not the typing: `capture-pane -p` renders the screen the user sees, including the bug (a
   transparent overlay, a border landing on another pane, a truncated status line).
3. Cover both sizes — 100x30 and 120x40 — because truncation is width-dependent; then resize the live session
   (`tmux resize-window -t qa-tui -x 80 -y 24`) and capture again.
4. Keys worth trying: `?` (help), `f1` / `/help`, `ctrl+p` (palette), `ctrl+t` (inbox), `/` (slash list, including
   `/budgets`, `/portals`, `/usage`), `tab`/`enter`/`ctrl+j`, `ctrl+q`. A key that types a character instead of acting is
   a finding.
5. Remote TUI: `notre tui --url <the paired server's address>` — the pairing supplies its token, so no exported
   `NOTRECODE_TOKEN`. `tui` still has no `--server`, which is worth re-filing if every other command has it. For a
   reconnect story, kill the far `notre serve`,
   capture three frames (idle, after `tab`, after `?`), restart it, capture again, and report whether the footer ever
   distinguishes "idle" from "the other end is gone".
6. For a remote run with no tmux, a Python `pty.fork` + `select` loop gives the same frames as long as you strip ANSI
   before writing them to the report.

## Remote

1. Both sides on one commit; the server binds its tailnet address and its own scratch home (see
   [setup.md](setup.md)). Nothing else may write `~/.notrecode` on either machine.
2. Client CLI through the pairing: `notre threads list --server <name>`, `notre chat <thread> "<msg>" --attach <file>
   --server <name>`, `notre threads new ... --server <name>` (then `--json` to see which project recorded it),
   `notre servers list`, `notre web servers`, `notre web open <name>`.
3. Sign-in without a browser, to pin down one step at a time — every pre-auth POST is same-origin, so send `Origin`:

   ```sh
   link=$(notre web login --json | jq -r .link); code=${link##*#login=}
   curl -sS -X POST "$URL/web/login" -H "origin: $URL" -H 'content-type: application/json' \
     -d "{\"code\":\"$code\"}"                       # → session token, once
   curl -sS -X POST "$URL/web/request" -H "origin: $URL" -H 'content-type: application/json' \
     -d '{"name":"qa"}'                              # → request id + match code
   notre web requests                                  # the pending row, its code, its expiry
   NOTRECODE_HOME=<server home> notre approve <code>      # the approval the page tells you to run
   curl -sS -X POST "$URL/web/request/status" -H "origin: $URL" -H 'content-type: application/json' \
     -d "{\"requestId\":\"<id>\"}"                    # → Approved + token on the next poll
   ```

   Run the approval command exactly as printed, with no extra env, and record that it fails on a non-default home:
   the page and the CLI disagree about which home holds the request, and three different shapes name one request
   (match code, request id, approval id).

4. Browser side: the same two widths against `http://<tailnet-ip>:<port>/`, screenshot before and after approval
   (`03-after-*.png`): what a signed-in remote visitor lands on is a finding of its own.
5. Cross-client consistency: a thread created in the remote TUI must appear in the Mac's list and the browser sidebar;
   `notre server clients` must agree with what you did.
