# land-queue

The fleet's landing queue, versioned: `landq.sh` turns `land-remote.txt` and its drain loop into a queue with one
consumer, an owned lock and one state per entry. Nobody waits to enqueue.

```sh
landq.sh enqueue <branch>... [--by <who>]   # prints QUEUED <seq> <branch>; starts the consumer if none runs
landq.sh status [--json] [--all]            # entries, the consumer, the lander it picked and the ones it skipped
landq.sh cancel <seq|branch>                # a queued entry; a running one finishes its gate first
landq.sh wait <seq> [--timeout <s>]         # block until pushed, refused or cancelled
landq.sh run                                # the consumer (exits at once when a live one holds the lock)
landq.sh unlock                             # drop a lock whose owner is gone, unreachable or silent for 5 min
```

Why: on 2026-12-06 two shell loops waited on each other for two hours. `land-line.sh` appended to `land-remote.txt` and
ran `land-remote.sh`, which exits at once when another drainer holds its lock, so the caller either read a stale
verdict or sat in its own wait.

## How it works

1. **Ledger.** `$LANDQ_DIR/ledger.tsv` is append-only, one event per line: `<seq> <time> <branch> <state> <detail>`
   (tab-separated). An entry's state is its last event: `queued`, `running`, `pushed`, `refused` (with the lander's
   reason), `host-failed` (requeued, at most twice; a timeout requeues the line alone and refuses it the second time),
   `cancelled`. Re-enqueueing a queued or running branch returns its
   seq.
2. **One consumer, a heartbeat, budgets.** `consumer.lock/owner` holds `<pid> <host> <start epoch> landq run` and
   `consumer.lock/heartbeat` is rewritten every 60 s beside the landing. The lock is taken over at once when its pid is
   gone or its host does not answer, and after 5 min without a heartbeat. However a consumer takes the lock, takeover or
   a free lock dir, every entry still `running` was left by one that is gone and is requeued with the reason written down. A running batch has its own budget: 10 min while the lander runs a test selection, 60 min
   (`LANDQ_MAX_FULL`) for a heavy line gated alone, 25 min (`LANDQ_MAX_BATCH_FULL`) for a batch the lander's
   `select.note` turns FULL. Past it the consumer ends the land-git process group it started (the pid the lander's lock
   names, never a pattern; a local lander runs in its own group, so the consumer never ends itself) and every line of
   the batch is `host-failed` and requeued alone; a line's second timeout is `refused` with "too big for the gate: split
   it or verify with test:remote and direct-push" (2026-12-13: l-research-fold and l-web-testing each ran past the gate
   alone, then again inside a batch, 50 min and four small lines lost).
