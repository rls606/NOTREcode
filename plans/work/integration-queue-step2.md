# Integration queue, step 2: the in-repo consumer that retires `landq.sh`

Status: `CANDIDATE` implementation sequence, 2026-12-12. Builds on draft `eff72703` and the test list on main.
This is S7 of `lead-tools-in-repo.md`. No deployment or change to the live writer is implied.
Decision rows it would close: `plans/09-decisions.md:186` (one consumer, states per entry), `:187` (step 1 shipped,
"the shell scripts stay the writer and the consumer owns the batches until the consumer itself is a plugin (step 2)"),
`:188` (batching). Budget rule it must respect: `plans/09-decisions.md:185` (a landing takes at most 3 min; a batch
of 4 takes 3–6 min).

## Goal

One in-repo consumer drains the fleet landing queue, so `landq.sh` + `land-runner.sh` become a shim or disappear.
Same guarantees as today: one consumer, append-only states, ssh failover, lanes, budgets, fast-forward-only push,
readable status/cancel/wait on every channel, logs per line. The consumer is `plugins/integration-queue` (the queue
that already exists), not a second queue plugin.

## Where the two halves stand

1. **Out of repo (the consumer today).** the fleet’s `landq.sh` (931 lines): config, probe,
   drift, choose, lanes, push mutex, state mirror, ledger, `run`, `status`, `cancel`, `wait`, `landers`, `stats`.
   `lead-tools/land-runner.sh` pops `lead-tools/land-queue.txt` up to 8 lines and calls `lead-tools/land.sh` →
   `land-line.sh` per line. `lead-tools/qadd.ts` is the only enqueue (refusals + precheck). `precheck-line.ts` is the
   pre-queue gate on a shard host. `deploy-lander.ts` ships and sha256-checks `land-git.sh` on each lander.
   The lander runs `tooling/land-queue/land-git.sh` (stack, gate, bisect, leave `_lander` + `LANDED <token> <sha>`).
2. **In repo today.** `plugins/integration-queue` owns: SQLite store, per-target claim, batches (default 4), stack →
   `checks.run` once → `workspaces.stackLand`, prefix bisection, gate cache consult, parked notifications, panel + TUI
   (`README.md:3-9,:26-36,:70-132`). It lands **thread workspaces**. The fleet source is *read + write only*: the queue
   file is parsed and edited, `landing.enqueue` delegates to `qadd.sh` (`src/landing.ts:147-227`). `tooling/land/*`
   is a separate single-line lander with its own lock, gates and push, not the fleet's. `tooling/land-queue/*` is a
   versioned copy of the fleet scripts, and its `landq.sh` is a **597-line snapshot of the 931-line live one** (stale:
   no lanes, no per-lane push lock) — treat it as documentation, never as the consumer.
3. **The mismatch that decides the plan.** The plugin's unit is a *thread*, the fleet's unit is a
   `<id12> <bookmark>` line from a commit id (`lead-tools/qadd.ts:5-8`). Batch, ledger, push and bisection are shared;
   the unit adapter is not.

## What the consumer needs

Each item: today → repo has → missing. Paths are relative to the repo unless absolute.

1. **Gates as activities** (preflight, selected checks, tree guards, result cache). Today: `land-git.sh` does stage →
   derived preflight → selected checks → tree guards on the lander; `LAND_SOURCE_ONLY=1` lets `precheck-line.ts:114-142`
   source it. Repo has `checks.select`/`checks.run`/`checks.done` on the stack (`plugins/project-checks/src/contracts.ts:345-436`),
   tree guards (`plugins/project-checks/src/tree-guards.ts`), gate cache consult (`src/cache-consult.ts:251`, design 4 in
   `README.md:100-108`), all already wired as activities in `src/plugin.ts:505,:1097`. Missing: the same gate driven over
   an ssh lander, and the lander-side selection budget (`LAND_TEST_BUDGET`, `--budget 900 --max-file 90`,
   `plans/09-decisions.md:185`) as a config knob of the consumer.
