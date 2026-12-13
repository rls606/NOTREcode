# `test:remote`: the workspace a run sends, and what it sends it over

`node --run test:remote -- <unit|system|acceptance> [--typecheck] [--changed] [file filters]` runs a test project (and
the typecheck) on other machines. This directory is
that harness; [verification/README.md](../../verification/README.md#run-heavy-tests-on-a-remote-worker) is what a user
runs. `node --run test:remote -- preflight` runs `node --run preflight` (every static landing check at once, each red step
named, the steps the lander regenerates reported apart) as one job on the roomiest worker, and never on this machine.
A shard that runs past `NOTRECODE_TEST_REMOTE_SHARD_MINUTES` (30) counts as timed out; the nightly system run on main
(`tooling/land-queue/main-system.sh`) raises it to 120.

| File           | What it owns                                                                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`      | the run: inventory the workspace, enroll each configured worker, plan one shard per worker, stream every shard, merge one report, exit with the first failure                                              |
| `bootstrap.ts` | the script ssh runs on a worker: it unpacks the fleet worker bundle and stops that worker when the sender's stdin closes                                                                                   |
| `route.ts`     | what a run asks for (`unit --changed` through `checks.select`, `--typecheck`), and where it runs when no worker answers: a unit batch and the typecheck here, `system`/`acceptance` never                  |
| `worker.ts`    | the worker list from `NOTRECODE_TEST_REMOTE_WORKERS`, `NOTRECODE_TEST_REMOTE_WORKER` + `NOTRECODE_TEST_REMOTE_SSH`, or the untracked `.notrecode/test-workers.json`; no machine is named in the repository |
| `shards.ts`    | the split (`--shard=i/n`), the line prefixer and the merged report shape                                                                                                                                   |
| `runner.ts`    | one shard on one worker through `fleet.exec`, keeping the tail of each channel                                                                                                                             |
| `snapshot.ts`  | a workspace's tracked files as one `ustar` archive, the payload a paired server receives instead of an SSH bootstrap                                                                                       |
| `worker.sh`    | what runs on the worker: its `node_modules` cache keyed by lockfile, toolchain and manifests, then one vitest shard (or the typecheck) in one of the host's slots, under its sleep inhibitor               |
| `test/`        | the unit tests for those pieces                                                                                                                                                                            |

## Keeping the worker awake

A shard can outlast its worker's idle timer, and a machine that suspends mid-shard loses the run. So `worker.sh` runs the
shard under the sleep inhibitor the host already has: `systemd-inhibit --what=sleep:idle --why="notrecode test shard"` on
Linux, `caffeinate -i` on macOS. The hold is the shard's own process — no timer, no watched pid — so it ends when the
shard does, and the cancel that kills the shard's process group takes the inhibitor with it; nothing is ever hunted down
by name afterwards. A host with neither tool runs the shard directly, and so does a host whose `systemd-inhibit` refuses
the lock (polkit answers "Access denied" to an SSH login with no session, and a refused inhibitor exits without running
the shard, so `worker.sh` asks for the lock once first). The shard's stderr carries one `[remote]` line saying which
happened, so the merged report names it. The argv is built by `worker.ts` (shape copied from
`plugins/keep-awake`, not imported: tooling never loads a plugin) and read by `worker.sh` NUL-separated.

## The snapshot packer

`packSnapshot` packs the paths the caller's inventory named (`jj file list`, `git ls-files`) and nothing else: it never
walks the directory, so an ignored `.env` or a `node_modules` tree cannot enter by accident. The deny-list
`plugins/fleet/src/snapshot.ts` applies to every fleet snapshot is applied here too — a caller that names `.env`,
`node_modules/…`, `.jj/…`, a key or a SQLite database by hand gets it in `skipped`, never in the archive.

The bytes are deterministic: paths sorted, mode and owner fixed, no mtime. The same workspace packs to the same archive,
and a test unpacks it with GNU `tar` rather than with its own reader. It refuses rather than guesses — a path outside the
root, a directory or link the inventory should not have named, a file that changed while the archive was written, or a
size over `maxBytes` / `maxFileBytes`.

Nothing submits that archive yet: `pnpm run test:remote --` takes no `--server`, and the SSH bootstrap above is the only
path a run has today. Sending a local snapshot to a paired server needs one operation on the server side (a fleet
operation that receives an archive and runs the shards from it) — it belongs in `plugins/fleet`, not here — so the
packer is the half that already landed. `VISION.md` 13.31 is the line that stays open for it.