3. **Batches and lander failover.** The consumer takes the queue's FIFO prefix, up to `LANDQ_BATCH` lines (default 4),
   without waiting to fill it, and hands it to `land-git.sh` on the first host of `LANDQ_LANDERS` that answers, has the
   clone and proves it can push (`git push --dry-run` through its own ssh alias). A candidate it skips is named in the
   ledger, so a host never runs a gate it cannot land; a host under `never` never lands main (a spare box that crashes and runs one suite at a time)
   and stays a test shard. The lander stacks the lines, gates the tip once and bisects a red batch so a line is refused
   only when it fails alone. A heavy line is gated alone and ends the batch before it, so it never makes its neighbours
   pay its run: its own diff touches the lockfile or the test toolchain (the selector's full-suite rule) or changes more
   than `LANDQ_HEAVY_CHANGED` files (150, about the p99 of a main commit), an earlier gate of it selected more than
   `LANDQ_HEAVY_SELECTED` unit files (1000: 5 of the 6 recorded gates over 600 s, 27 of the 553 under it, gates.jsonl
   2026-12-13) or the whole project, or it timed out before. Its gate passes `LAND_SHARD_ABOVE=0`, so land-git shards
   every unit file it selects over the fleet (`tooling/land-shard/shard-unit.sh`).
   Policy from a two-provider council on 2026-12-07 (GPT Sol, DeepSeek Flash; GitHub merge queue, bors-ng, Mergify,
   Zuul, Graphite and SubmitQueue as references).
4. **The queue host pushes, never the lander** (owner: "we should be able to swap the lander at any time"). The lander
   leaves the verified commit in its clone as branch `_lander` and prints `LANDED <token> <sha>` with one `READY`
   verdict per line. The consumer fetches that sha from `<lander>:dev/notrecode` into `$LANDQ_DIR/git`, checks it is a
   fast-forward of `origin/main`, then `git push origin <sha>:main` (no force). A sleeping or stale lander has nothing
   to push with. `$LANDQ_DIR/push.lock` names the lander, the batch, the token and a lease (budget + 2 min); output
   whose token no longer names the lock is not pushed (an aged lease is not a reason): the batch re-gates, and twice in a row refuses
   it. Main moving under the gate also re-gates instead of forcing.
5. **Compatibility.** Each `run` first imports `land-remote.txt` (one branch per line) as enqueues, and appends the
   lander's output to `land-queue.log`, which `auto-fix.sh` reads. After a push it starts `main-check.sh` and the
   `retake_main` command (see Captures), copies the
   lander's `known-reds.txt` and `flakes.txt`, and appends the batch's gate record to `~/fleet/gates.jsonl` on that
   lander.
6. **State any lander can reach.** The consumer mirrors the lander's `test-map/`, gate records, known reds and flakes in
   `$LANDQ_DIR/state/`: it pulls them after every batch and pushes the mirror to a failover host before its first batch,
   so a new lander starts from the last good test map. A host missing that state is healed from the mirror instead of
   blocking; one missing the clone or node+pnpm is skipped with the repair command named, and
   `setup-lander.sh` writes the config that names its layout (see Configuration). A lander.conf without `LANDER_CACHE_ENV`
   gates uncached (correct, slower); the cache file is never copied. A gate asks that cache, before it sizes anything, which
   files still need a run (`node tooling/cache/main.ts vitest --plan`): an unchanged test file is served by its own closure,
   and only what moved is sharded (2026-12-08: 270 of 286 gates had 0 cache hits before this).
7. **Probes are cached.** Each candidate's probe result (can land, or why not) is kept in `$LANDQ_DIR/probe/` for
   `LANDQ_PROBE_TTL` seconds (600), so a batch does not re-ssh every host. A batch that fails on its lander forgets that
   host at once, and an expired entry is reprobed; `landq.sh landers` prints the current answers.
8. **macOS-only frames.** Only a Mac refreshes or checks the `caffeinate` TUI frames (`apps/tui/test/__screens__`). A
   Linux lander leaves them alone and its verdict carries `frames=mac-only`, so a Mac session knows the refresh is owed.

## Captures

A capture conflict never refuses a line. Both resolvers (`land-git.sh` and `tooling/land-line/land-line.sh`) take main's
side of a conflicted picture or capture stamp, a deletion included, and put every stamp that commit changed back to
main's (`tooling/land-line/classify.sh` `capture`), so the group reads stale instead of trusted. After each push the
queue runs the `retake_main` command, `RETAKE_MAIN_WORKTREE=<a clone it owns> bash tooling/land-queue/retake-main.sh`:
it retakes every group `node --run captures:check` calls stale on main and pushes the pictures and stamps as one
fast-forward commit with no gate (only `capture` paths; anything else a retake wrote is named and discarded). A retake
that fails is named in `retake-main.log` and skipped for `RETAKE_MAIN_BACKOFF` seconds. Run it on the machine the
committed pictures came from: font rendering differs per OS. A batch gating while it pushes finds main moved and
re-gates once. `test/capture-conflict-stub.sh` and `test/retake-main-stub.sh` prove both halves.

## Configuration

Nothing is derived from a home directory: every location comes from two files `setup-lander.sh` writes from explicit
flags, or from an explicit variable. A missing file or key is an error that names `setup-lander.sh`.

1. **`lander.conf`, one per lander host** (`setup-lander.sh --config <path> --clone … --wt … --main-wt … --gates …
   --gate-logs … --test-map … --known-reds … --flakes … --gates-file … --shard-hosts …`, optional `--vitest-cache`,
   `--cache-env`, `--path`, `--shard-remote-root`, `--shard-remote-path`, `--shard-remote-tmp`). `land-git.sh`,
   `shard-unit.sh` and `rerun-alone.sh` read it through `LANDER_CONFIG`, which the queue passes on every run. Values
   are written shell-quoted, so a remote PATH like `$HOME/.nix-profile/bin` expands on the shard host. Without it,
   `land-git.sh` answers `HOST_FAILED missing-config: …` per line and the queue requeues the batch elsewhere.
2. **`landq.conf`, on the queue host** (`setup-lander.sh --queue --config <path> --fleet … --state … --repo …`, optional
   `--delete-landed`, `--main-check`, `--retake-main`, `--stats-cmd`, `--never`, `--origin`, and one `--host
   <name>[,ssh=<alias>][,config=<lander.conf there>][,cmd=<land-git command>]` per candidate, in failover order).
   `landq.sh` reads `LANDQ_CONFIG`, else `landq.conf` beside itself. The probe reports `missing-config` (no `config=`,
   no file there, or a key missing) and `missing-scripts` (the `cmd=` script, or a gate helper on main) and skips that
   host.
   `--main-check tooling/land-queue/main-check.sh` also needs `--main-check-wt` and `--main-check-out` (a worktree
   and a run folder on the first host, which main-check owns), optional `--main-check-reserve <shard-hosts regex>`,
   `--main-check-leads "<session> …"` and `--main-check-notify <log>`. After every push `landq.sh` starts it with
   `LANDQ_CONFIG`; it records the whole `unit` project on main and installs the first host's test map (`sha`,
   `dependencies.json`, `reads.json`, `results.json`) and known reds. A config it cannot use is named in
   `<fleet>/main-check.log` with the flag that fixes it, and every gate's verdict says `test map N commits behind main`
   once the map is more than `LAND_MAP_STALE` commits (20) old, or names a map with no sha or an unknown one.
   `test/main-check-stub.sh` and `test/map-age-stub.sh [<land-git.sh>]` prove both.
   `main-system.sh` is the nightly `system` project on main (cron on the queue host, `LANDQ_CONFIG=<landq.conf>`): it
   runs `node --run test:remote -- system` on main's tip from its own worktree of `repo=` (optional
   `--main-system-workers <test-workers.json>`), writes the reds to `<fleet>/main-system/reds.txt`, merges them into
   every lander's known reds so a gate counts them as already red on main, and names new ones to the main-check leads
   and notify log; main-check carries the file into each rebuild. An incomplete run changes nothing.
   `test/main-system-stub.sh` proves it.