2. **ssh failover between lander hosts.** Today: `landq.sh:91-104` parses `host name[,ssh=,config=,cmd=,when=]`,
   `probe_lander` (`:178`) checks reachability/config/clone/node+pnpm+git/gate scripts/`git fetch --dry-run` (or
   `--dry-run` push under `LANDQ_REQUIRE_PUSH`), caches the verdict for `PROBE_TTL` (`:113`), forgets a host that
   answered nothing (`:221`), skips `never` hosts (`:104`), picks the first that passes (`:282,:306`), and refuses to
   run a lander whose `land-git.sh` sha256 differs from main (`:237` → `lead-tools/deploy-lander.ts:213`). Repo has:
   nothing for a lander. `plugins/fleet` is worker-dial-in (`fleet.workers/hosts/run`, `README.md`), not ssh;
   `plugins/compute-ssh` is the only ssh adapter. Missing: host list config, probe + cached reason, drift check,
   selection order, failover on a host that dies mid-gate.
3. **State mirror (not the ledger).** Today: `landq.sh:423-470` pulls test map, known reds, flakes,
   `gates.jsonl` from the lander into `$LANDQ_DIR/state` after each batch and pushes the mirror to the failover host
   before its first batch; a missing map is healed, not fatal. The ledger is `$LANDQ_DIR/ledger.tsv`, append-only,
   one event per line `<seq> time branch state detail` (`tooling/land-queue/README.md:21-24`). Repo has: the ledger
   parsed read-only (`src/landing-fleet.ts:37,:150,:184`) and `integrations.*` state in SQLite (`src/store.ts:63,:268`).
   Missing: a ledger writer distinct from the intake lock (`src/landing.ts:36-110`), states
   `running/pushed/refused/host-failed/cancelled`, requeue cap 2 (`landq.sh:520`), and any state mirror at all.
4. **status / cancel / wait on every channel.** Today: `landq.sh:840` (`status [--json] [--all]`, consumer + lander +
   per-lane line), `:862` lanes, `:875` cancel (running = refuses, gate finishes), `:904` wait with timeout, `:885`
   landers, `:899` stats; surface listed in `tooling/land-queue/README.md:6-13`. Repo has `landing.queue` (read,
   ordered with lane/lander), `landing.history`, `landing.enqueue/reorder/drop`, each exposed on CLI/MCP/tool/palette
   (`src/contracts.ts:493-556`, `src/landing-exposures.ts:39-46`). Missing: `landing.run`, `landing.consumer` (owner,
   heartbeat, lanes), `landing.cancel`, `landing.wait`, `landing.landers`, `landing.logs`, `landing.stats`. AGENTS.md
   golden rule 3: one declaration per operation, no per-channel wiring.
5. **Budgets per batch (time/minutes).** Today: `MAX_SELECTED`/`MAX_FULL` 1500 s (`landq.sh:75-76`), `budget_of`
   (`:161`), a selected gate that starts selecting FULL is re-budgeted mid-run, and the consumer kills the lander's
   gate process group at the budget (never a pattern, `:691-696`). Repo has per-gate `timeout` in `tooling/land/gates.ts:37,267`
   and durable-run activity timeouts (`plugins/runs`). Missing: a per-batch wall budget in the queue config, the
   mid-gate FULL upgrade, and the process-group kill across ssh.
6. **Multiple lanes and hosts (lane2, batching up to 8).** Today: `BATCH` 8 (`landq.sh:78`, runner `:17`), `LANES` 2
   (`:81`), lane 2 starts only when another batch is queued and a second lander is idle on main's scripts
   (`:795-810`), draws only lines whose `jj diff --name-only` sets do not intersect the running batch (`:589-641`),
   one push at a time via `push.mutex` (`:370-385`), a lane that finds main moved re-gates instead of refusing
   (`:646`,`:714-726`). Repo has batching per target (`integration_batches`, `README.md:72-76`) and a host-wide flock
   (`src/host-lock.ts:53`). Missing: two lanes, disjointness selection, a cross-host push mutex.
