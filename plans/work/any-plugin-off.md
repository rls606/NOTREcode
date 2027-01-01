---
work: plan
id: anyp1gff
workstream: rcjhw814
short: PluginOff
audience: internal
---
# Any plugin off: the measured matrix (2026-12-04)

Golden rule 1 (AGENTS.md): any plugin, and any combination of plugins, can be disabled and notrecode still boots and stays usable on CLI, web, TUI and MCP — degraded is fine, broken is not. This file is the first measurement of that rule across every built-in, the causes of what broke and the ranked mechanical slices that fix the rest. Ledger row: [PI6](../17-verification-debt.md).

## How it is measured

The harness is `verification/src/plugin-off/` (data half `matrix.ts`, unit-tested by `verification/test/plugin-off.test.ts`; process half `probe.ts` and `run.ts`). Each row is a fresh scratch home whose installation `config.json` sets `plugins.builtin.<id>.enabled = false` for the row's set, booted from one built CLI bundle (`apps/cli/build.ts --no-binaries`, so `notre serve` serves the real web UI) with no provider key, the scripted model and no `~/.notrecode`. Ten surfaces per row:

1. `help` — `notre --help`.
2. `doctor` — `notre doctor --json`; broken only for a fatal finding (`home`, `database`, `config`, `plugins`) the defaults pass.
3. `serve` — `notre serve --port 0` prints its address.
4. `reads` — every query the running server lists is asked with an empty input. One the defaults answer must answer here, or name the plugin to turn on; an operation listed but not runnable is a break (since 2026-12-24).
5. `web` — Chromium on that address (through an owner login link when `web.signIn` serves one): the shell connects and ⌘K opens the palette.
6. `mcp` — `notre mcp serve` over stdio: `initialize`, then `tools/list` lists a tool.
7. `tui` — `notre tui` in a pty reaches `● idle`.
8. `remote` — a separate scratch client calls `notre ops run operations.list --server row --json` against this server and decodes the list.
9. `installed` — a plugin installed in the scratch home writes a marker during server setup.
10. `recover` — `notre plugins enable <first id>` exits 0: the way back every refusal names must itself run.

A surface is `✓` (works), `→` (refuses, says why and names a command to copy) or `✗` (stack trace, blank page, hang, refusal with no next step, or a way back that does not run).