3. **The queue host as last resort.** A `host local,config=…,when=unreachable,cmd=…` line lands on this host only when
   every earlier candidate is unreachable or down (one that answers but cannot land leaves the batch queued). Its
   lander.conf sets `--no-shard 1 --max-workers 4`: the unit run stays here on four workers, its shard hosts file lists
   only `local` (reruns stay here), and the queue fetches the verified commit from its clone like from any lander.

| Variable              | Meaning                                                                  |
| --------------------- | ------------------------------------------------------------------------ |
| `LANDQ_CONFIG`        | the queue config, default `landq.conf` beside `landq.sh`                 |
| `NOTRECODE_FLEET_DIR` | overrides `fleet` (`land-queue.log`, `land-remote.txt`)                  |
| `LANDQ_DIR`           | the queue's state; default `<fleet>/landq`                               |
| `LANDQ_BATCH`         | lines per batch, default 4; 1 lands one line at a time                   |
| `LANDQ_LANDERS`       | overrides the host lines (tests); its hosts use the two variables below  |
| `LANDQ_LANDER_CONFIG` | the lander.conf path for hosts named by `LANDQ_LANDERS` / `LANDQ_LANDER` |
| `LANDQ_LAND_CMD`      | the land command for those hosts                                         |
| `LANDQ_LANDERS_NEVER` | overrides `never`; unset, the queue config's own `never=` line decides   |
| `LANDQ_LANDER`        | one fixed lander (overrides the list; tests use a fake)                  |
| `LANDQ_NO_START`      | `1`: `enqueue` does not start a consumer (tests)                         |
| `LANDQ_STATE`         | overrides `state`, default `$LANDQ_DIR/state`                            |
| `LANDQ_REPO`          | overrides `repo`, the bare repo the consumer fetches and pushes from     |
| `LANDQ_ORIGIN_URL`    | overrides `origin`, used once to create that repo                        |
| `LANDQ_PROBE_TTL`     | seconds a cached probe result is trusted, default 600                    |
| `LANDQ_REQUIRE_PUSH`  | `1`: also prove `git push --dry-run` on a candidate (not needed under C) |