7. **Precheck.** Today: `lead-tools/precheck-line.ts:396` materializes the line with `jj workspace add -r <id>`, rsyncs
   to a shard host, runs fmt/regen/map/features/lint **plus typecheck and the budgeted unit selection** in parallel
   (`:62-81,:102-142`), names the earliest red in step order, and treats infra trouble as a warning (`:332-355`); hosts
   are picked by `pickIdleLander` (`:381`) from `DEFAULT_PRECHECK_HOSTS` (`:372`). `qadd.ts:233-243` refuses on red.
   Repo has `tooling/land-queue/precheck.sh` (same gate, one host) and `checks.*` + the cache. Missing: the operation,
   the line materialization, the host choice, and the refusal inside `landing.enqueue`.
8. **Push fast-forward only.** Today: the lander never pushes; it leaves the verified sha and `LANDED <token> <sha>`
   (`landq.sh:22-27`), the consumer checks the token against its own push lock, fetches the sha from the lander's
   clone, proves it is a fast-forward of `origin/main`, then `git push origin <sha>:main` without force
   (`landq.sh:646-668`,`:388-420`); main moving under the gate re-gates instead of forcing; two verify failures in a
   row refuse (`:741-757`); branches are deleted after the push (`:727-730`, `delete-landed.sh`). Repo has publication
   of a local landing (`integration-queue.remote`, `README.md:47,:56-68`) and `workspaces.stackLand` with
   `expectedBaseCommit`. Missing: the lander-verified-sha flow, the token/lease, the fetch retry, delete-landed.
9. **Logs per line.** Today: `lead-tools/land-runner.sh:58-61` writes `last-<bookmark>.log` per line and greps the last
   two verdict lines into `landed.log`; the lander keeps `land-gate-logs/`; the queue appends the batch output to
   `land-queue.log` and gate records to `gates.jsonl` (mirrored). Repo has `checks.get`/`checks.runs` receipts and the
   entry `note`/`firstLine` (`src/failure-line.ts`, `src/plugin.ts:476`). Missing: a per-line log the consumer owns
   (state dir, bounded tail) and `landing.logs` to read it, so a refusal is not an ssh roundtrip
   (`tooling/land-queue/README.md:94-102`).

## How: migration contract

1. `DECIDED` Preserve two stages, not two consumers. `.qadd.lock` protects the intake file of commit/bookmark
   pairs. The post-staging ledger is keyed by **sequence**, not bookmark, and is the durable fleet history. Never
   synthesize a thread or make SQLite a competing writer. `landing.drop` edits intake; `landing.cancel` addresses
   a queued sequence, never a running gate (`landq.sh:875-881`). Wait through transient host failures.
2. `PREFERRED` One opt-in plugin pump, one supervised durable run per batch, deterministic activity keys and a
   fenced owner. Keep the queue host as sole publisher. Adapt `land-line.sh:18-126` up to staging, **not** its
   enqueue/follow tail: calling the old enqueue would start a second drainer. Reuse deployed `land-git.sh` over
   SSH for stack, derived repair, selection, cache and bisection. No gate on the coordinator or kernel on landers.
3. `PREFERRED` Adapt `landq.sh:423-468`: serialize mirror writes within the sole consumer; scoped permits release
   on interruption and cannot leave a dead process’s lock. No lock stealing after an arbitrary delay. Use Effect
   FileSystem on local staging trees, SSH transport for configured remote paths. No copying queue, ledger or tokens.
4. `OPEN` Live defaults (8, selected 1500 s) disagree with rows 186/188. Implement the recorded limits (4,
   selected 600 s, FULL 1500 s); require owner reconciliation before cutover. The 900 recorded test seconds and
   90 s file cap are selector inputs, not wall deadlines. The batch target remains 3–6 minutes.

## Every landing script to Effect TypeScript (owner, 2026-12-13)

`DECIDED` (owner, through the lead, 2026-12-13): the landing pipeline stops being shell. Each script below is
ported to Effect TypeScript in slices; every slice keeps the ledger format and states, lands behind a flag the live
script checks (default off), proves parity with a dry run that runs both sides on scratch data, then flips the
flag. The bash is deleted once the flag has been on for a day. Each slice ports its stub tests to vitest. Land fast,
fix forward. The live budgets are now the owner's (batch 8, selected 900 s, full 1 200 s; `AGENTS.md` toolchain 11),
which settles `OPEN` 4 above.

