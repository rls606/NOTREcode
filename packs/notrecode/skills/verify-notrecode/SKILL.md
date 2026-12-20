---
name: verify-notrecode
description: Verify a notrecode change on the real app through ONE scripted scratch instance — start web + kernel on a scratch NOTRECODE_HOME and --port 0 with the scripted model (no tokens), drive it from the CLI and the browser, capture screenshots (desktop and phone) and CLI recordings, tear it down completely. Use instead of hand-building a dev environment, whenever a change needs proof on the running app (golden rule 9), when looking for existing evidence of a feature, or after adding or renaming an operation (the feature map must follow).
---

# Verify notrecode

One command family, `node verification/src/scratch/main.ts` (from the repo root), owns the whole loop. Never start
`apps/web/src/dev.ts` by hand, never reuse `~/.notrecode`, never kill by pattern.

**Cost: none.** The instance runs on the scripted model (`NOTRECODE_SCRIPTED_MODEL`, replies `Scratch reply N: …`) in a
sealed environment: no provider key, no `~/.notrecode`, `HOME` inside the scratch dir, so no signed-in CLI is adopted and
no token or subscription can be spent. A change that needs a real model is a periodic check
([verification/README.md](../../../verification/README.md)), not this skill.

## 1. Prove the harness works (first, and after touching it)

```sh
node verification/src/scratch/main.ts smoke     # ~90 s: up → doctor → 4 CLI calls → desktop + phone shots → down
node verification/src/scratch/main.ts map --check
```

`smoke` exits 0 only when every step and the teardown passed; the transcript is `<evidence>/smoke.txt`.

## 2. Drive one instance

```sh
S="node verification/src/scratch/main.ts"
$S up                                    # prints web URL, home, pid and `export NOTRECODE_VERIFY_DIR=…`
export NOTRECODE_VERIFY_DIR=<dir it printed>
$S doctor                                # read-only; each ✗ names its fix
$S notre -- threads new "my check"         # the real `notre` on the scratch home; recorded in <evidence>/cli.txt
$S notre -- -p "hello"                     # a whole agent turn, scripted
$S shot --name my-check --expect "my check" --phone-tap Threads   # <evidence>/my-check-{desktop,phone}.webp
$S down --dry-run && $S down             # stops the process group, deletes the dir, proves 0 processes remain
$S gc --dry-run                          # lists instances whose owner died or lease expired; `gc` reaps them
```

1. `--evidence <dir>` on `up`/`smoke` picks where evidence goes (default `verification/results/scratch/<time>/`,
   gitignored). Committed evidence belongs next to the feature (`apps/web/artifacts`, `apps/cli/artifacts`): copy the
   files you keep there.