`landq.sh` is a launcher for `plugins/integration-queue/src/landing-ledger-main.ts` (the plugin README, "The landing
queue CLI"); landq.conf's `checkout=` key (`setup-lander.sh --queue --checkout <dir>`, or `LANDQ_CHECKOUT`) names the
main checkout it runs from. The `plugins/integration-queue/test/fleet-*.test.ts` files cover what `test/landq-stub.sh`
used to: states, requeue caps, cancel, stale and unreachable owners, the heartbeat, budgets, lanes, lander failover and
the queue-host push of a verified commit (token, stale holder refused, main moved). `test/land-git-verify-stub.sh` checks that
`land-git.sh` prints `LANDED …` and never touches origin. `test/known-reds-record-stub.sh [<land-git.sh>]` checks that
triage answers a failing file from main-check's recorded run (its `results.json` `failed` flag and the sha beside the
map) instead of reinstalling and rerunning it on main, and still reruns a file no record saw or one a landing touched
since that sha. `test/budget-full-stub.sh [<land-git.sh>]` checks that a whole-project gate spends the same
`LAND_TEST_BUDGET` as a selection — the line's test files and the tree guards always run, the shortest of the rest fill
the budget, and the other files are `deferred` to main-check. `test/cache-plan-stub.sh [<land-git.sh>]` drives the real
`unit_tests` with no cache plan: a FULL-refused gate must hand the shard a readable file list (or none at all) instead
of the missing `selected.files` that refused every such gate as "shard plan failed" on 2026-12-08.
`test/refusal-repro-stub.sh` drives the real refusal path: the verdict names the staged sha and the exact red step, the
last 40 lines of the failing log land beside the gate logs, the gate record carries both, and `landq.sh status --json`
returns the same two fields for the refused entry.

## Swap the lander

The lander is any host with a clone (its own ssh alias to GitHub), Node 24 and pnpm. Configs first, then scripts:

```sh
ssh <host> 'bash -s -- --config <conf> --clone <dir> …' <tooling/land-queue/setup-lander.sh   # its lander.conf
tooling/land-queue/setup-lander.sh --queue --config <dir of landq.sh>/landq.conf … --host <host>,config=<conf>,cmd='bash <bin>/land-git.sh'
landq.sh landers                                                                               # can-land <host>
scp tooling/land-queue/land-git.sh <host>:<bin>/land-git.sh.new && ssh <host> 'cp <bin>/land-git.sh <bin>/land-git.sh.bak-<tag>; mv <bin>/land-git.sh.new <bin>/land-git.sh'
```

`land-git.sh` runs `shard-unit.sh`, `rerun-alone.sh` and `set-budgets.sh` from beside itself when they are there, else
from the gated tree.
Deploy between batches only: `landq.sh status` must show nothing `running`. Do not copy `~/.config/notrecode/cache.env`:
a host without it gates uncached. A Linux lander cannot refresh the macOS-only TUI frames; its verdict says so.

## Precheck before queueing

A refused gate costs a full landing slot (374 of 620 gate-minutes on 2026-12-07) and a helper roundtrip. So a line is
gated on an idle lander first, never on the live one:

```sh
tooling/land-queue/precheck.sh <branch>...   # the same stage, derived preflight, selected checks and tree guards
```