| Script (lines) | Target | Flag | Slice |
| --- | --- | --- | --- |
| `landq.sh` intake: enqueue, cancel, wait | `src/landing-ledger.ts`, `src/landing-ledger-main.ts` | `LANDQ_TS=1` + `LANDQ_TS_ROOT` | S3a, built |
| `landq.sh` consumer lock read, status, unlock | `src/landing-status.ts`, `landing-ledger-main.ts status`/`unlock` | `LANDQ_TS=1` | S3b |
| `landq-guard.sh` (guarded requeue, land-10x R2) | `src/landing-guard.ts`: fingerprint, infra cap, canary, excuse | `LANDQ_TS=1` | S3c |
| `landq.sh` push, probe, drift, lanes, run | S4, S5, S8, S9 below | `LANDQ_TS_RUN=1` | S4–S9 |
| `land-git.sh` (1 065, on the lander) | `tooling/land-queue/lander/*.ts`: stage, derived repair, `tooling/preflight`, selected checks, fail fast, verdict, bisect | `LAND_GIT_TS=1` in the deployed wrapper | L1–L4 |
| `land-line.sh` + `classify.sh`, `resolve.sh`, `set-budgets.sh` (201) | `tooling/land-line/main.ts` (S7 staging) | `LAND_LINE_TS=1` in `land.sh` | S7 |
| lead `qadd.ts` + `qadd.sh` | `landing.enqueue` (S7 intake) | `QADD_TS=1` | S7 |
| lead `land-runner.sh` | `tooling/fleet-lead/land-runner.ts`, then the S9 pump | `LAND_RUNNER_TS=1` | S9 |
| `land-shard/shard-unit.sh`, `rerun-alone.sh` (597) | `tooling/test-remote` (already shards over the fleet) | `LAND_SHARD_TS=1` | L3 |
| `main-check.sh`, `retake-main.sh`, `delete-landed.sh`, `orphan-sweep.sh`, `precheck.sh` | post-push hooks of S4; precheck becomes `node --run test:remote -- preflight` | per hook | S4, S7 |

## Implementation steps

Resume here: the thin launcher is built (`tooling/land-queue/landq.sh` finds landq.conf and its `checkout=`, then runs `src/landing-ledger-main.ts --conf`; `src/landing-config.ts` and `src/landing-host-steps.ts` bind every consumer port; `landq-guard.sh`, the bash bodies, `__hook` and every `LANDQ_TS*` flag are gone). It is queued only after RUN has run clean on the live flags; deploy it in the same step that advances the main checkout (the old `--dir` CLI is gone). Next: the S9 pump. S1, S3a, S3b, S3c, S4, S5, S6a, S6b, S8a, S8b, S9b and the launcher are built; LANDQ_TS is on in the live
queue (2026-12-13), and the shell paths it replaced are deleted once it has run a day. Owner rule for every later slice:
swap behind a flag, prove it, then delete the shell it replaced in one change (no flag, no fallback, no dead code). Paths below are relative to `plugins/integration-queue/` unless qualified. Each row owns only
its named files and test; write the named failing case first. Internal adapters have no standalone public path or
activation. S9 alone registers the operations, binds the adapters and owns generated metadata. Use real scratch
files, local repositories and TestClock; never a live queue, deployed host or production remote.