2. `up --turns <file>` replays your own scripted turns, a JSON array of `{"text": […]}` / `{"toolCalls": […]}` objects
   (the `NOTRECODE_SCRIPTED_MODEL` shape), instead of the default `Scratch reply N` lines: a `toolCalls` turn makes the
   agent issue a real tool call, so the thread draws a real tool row for the screenshot. A turn's `"match": "<regex>"`
   (tested against the conversation's first user message) gives it to that thread only, exactly as `notre` plays it, so a
   second thread or a retry cannot take a turn scripted for another; without any `match` the turns play in file order.
   A tool the agent only finds through `tools_search` (a plugin's, like `whiteboard_draw`) needs a
   `{"toolCalls":[{"name":"tools_search","params":{"query":"select:whiteboard.draw"}}]}` turn first. A missing or non-array file
   exits non-zero naming `--turns` before anything starts. `up --project <dir>` boots the server on that folder: without
   it the instance has no project, so the project-scoped built-ins (the file and shell tools, their Files panel, the
   palette's Files tab) load nothing. With it the agent offers the same tools `notre serve` does, so a scripted `shell_run`
   turn runs; `shell.run` is a mutation, so under the default `ask` mode the turn parks until it is approved
   (`runs.approve`, or Allow once on the page) and only then writes its file.
3. `up --pass-env NAME[,NAME…]` also hands the server those variables from your shell, never printed (a missing one
   is refused by name). `secret:ALIAS` reads `NOTRECODE_SECRET_ALIAS`, the variable the server resolves that reference
   from: a live proof the owner named runs as
   `NOTRECODE_SECRET_DISCORD_BOT_TOKEN="$(…)" $S up --pass-env secret:DISCORD_BOT_TOKEN`. The seal's own variables
   (`HOME`, `NOTRECODE_HOME`, the scripted model) cannot be passed.
   `up --config key=value` (repeatable) writes a setting into the scratch home through `notre config set` before the
   server boots, so a plugin configured at boot (chat-bridge's Discord listener) starts with it, and each value is read
   by its setting's Schema (`chat-bridge.discordGuild=123456789012345678` stays text, `server.port=8123` is a number).
   An unknown key or an invalid value is refused by key before anything starts; no value is printed. With the bot token
   above: `$S up --pass-env secret:DISCORD_BOT_TOKEN --config chat-bridge.enabled=true --config chat-bridge.discordGuild=…`.
   Only one server listens per bot (the lock in [chat-bridge's README](../../../plugins/chat-bridge/README.md#one-server-per-bot)):
   while the owner's server holds it, the scratch one reports `standby` naming that holder and never answers. Ask the
   owner to run `$S notre -- chat-bridge takeover --confirm` (person-only). Their server waits in standby meanwhile and
   takes the bot back by itself: within 30 s of `down` (a clean stop deletes the lock), or 90 s after a crash.
4. `shot` waits for the live connection and for `--expect` to be **visible** before shooting; on failure it saves
   `<name>-<viewport>-failed.png`: look at it first. `--click <text>` clicks that exact text first, which is how a
   screenshot opens a thread's timeline (click its sidebar row) rather than the new-thread page.
5. `--click`, `--select <css>`, `--type <css>=<text>` and `--role <role>:<name>` form one ordered list, run in flag
   order on **every** viewport. `--select '#open-settings'` clicks the one visible element that selector matches;
   `--type '#config-search=token'` fills that one visible element with the text after the first `=` (a search box, a
   filter, a field), quoting text that itself holds one: `--type "#config-search='a=b'"`; `--role 'tab:Usage'` clicks
   the one visible element with that ARIA role and exact accessible name. All of them search the topmost open dialog
   first, so a tab inside Settings is never confused with the rail tab behind it, and all refuse, naming the selector or
   role, when nothing or more than one visible element matches. Reach Settings › Usage on both viewports (a phone opens
   its Menu drawer first; the steps are the same list), and show a filtered Settings list with a typed query:

   ```sh
   $S shot --name settings-usage --phone-tap Menu --select '#open-settings' --role 'tab:Usage' \
     --expect "No model calls recorded per thread yet."
   $S shot --name settings-token-filter --select '#open-settings' --type '#config-search=token' \
     --expect "Token"
   ```

6. On a phone (390×844) the thread list is the `Threads` switcher item, not a sidebar: pass `--phone-tap Threads`.
7. Page-level actions through WebMCP need a person: they click **Pair WebMCP** in the tab and give you the pairing id,
   then `$S notre -- page tools --remote --pairing <id>` and `$S notre -- page call page.state --remote --pairing <id>`.
   There is no `--launch` and no unattended pairing; with nobody at the browser, drive the scratch page with `shot`
   (Playwright) instead. `notre guide page` has the whole flow.
8. `--json` on any command prints the result as one JSON line.
9. Never guess a command or a flag: `notre --help` prints the everyday commands and names the groups, `notre help <group>`
   (or `notre <group> --help`) one group, `notre --help --all` every hand-written and generated command, and
   `notre ops list --json` the operation registry the generated commands come from.

### Capture comparably: four cells, one fixture

A visual claim needs all four cells of **one** fixture. Two shots taken on two instances, at two widths, after two
different action paths are two anecdotes, not a before/after.

| Cell          | How                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------- |
| desktop light | `$S shot --name <feature>-light …` (1280×800; `--viewport` defaults to `both`)                       |
| phone light   | the same command (390×844, touch)                                                                    |
| desktop dark  | `$S notre -- config set web.theme '{"mode":"dark","name":"default"}'`, then the same shot as `-dark` |
| phone dark    | the same instance, still dark                                                                        |

1. **One `up` … one `down` covers every cell.** `web.theme` is installation state (`notre config set`, Settings' theme
   switch, the palette's `Theme: dark`), and `shot` opens a fresh page that reads it at connect: no reload, no restart,
   no second instance. Set it back to `{"mode":"system"}` before `down` only so a reused `--evidence` dir does not read
   as a dark run.
2. **`shot` is light-only by construction.** It opens Playwright's default scheme with `reducedMotion: 'reduce'` and
   animations finished, and there is no `--scheme` flag: dark comes from `web.theme`, which is also what a person sees
   on their own device. Never call a light capture a dark one because the source sets a dark token.
3. **The fixture is the same on both sides.** Decide it once — a fresh home (the **no-auth fixture**: no provider key,
   `HOME` inside the scratch dir, scripted replies, `doctor` proves it) or `up --turns <seed.json>` — and reuse the same
   `--turns`, the same `--at`, the same ordered `--click`/`--select`/`--role` list, the same `--phone-tap` and the same
   `--expect` (the settled-state wait). Between the light and the dark cell, only `web.theme` differs. An empty or
   onboarding cell shot after an account was switched on is not the empty cell.
4. **A config write is a state change, so shoot the first-run cell first.** On a fresh home the setup card is in the
   first capture and gone from every capture after the first `notre config set web.theme …` (seen on both schemes), so a
   light-first/dark-second pair is not the same fixture. Shoot what the pristine instance shows, then write the theme,
   then compare the pair's state before claiming it: a second dark `shot` differs by nothing but the scheme.
5. **Record a metadata row per file**, beside the shots or in the report, never in a new sidecar format: file name,
   viewport and pixels, scheme and theme name, seed (`--turns` file or "default scripted replies"), the action list, the
   `--expect` text, the commit sha, the `up` evidence dir. Without it the next person cannot re-shoot the same cell.
6. **Desktop narrow pane (360 px).** `shot` has no resize step and `docklayout.set` needs the browser's own device id
   plus the whole layout tree, so this pass is manual, in the same instance: open the printed web URL at 1280×800, drag
   the splitter to ~360 px, open the pane's content, capture it beside the pair and record the width measured on the
   page. Say "manual"; a scripted pane resize is a named gap, not something to fake.
7. **Keyboard and recovery cells are manual for the same reason** (`shot` only clicks): press Tab/Enter/Escape and note
   where focus lands and whether it comes back; for recovery, make the page show an error (archive the open thread,
   disable the plugin the view reads) and record the text and its one next step. A **reconnect** cell needs a target you
   may stop: see §3, stop the far `notre serve`, `shot --url <its address>` and read the connection strip as the
   `--expect`, then restart it. Unshot is a stated gap.
8. **Physical-phone findings are not emulation.** IME behaviour, a finger's hit testing, the software keyboard covering
   the composer and gestures are gaps in a Chromium capture: put them in the report's limits, never in a silent pass.

## 3. Drive a remote installation

`shot` and `smoke` also drive an already-running `notre serve` on another machine (over Tailscale, a VPS, a second Mac),
with the same desktop and phone captures. Nothing is started or torn down there.

```sh
S="node verification/src/scratch/main.ts"
export NOTRECODE_SECRET_REMOTE=<a token from that server's server.tokens>
$S shot --url http://100.64.0.5:3080 --token secret:REMOTE --name remote --expect "my thread" --phone-tap Threads
$S smoke --url http://100.64.0.5:3080 --token secret:REMOTE   # runtime.info, a thread, both viewports, archived again
```

1. `--token secret:ALIAS` reads `$NOTRECODE_SECRET_<ALIAS>`; a literal token is refused, and no command, error or JSON line
   ever prints the value. The token needs the remote `server.expose` to serve `threads.create`/`threads.get` (and the
   app's own reads; `@default` plus `@ui` covers a normal `notre serve`).
2. `--url` is what `notre serve` printed (it serves no page). The repo's web app is served locally on a loopback port and
   wired to that transport by the meta tags the page reads; a URL that already serves the app (a Vite or built page) is
   opened as is, and the tags are injected only when that page declares neither.
3. `--name`, `--at`, `--expect`, `--click`, `--select`, `--role`, `--phone-tap`, `--viewport` and
   `shot --feature`/`--update` keep their local meaning. `--update` still copies onto the feature's proof paths in
   **this** repository.
4. Evidence defaults to `verification/results/scratch/<time>/` and stays here (`--evidence <dir>` changes it).
5. `up`, `down`, `doctor`, `notre`, `map` and `processes` own the local instance and refuse `--url` with that hint.
   `up --remote` does not exist: start the server there yourself.

## 4. Find what is already proven

[references/feature-map.md](references/feature-map.md) lists every operation namespace: the package that defines it,
the commands that drive it, and its recorded evidence (CLI transcripts, desktop and phone screenshots, tests). Read the
row before verifying a feature; a row with only a test directory has no recorded UI or CLI proof yet.

Evidence nobody wrote by hand comes from `node --run proofs:generate` (help + a safe read-only call per operation,
desktop + phone captures per panel kind and Settings section, TUI snapshot pairs; captures need `NOTRECODE_SCREENSHOTS=1`,
run it on a remote worker). `node --run features:check` counts the surfaces still uncovered against a ratchet that only
goes down ([verification/README.md](../../../verification/README.md#generated-evidence-node---run-proofsgenerate)).

## 5. Keep the map true

`map --check` compares the map with every operation a boot with all built-ins on serves (~50 s) and fails on an unmapped operation, a removed one, a duplicate,
a `TODO` cell, or a path that does not resolve. Added or renamed an operation? Run `node --run map -- --fix`: it writes
every row's operations cell from the registry, keeps one row per feature when a conflict left two, and stages a `TODO`
row for a namespace nobody mapped — then name that row's evidence (or write `none`) and its CLI by hand, and re-run the
check. A conflicted map is regenerated this way, never merged by hand. Never edit the check to pass.

## Gotchas

1. One instance at a time on a loaded machine; a cold Vite start can take a minute (`--ready-timeout-ms`, default 180000).
2. `up` returns while the instance keeps running (detached process group). Always end with `down`; `smoke` does it for
   you, also when a step fails.
3. **Owner and lease.** `up` records an owner, the nearest caller that is not a `sh -c` wrapper or a script runner (your
   agent or shell), or `--owner <pid>`, and a lease (default 60 min, `--lease-minutes`) that `doctor`, `notre`, `shot` and
   `renew` refresh. `gc`, and every `up` and `smoke` before it starts, stop and delete each instance whose owner process
   is gone (pid and command line both checked) or whose lease ran out, through `down`, and print what they reaped and
   why (`gc --dry-run` only lists). A crashed helper's server is therefore gone at the next scratch run: on 2026-12-05 one
   kept answering the owner's Discord messages as the same bot. Driving the browser for more than an hour without a
   scratch command? Run `renew`. The server does not watch its owner itself: the agent's caller often outlives a crashed
   helper (one harness process runs many agents), so only the lease would catch it, and `gc` already reads it.
4. The CLI shares the instance's SQLite home: a thread made with `notre` shows up in the web list.
5. Paths are canonical (`/private/var/…` on macOS); the transcript replaces them with `<scratch>`, ports with
   `<web-url>`/`<ws-url>`, ids with `<id>`.