Rows (96 with today's 65 enabled built-ins): the defaults; each enabled built-in off alone, with the closure a person reaches by following `notre plugins disable`'s refusals (`a, b require x`); every pair of the core seven (`threads`, `agent-loop`, `web-app`, `web-auth`, `docklayout`, `workspace`, `config`); each core one `raw:` (turned off by hand in `config.json`, its dependents left on, as an import or a hand edit does); `group:1` to `group:20`, eight built-ins each drawn with a fixed seed and turned off by hand (since 2026-12-24); `optional-off` (every built-in but the core seven, by hand); `all-off`.

Run it: `node verification/src/plugin-off/main.ts [--rows baseline,off:threads] [--concurrency 4] [--json out.json]`.

## Results (a fleet host, Linux x86-64, 12 cores, `main@origin` + the S1 fix, 2026-12-04 19:14)

`96 configurations, 4 with a broken surface`; 71 rows answer `✓` on all seven surfaces. Per surface (ok / guided / broken): help 96/0/0, doctor 92/4/0, serve 94/2/0, web 74/20/2, mcp 92/4/0, tui 94/2/0, recover 92/0/4.

| row                | turned off | help | doctor | serve | web | mcp | tui | recover |
| ------------------ | ---------- | ---- | ------ | ----- | --- | --- | --- | ------- |
| off:threads        | 22         | ✓    | ✓      | ✓     | →   | ✓   | ✓   | ✓       |
| off:mcp            | 1          | ✓    | ✓      | ✓     | ✓   | →   | ✓   | ✓       |
| off:doctor         | 1          | ✓    | →      | ✓     | ✓   | ✓   | ✓   | ✓       |
| off:docklayout     | 1          | ✓    | ✓      | ✓     | →   | ✓   | ✓   | ✓       |
| off:web-app        | 2          | ✓    | ✓      | ✓     | →   | ✓   | ✓   | ✓       |
| off:plugin-manager | 1          | ✓    | ✓      | ✓     | ✓   | ✓   | ✓   | ✗       |
| raw:threads        | 1          | ✓    | →      | →     | ✗   | →   | →   | ✗       |
| optional-off       | 58         | ✓    | →      | →     | ✗   | →   | →   | ✗       |
| all-off            | 65         | ✓    | →      | ✓     | →   | →   | ✓   | ✗       |

Every other row (the 59 remaining singles, the 21 core pairs whose only `→` is the web page when `web-app` or `docklayout` is in the closure, `raw:` of the other six core ones, the baseline) is `✓` or `→` everywhere. Full report: `verification/results/plugin-off/` from the periodic check, or the `--json` file of a manual run.

What the guided answers say (all name a command that runs):

- web-app off (alone, or in the closure of `threads`/`agent-loop`): the page reads `The web UI is turned off … notre plugins enable web-app` — S1, landed with this work (`fix(runtime): name the plugin to enable when a browser opens a server whose web UI is off`); before it, `GET /` answered the transport's JSON 404 (`all-off` web `✗`).
- mcp off: `tools.list is not registered … hint: Enable the plugin that serves tools.list (notre plugins enable mcp)`.
- doctor off: `the doctor plugin is built in and disabled, so notre doctor is not a command`, `hint: Enable it: notre plugins enable doctor`.
- docklayout off: the sign-in page says `The server does not serve the UI operations the page calls. Add "@ui" to server.expose` — guided, but to the wrong cause (S4).

### After S2 (same host, 19:40, rows rerun with `--rows`)

| row            | turned off | help | doctor | serve | web | mcp | tui | recover |
| -------------- | ---------- | ---- | ------ | ----- | --- | --- | --- | ------- |
| raw:threads    | 1          | ✓    | ✓      | ✓     | →   | ✓   | ✓   | ✓       |
| raw:agent-loop | 1          | ✓    | ✓      | ✓     | ✓   | ✓   | ✓   | ✓       |
| raw:web-app    | 1          | ✓    | ✓      | ✓     | →   | ✓   | ✓   | ✓       |
| raw:workspace  | 1          | ✓    | ✓      | ✓     | ✓   | ✓   | ✓   | ✓       |
| raw:config     | 1          | ✓    | ✓      | ✓     | ✓   | ✓   | ✓   | ✓       |
| optional-off   | 58         | ✓    | →      | ✓     | ✓   | →   | ✓   | ✗       |
| all-off        | 65         | ✓    | →      | ✓     | →   | →   | ✓   | ✗       |

`baseline` and `off:threads` unchanged. What remains broken is one cause, S3: the three rows that turn `plugin-manager` off (`off:plugin-manager`, `optional-off`, `all-off`) have no command that turns anything back on.

### After S3–S6 (a fleet host, 2026-12-05, `--rows` fast subset + sample)

`12 configurations, 0 with a broken surface`: `baseline`, `off:activity`, `off:web-auth`, `off:docklayout`, `off:plugin-manager`, `raw:threads`, `optional-off`, `all-off`, `live:threads`, `live:processes`, `live:docklayout`, `live:web-app`. `recover` is `✓` on every row, `all-off` included. `off:docklayout` and `live:docklayout` now read `The web UI needs the docklayout plugin, which is turned off. Turn it back on: notre plugins enable docklayout`. The full matrix with every `live:` row is not rerun yet.

### Groups of eight and reads (fleet, 2026-12-24, before they joined this matrix)

A one-off test ran 70 singles and 20 groups of eight, each asked 82 reads, the page, MCP and four commands: **every one of the 90 booted**. It found one defect: with `threads` off, `notre threads list` answered `unknown command`; it now names `notre plugins enable threads`. The `reads` surface and `group:` rows replace that test; the full matrix with them is not run yet.

## Causes of the breaks

1. **A hand-disabled built-in rejected the whole generation** (`raw:threads`, `optional-off`). `resolveBuiltins` (`packages/runtime/src/builtins.ts`) honoured an explicit `enabled: false` over a dependent's `requires.plugins`, but still loaded the dependent; its contributions then targeted operations nobody defines and the generation failed (`UnknownOperation messages.send, threads.purge, threads.create`). `serve`, `mcp`, `tui` and `doctor` all refused with that sentence, the page had no server, and `notre plugins enable threads` refused with it too: the only way back was editing `config.json`.
2. **`plugin-manager` off removes the way back** (`off:plugin-manager`, `all-off`). `notre plugins enable` calls `plugins.enable`, which only the plugin-manager built-in defines; the CLI's hint for an unregistered operation names `notre plugins enable plugin-manager`, a command that fails the same way. `notre config set plugins.builtin.plugin-manager.enabled true` answers `no setting is named …` (the plugins tree is not a setting).
3. **The docklayout page blames `server.expose`** (`off:docklayout` and its pairs). With docklayout off the page's UI calls are unregistered; the sign-in page reads that as an expose problem and offers `notre config set server.expose`, which does not help.
4. **The web and TUI Plugins pages drop `followUps`.** `plugins.disable` returns `followUps` (`plugins/plugin-manager/src/contracts.ts`, e.g. the processes that keep running once `processes` is off, added by `plugins/processes/src/supervisor-plugin.ts`); only the CLI prints them (`plugins/plugin-manager/src/cli/plugins.ts`). A person turning a plugin off from the web or the TUI is not told what it left running. Not a matrix row (the matrix drives the CLI's disable), found while reading the result type.

## Slices, ranked

| #   | Slice                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Size  | State                                                                                                                                                                                                             |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | `GET /` with web-app off answers a page naming `notre plugins enable web-app` (`packages/runtime/src/server.ts`, `packages/runtime/test/web-serve.test.ts`)                                                                                                                                                                                                                                                                                                              | S     | **landed in this batch**                                                                                                                                                                                          |
| S2  | `resolveBuiltins` leaves out, transitively, every entry whose shipped required built-in stays off (`withoutOrphans`), so a hand-disabled core plugin degrades its dependents instead of rejecting the boot; `plugins.list` already reports them `settings only · needs threads: enable it: notre plugins enable threads`. Test: `packages/runtime/test/builtin-decode.test.ts` ("an entry turned off leaves what requires it unloaded…", fails before, passes after) | S     | **landed in this batch**; verified by hand: `raw:threads` home → `notre plugins enable threads` exits 0 (`generation 3: +agent-loop … +threads …`)                                                                  |
| S3  | A way back with plugin-manager off. Mechanical: in `apps/cli/src/runtime.ts`, a `notre plugins …` command keeps `plugin-manager` in its boot set even when the config turns it off (like `keptForSecrets` keeps `secret-stores`), and the unregistered-operation hint stops naming a command that cannot run. Failing first: `knownBroken['all-off']` in `verification/src/plugin-off/matrix.ts` lists `recover`; the slice removes it and the CI test then fails until it lands | S     | **landed** (`fix(runtime): keep a minimal plugins.list/enable/disable in the core runtime`): the runtime plugin serves the three at strength `default` from the config files; plugin-manager replaces them. Test: `apps/cli/test/plugins-enable-manager-off.test.ts` (plugin-manager off, and every built-in off → `notre plugins enable plugin-manager` exits 0); `knownBroken['all-off']` is empty |
| S4  | With docklayout off, the page names `notre plugins enable docklayout` instead of `server.expose`: the sign-in/connect page asks `plugins.list` (or the server's `GET /` hint, like S1) which plugin serves the missing UI operations before it blames exposure                                                                                                                                                                                                          | S     | **landed** (`fix(web): name the turned-off plugin…`): on an `exposure` probe the page asks `plugins.list` which disabled plugin declares `ui.contributions` and shows `notre plugins enable <it>`. Tests: `apps/web/test/login-plugin-off.test.ts`, the third case of `apps/cli/test/plugins-enable-manager-off.test.ts` |
| S5  | The web Settings › Plugins row and the TUI plugins screen show `followUps` after a disable (message + a copyable `next` command), like the CLI's `… Next: …` line; one test per surface that disables `processes` with a live supervisor and reads the follow-up                                                                                                                                                                                                       | M     | **landed**: web already showed them (`apps/web/test/plugin-manager.effect.test.ts`, `data-follow-up`); the TUI disable key now formats them into the status bar (`apps/tui/test/tui-navigation.test.ts`, `fix(tui): show a plugin disable's follow-ups…`). A live-supervisor test per surface stays open |
| S6  | Widen the matrix: a row per built-in turned off **while the server runs** (`plugins.disable` live, make-before-break), the remote client (`--server`) per row, and installed (non-built-in) plugins                                                                                                                                                                                                                                                                  | M     | **partly landed**: `live:<id>` rows (defaults booted, `plugins.disable` with dependents sent to the running server, then every surface) in `matrixRows`. The remote client and installed plugin probes await system verification |

## Checks

- Unit: `verification/test/plugin-off.test.ts` (row derivation, refusal parsing, closure, verdicts, report).
- CI, every push: `verification/test/plugin-off.system.test.ts` runs six rows (`baseline`, `off:activity`, `off:web-auth`, `off:docklayout`, `group:1`, `all-off`) in the `system` job. It fails on a break `knownBroken` does not list and on a listed break that went away, so each slice lands with its line removed.
- Periodic: `plugins/any-off` (`verification/src/checks/plugin-off.ts`, `pnpm run verify:periodic`) runs all rows and writes the report under `verification/results/plugin-off/`; it fails while any row has a broken surface.

## Open items from the composition audit (2026-12-24)

Evidence and file lines: [the audit](../../verification/quality/composition-2026-12-24.md).

- [x] **DONE** `notre inbox list` with `threads` off said `unknown command "inbox"`: a built-in that is off only because one it requires is off now names the plugin to turn on, as one turned off directly does. The generated placements carry each built-in's `requires`, and the pre-boot guard answers `builtin-off` with the disabled requirement as the reason. Proof: `apps/cli/test/plugin-state.test.ts` and `plugins-command-state.test.ts` (4 red without the fix). ^q7m2xk4d
- [x] **DONE** The server and project start sets are data on the built-in's own entry (`startsOnServer: 'always' | 'with-project'`), read by `ServerStarts.ids` for the web profile and the CLI's plugin-loading boot. `capabilities.ts` stays a list on purpose: a command switches those on by name before any entry is imported. Proof: `apps/cli/test/capability-switches.test.ts` and `apps/web/test/web-profile-capabilities.test.ts` (3 red without the fix). ^w3h8vn5r
- [ ] **NOT STARTED** `packages/runtime` stops importing 15 plugins: generated mounts move to the distribution, six plugins hand their part in ^c9t4pz6j
- [ ] **PARTIAL** A built-in moved out of the repository keeps its screens. `wall-clock` is lent to plugin files (`packages/runtime/test/plugin-api-child.test.ts`). Left: the page's `Button`, `Layer` and `inlineError` go in `packages/web-plugin/src/shared-modules.ts` once a web build has measured their first-load cost; `threads/contracts` and `runs/contracts` wait on c9t4pz6j, or `packages/runtime` would depend on two plugins. Starts again with a web build slot or c9t4pz6j. ^f5y1gs8b
- [ ] **NOT STARTED** An Enable refused for a required plugin that is off (relay needs pairing) carries it as a `needs` row, so the panel offers Enable pairing instead of only the CLI hint (found by thread 3eda3ebe on portals.system.test.ts, 2026-12-30); starts again when someone picks up plugin-needs. State 2027-01-01: the contract exists (`PluginNeed`/`PluginNeeds` in `packages/runtime-contracts/src/plugin-needs.ts`) but no error carries it and no client draws an Enable from it; the first producer is `plugins.enable`'s refusal, the first reader the Plugins panel's failure line ^rq7pn2ve
- [ ] **BUILT, check deferred** invites imported `@notrecode/members/audience-signal` (a module-level listener set shared with members' writers) and relay imported `makeFederationApp` (ask 1cq5vec4). The signal now lives in `@notrecode/web-plugin/audience-signal` (members drops the export and its `extends` entry); federation's `startInstallation` hands relay the peer app through `RelayPeerApp`, as the runtime already did, and `plugins/relay/src/plugin.ts → @notrecode/federation` leaves `tooling/composition/test/plugin-contract-imports.allow.json`. Passed: `plugins/members/test/audience-ui.effect.test.ts` (12), `plugins/relay/test/peers.test.ts` (2). Deferred (owner, 2027-01-01, verification later): the G4 guard (`tooling/composition/test/frozen.test.ts`), typecheck, `lint:changed`, lint:unused. ^cmp8c7k2
- [x] **DONE** With share-links off, the message menu and the palette still offer "Share from here", which then opens Share without its Publish tab: offer it only where share-links is loaded, as the sheet does. Proof: `apps/web/test/requires-gate.test.ts` (2 passed); `plugins/invites/test/share-from-here-off.system.test.ts` green on a fleet host (ada5ebd4271a191b) and red on the base (pictures in `.tmp/share-from-here/2026-12-30/`). ^shrfrm7k

**Resume here:** S1–S5 landed. S6 has live rows and probes for the paired CLI and installed plugins.

- [ ] Verify the S6 remote and installed columns in `verification/test/plugin-off.system.test.ts` when the focused run finishes, then refresh the full matrix including live rows on Linux (xd9qey7r). ^m7p3k5st