| Slice | Depends on | Status |
| --- | --- | --- |
| S1 | Independent adapter | Built (`src/landing-mirror.ts`) |
| S3a | Ledger intake behind `LANDQ_TS=1` | Built (`src/landing-ledger.ts`, `test/fleet-ledger.test.ts`) |
| S3b | Status and unlock behind `LANDQ_TS=1` | Built (`src/landing-status.ts`, `test/fleet-status.test.ts`) |
| S3c | Guarded requeue behind `LANDQ_TS_GUARD=1` | Built (`src/landing-guard.ts`, `test/fleet-guard.test.ts`) |
| R5, R5b | Scoped re-gate (`LAND_REGATE=1`) and its lander affinity (`LANDQ_REGATE_AFFINITY=1`) | Built (`src/landing-regate.ts`, `test/fleet-regate.test.ts`, `tooling/land-queue/test/regate-stub.sh`) |
| S4 | Publication behind `LANDQ_TS_PUSH=1` | Built (`src/landing-push.ts`, `test/fleet-push.test.ts`) |
| S5 | Lander probe behind `LANDQ_TS_PROBE=1` (drift stays `deploy-lander.ts`, the mirror is S1) | Built (`src/landing-hosts.ts`, `test/fleet-hosts.test.ts`) |
| S8a | Batch composition behind `LANDQ_TS_LANES=1` (`local` is no candidate) | Built (`src/landing-lanes.ts`, `test/fleet-lanes.test.ts`) |
| S8b | Lander choice behind `LANDQ_TS_CHOOSE=1` (the `local` last resort is deleted, not ported) | Built (`src/landing-choose.ts`, `test/fleet-choose.test.ts`) |
| S6a | Verdict recording behind `LANDQ_TS_VERDICTS=1` (`record_verdicts`, `host_failed`, `timed_out`) | Built (`src/landing-verdicts.ts`, `test/fleet-verdicts.test.ts`) |
| S6b | One batch on one lane behind `LANDQ_TS_LANE=1` (`lane_land`: gate, FULL upgrade, deadline, host failure, push, re-gate) | Built (`src/landing-lane.ts`, `test/fleet-lane.test.ts`) |
| S9b | The consumer behind `LANDQ_TS_RUN=1` (`run`: lease, heartbeat, take-over requeue, reaping, first lane, second-lane admission, stop rule); each host step runs its shell function through `landq.sh __hook` until the bodies go | Built (`src/landing-consumer.ts`, `test/fleet-consumer.test.ts`) |
| Launcher | Every flag above has run clean live | Built, not queued (`tooling/land-queue/landq.sh`, `src/landing-config.ts`, `src/landing-host-steps.ts`, `test/fleet-launcher.test.ts`; `test/landq-stub.sh` and `test/landq-guard-stub.sh` retired into the fleet tests) |
| S2 | Independent adapter | Planned |
| S5–S8 | Contracts below; no registration | Planned |
| S9 | S1–S8, deploy/drift parity from lead-tools S5 | Planned |
| S10 | S9 and operator approval | Blocked until rehearsal |

1. **S1 State files** — `src/landing-mirror.ts`, `test/fleet-mirror.test.ts`:
   `heals a missing failover map without exporting gate logs`. Pull nested test-map and gate-logs plus
   known-reds.txt, flakes.txt and gates.jsonl into the mirror. Seed a failover from the same set minus logs;
   preserve unrelated and missing files, ignore links, replace files atomically. Show a failed transfer releases
   the permit. No SSH, scheduler or public command in this slice.
2. **S2 Fleet settings** — `src/landing-config.ts`, `test/fleet-config.test.ts`:
   `rejects relative roots and invalid hosts and defaults to a four-line FIFO`. Schema for optional consumer,
   absolute state/repository paths, host aliases, config and executable paths, lanes, deadlines, TTL. No shell text,
   home or host defaults. Preserve existing file-only settings. S9 embeds this Schema in LandingFleet.
3. **S3 Ledger and lease** — `src/landing-ledger.ts`, `test/fleet-ledger.test.ts`:
   `recovers a dead owner without double-claiming a sequence`. Append TSV under a sequence lock, replay latest per
   seq with the existing parser. Fence old owners on every write and push. Beat every 60 s; reclaim on dead PID,
   unreachable owner or 5 min silence. Refuse running cancel, settle queued cancel; wait ends on pushed, refused
   or cancelled, distinguishes unknown from timeout. Host-failed → queued twice, third failure refuses as infra.
4. **S4 Publication** — `src/landing-push.ts`, `test/fleet-push.system.test.ts`:
   `rejects a foreign token and re-gates a moved main`. Against a scratch bare remote serialize pushes, validate
   each LANDED token, lease and SHA, fetch verified objects, prove ancestry, never force. Reconcile remote SHA on
   resume before repeating a push. Promote only matching READY rows; re-gate a race once, bound verification
   failures at two. Record PUSHED only after confirmation; cleanup and main-check are post-push hooks.