It picks the first candidate of `landq.conf` whose `/tmp/land-git.lock` is free, in the queue's own order
(`LANDQ_PRECHECK_FIRST` names one to try first, `LANDQ_PRECHECK_HOST` forces one, `never` is skipped), runs `land-git.sh` there with
`LAND_PRECHECK=1`, and prints the same verdict lines a landing prints: `PRECHECK OK <sha>` plus one `VERDICT` per line
(`precheck=1`), or the refusal. It prints no `LANDED` line, so the queue has nothing to push, and it never touches main's
known reds. Exit 0 every line ready, 1 a refusal, 2 no idle lander or config. Queue only after a green precheck
(`briefs/00-rules.md`); a red precheck costs one shard host's time instead of a landing slot.

## Delete branch on merge

When a batch is pushed, the queue host runs `delete-landed.sh origin <line>…` from `$LANDQ_DIR/git` (the repo it pushed
from): each landed line's branch and its `autofix-<line>`, `agent-imp-<line>` and `relay-autofix-<line>` companions are
deleted on origin, like GitHub's "delete branch on merge" (owner, 2026-12-07). A refused line keeps its branches.
Branches origin no longer has are skipped, `main` never goes, and a failure is logged in
`$NOTRECODE_FLEET_DIR/delete-landed.log` without touching the verdict. `test/delete-landed-stub.sh` drives it against a
scratch bare origin; deploy the script beside `landq.sh`.

## Gate records

Every gate leaves one JSON line in the lander's `~/fleet/gates.jsonl` (`gates.ts`, schema `GateRecord`): the lines it
covered, the verdict and commit, the gate's and each task's seconds, the unit mode (`selected`, `full`, `nothing`) with
the refusal reason and every path that decided it, what the selection added beyond the record, the paths answered by
their package's tests because nothing traced them (`fallbacks`), each shard's host, workers, files and seconds, cache
hits, flakes, new reds and where they reran. `land-git.sh` computes it with `gates-main.ts record` from the staged tree and
prints `GATE_RECORD <json>`; the consumer appends that line to the lander's `~/fleet/gates.jsonl` after it pushes, so a
gate that never lands records nothing as pushed. The verdict carries `SLOW <n>x the 7-day median gate (<median>)` when
the gate took over 1.5 times the median of the previous seven days' gates in the same mode (at least five of them). The
consumer mirrors the file to `$LANDQ_DIR/gates.jsonl` after each batch.

A refusal names every red step at once (`gate=<first red step> reds=<step>,<step> first=<line> | also red <step>: <line>`): `gate=` stays the first one, which the ledger and the stats read, the repro reruns each red step and the kept tail shows each under a `== <step>` header (2026-12-13: one line was refused eight times in an hour, once per cheap step the same gate had already seen red; `test/all-reds-stub.sh`). A single line keeps its test run when a cheap step is red (`LAND_FAIL_FAST=batch`, the default; `always` ends the slow steps for every gate as before), so its test reds join the same refusal; a features red beside a generator red is repaired with it (`derived_fix` checks features again).