5. **S5 Transport** (S1, S2) — `src/landing-hosts.ts`, `test/fleet-landers.system.test.ts`:
   `skips stale and disabled hosts and seeds the next healthy host`. Use the SSH adapter where it can run the
   configured argv, probe dependencies and script digest against main, cache reasons until TTL, invalidate on
   disconnect. Pull into scratch after a batch and seed before failover only; missing map may use another healthy
   source. Report mirror errors as warnings, never gate verdicts. Never pass caller-supplied paths to a shell.
6. **S6 Gate activities** (S5) — `src/landing-gate.ts`, `test/fleet-gate.system.test.ts`:
   `upgrades a selected deadline on FULL and stops only the owned gate on timeout`. Journal host, attempt, base,
   token reference and receipt. Reattach or reconcile before rerun. Parse per-branch VERDICT, LANDED and GATE_RECORD;
   missing output, disconnect and budget kill are infrastructure, not red tests. Retain the lander's scoped wake
   inhibitor. Reuse failure-line.ts for a bounded, redacted log per sequence and the first actionable red.
7. **S7 Intake and staging** (S5) — `src/landing-intake.ts`, `test/fleet-intake.system.test.ts`:
   `refuses red precheck before append and resumes a popped line exactly once`. Port qadd validation, replace/head,
   precheck on idle host (infra warning, earliest red refuses). Under the shared intake lock persist claim before
   popping; reconcile both files on recovery. Pin commit IDs, resolve via repo classifiers, measure budgets, retake
   known stale captures and publish only the staging bookmark. Journal that SHA before ledger handoff.
8. **S8 Dispatch** (S2, S3) — `src/landing-lanes.ts`, `test/fleet-lanes.test.ts`:
   `isolates FULL and admits a second lane only for proven disjoint paths`. FIFO without waiting to fill, batch 1
   disables stacking. Unknown diff or busy host blocks pairing. Separate lane tokens, one publication mutex.
9. **S9 Pump and surfaces** (S1–S8) — `src/{plugin,contracts,landing,landing-exposures,landing-consumer}.ts`,
   generated registry files, `test/fleet-consumer.system.test.ts`:
   `restarts between push and receipt without republishing or losing a line`. Bind activities via runs.start,
   share one mirror per consumer, recover interrupted claims and import legacy lines once. Register landing.run,
   consumer, cancel, wait, landers, logs and stats through one exposure each. Keep existing enqueue delegation until
   explicit cutover; prove file-only mode starts nothing. Capture bundled CLI and registry parity on scratch data.
10. **S10 Retire** — repo `tooling/land-queue/{landq.sh,README.md}`, `tooling/land-line/land-line.sh`,
    `test/fleet-retire.system.test.ts`, `plans/09-decisions.md`:
    `status and wait preserve terminal rows and exit codes without a shell consumer`. Migrate callers to operations,
    verify wait codes 0/1/2 and after-land/refusal hooks. Delete the stale snapshot, not the remote gate driver.

## Acceptance and rollback

1. Replay a copied fixture through both implementations separately. Compare sequence histories, isolated red,
   failover, cancellation, timeout, log tails and fast-forward SHA. No second drainer, including after a restart.
2. `OPEN` Operator must choose an overnight supervisor and approve settings and cutover. At idle, freeze intake,
   back up scripts and state, reconcile popped and running entries, stop old starters, enable one pump, verify
   status and one canary, then reopen. Roll back only at idle: disable pump, reconcile ledger and pending intake,
   restore starters, never overwrite newer events with a backup. Retire personal wrappers only after parity.

## Out of scope

1. Manual edits to the live intake file, deploying the consumer from a slice, or weakening `qadd`'s refusal rules (rules 27,
   30, 31 in `lead-tools/briefs/00-rules.md`).
2. Nix, host setup, lander renames, `emi`'s role, `deploy-lander` runs (owned by `fleet-machine-change`).
3. `plugins/fleet`'s worker model, microVMs, GitHub Actions or hosted CI parity.
4. Signed per-landing attestations, an SDK, `land verify` (`tooling/land-queue/README.md:120-127`).
5. The `test-select` budget algorithm, lint caps, bundle budgets, and the 3-min gate target itself (`plans/09:185`).
6. `reviews.accept` / backlog routing through the queue (`plugins/integration-queue/README.md:205-207`) and the
   NOTREcode rename.
7. Multi-project or multi-repo landing — one repo, one target, as today.