The scoped re-gate (land-10x R5, `LAND_REGATE=1`, off by default; owner 2026-12-13: a refused line must never pay for a full re-gate): a refused batch of one leaves a record beside the gate folder (`<gates>-regate/<branch>.json`: the refused tip, the steps that were red, ended early or untested, the failing test files). The next gate of that branch on the same host asks `plugins/integration-queue/src/landing-regate-main.ts plan` for the fix (the refused tip merged onto today's main, against the tree staged now) and runs the red steps plus the steps whose declared inputs the fix touches; the rest are reused and count green. A green lint the fix touched runs oxlint on the changed files, knip, and `plans:check` when a plan moved; a green fmt checks the changed files; the unit selection reads the fix instead of the whole stack, plus the files that failed. A requeue that only rebased reruns the red steps alone; a fix through the toolchain (`package.json`, the lockfile, a tsconfig) and anything the planner cannot read get a full gate. The verdict says `regate <mode>: ran … reused …`. `test/regate-stub.sh` proves the gate side, `plugins/integration-queue/test/fleet-regate.test.ts` the planner.

A refusal also carries what a helper needs to fix it without an ssh roundtrip (after land's `repro`): the verdict ends with
`repro=<sha> <command>`, the staged commit and one command that installs then reruns exactly the red step (the failing test
files, or `node --run lint` and its siblings for a static gate), and the record keeps it as `repro{sha,run}` beside
`tail`, the failing log's last 40 lines (ANSI stripped, 200 columns each). `landq.sh status --json` splices both fields
into the refused entry from the gate record it mirrors, so an agent reads the refusal and the repro in one call.

```sh
landq.sh stats [--days 7] [--json]   # p50/p90 per task, the full-run rate and its reasons, regressions, slow gates
node tooling/land-queue/gates-main.ts backfill --log land-queue.log --file gates.jsonl   # older gates, from VERDICT lines
```

The backfill reads the verdicts that carry a gate time (2026-12-06 evening onwards), stamps each with its batch's
`=== <time> git-batch` header and folds a pushed batch into one record. On 2026-12-07 at 10:17 it found 99 gates: p50
4m44s, p90 9m25s, 70 % of them the whole unit project (added 29, toolchain 24, unrecorded input 14, deleted 2).

## Why a landing stays near three minutes

The owner asked for a batch of four to land in 3–6 minutes, not 6–20. What closed the gap, by seconds saved per hour
of work: the selector fills a recorded-seconds budget (`LAND_TEST_BUDGET`, default 900 s, about 75–130 s wall) in tier
order — changed test files, tree guards, same-package tests, files whose source imports a changed module, then the
rest shortest first — and defers the rest to main-check, which names a deferred red within about 15 minutes; a
whole-project refusal spends the same budget; long poles move to the system project; known reds come from
main-check's results for the tip instead of a reinstall and rerun; typecheck, lint and regen run below the test steps
(`LAND_STATIC_NICE`), since their p90 was contention for the same cores. Taken from Ataraxy Labs' land: `repro` and
the failing tail in every refusal, `untested` and the test lock, `advise` (`test-select --advise`). Not taken: signed
per-landing attestations and `land verify` (no third party to convince inside one owner's fleet), kept build
outputs, SDKs and GitHub integrations.

## What a verdict says about test coverage

Every verdict carries two more clauses, both advice and never a refusal (after land's `untested` and
`removed_tests` / `tests_changed`):

- `untested N (<paths>)`: the changed files no selected unit file read, from main-check's traced-reader record
  (`reads.json`). It names the escape that landed `notre fleet drain` with no recorded edge to
  `apps/cli/test/contract.test.ts` while main went red. A file a deferred test would have read counts as untested; a gate
  with no recorded file list or no read trace says `untested unknown`, never zero.
- `test lock: edited E, removed R, added A, newly skipped S (<paths>)`: what the line did to test files — the ones it
  edited, deleted or added, and the `it.skip`/`todo`/`skipIf`/`xit` markers it added net of the ones it removed, so a
  reviewer sees a weakened test without reading the diff.

`verdict-notes.ts` computes both (the gate's `selected.files` against `LANDER_TEST_MAP/reads.json` and the stack's diff
against `LAND_BASE`), writes `$G/verdict-notes.json`, and `land-git.sh` appends its clause to the READY and refusal
verdicts. `test/verdict-notes-stub.sh` drives it against a scratch repository and the real `land()` lines.

The queue requeues the refusals a line did not cause (`plugins/integration-queue/src/landing-guard.ts`; 28 of 81 refusals on
2026-12-13). A line the lander left without a verdict (a batch killed after one line's verdict) or READY but never pushed
is requeued at most twice (`LANDQ_INFRA_RETRIES`), and that lander gets no batch until a forced probe passes. A static or
test refusal whose first red line, timings and cache keys stripped, already refused another branch in another batch within
two hours (`LANDQ_EXCUSE_TTL`) is held until main@origin moves, then gates again, and the first refusal of the pair is held
with it. It is never excused when the line changes the file that red line names, or when its files cannot be read, and
at most twice per entry (`LANDQ_EXCUSE_MAX`). A hold that outlives the TTL is refused with the red line. Every requeue
carries `key=<branch>@<main sha>`, and one key never requeues an entry twice. Conflicts are never excused, and
`LANDQ_GUARD=0` turns all of it off. `plugins/integration-queue/test/fleet-guard.test.ts` proves each guard.
