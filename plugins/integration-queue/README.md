# @notrecode/integration-queue

An opt-in queue that lands thread workspaces **one batch at a time per target**. `workspaces.integrate` rebases a thread
and moves its base in one call, so two threads integrating at once race, and nothing runs the project's checks on the
rebased tree. The queue claims up to `batchSize` queued entries (four by default), stacks them on one scratch bookmark at
the target (`workspaces.stack`), runs the project checks **once** on the stack, then advances the base to the whole stack
in one move. A batch whose gate fails is bisected by prefix, so the culprit costs O(log N) gate runs and every other
entry still lands; an entry that conflicts with the stack is taken out and landed alone afterwards. A single entry, or
`batchSize: 1`, is the old behavior: one durable run per entry that rebases, gates and lands.

Off by default (`plugins.builtin.integration-queue.enabled: true` turns it on; the runtime built-in wires it). Gap row
5.6 of [plans/14-gap-audit.md](../../plans/14-gap-audit.md).

## What it provides

| Export                                               | What                                                                                                            |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `integrationQueuePlugin(options?)`                   | The queue (`integration-queue@0.1.0`): the four operations, the `integrations.batch` run kind, the pump.        |
| `IntegrationQueueOptions`                            | The config Schema; the runtime built-in decodes it from `plugins.builtin.integration-queue.config`.             |
| contracts (`@notrecode/integration-queue/contracts`) | `integrations.enqueue/list/cancel/watch`, `IntegrationEntry`, `IntegrationStatus`, errors (each with a `hint`). |

### Operations

All four are exposed: agent tool, MCP tool, generated `notre integrations …` command, web palette action.

| Id                     | Kind         | What                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `integrations.enqueue` | mutation     | Queues a thread for integration. Idempotent: a thread already queued or running returns that entry. Runs only when the user asked. A landing enqueued without a `description` lands under the thread's title.                                                                                                            |
| `integrations.list`    | query        | Queued and settled entries in queue order (`enqueuedAt`, then insertion), filtered by `thread`, `target` or `status`.                                                                                                                                                                                                    |
| `integrations.cancel`  | mutation     | Takes the full id or any unique prefix of at least 8 characters (what `integrations.list` prints); a queued entry becomes `cancelled` at once, a running one is cancelled through `runs.cancel` and settles `cancelled` at its next step boundary. A settled entry is refused, an ambiguous prefix names its candidates. |
| `integrations.watch`   | subscription | The matching entries now, then every change (a new entry, a status move).                                                                                                                                                                                                                                                |

An entry records the thread, the project, the base, its target (`${project}#${base}`), the status, the run that works
it, the check receipt the landing was decided on, the conflicted revisions (`changeId description`), and a note: what
happened, or how to recover when it parked. The statuses are `queued`, `running`, then one of the settled ones:
`landed`, `conflicted`, `refused`, `skipped`, `failed`, `cancelled`.

## Configuration (`integration-queue.*`, `plugins.builtin.integration-queue.config`)

| Key             | Default | Meaning                                                                                                                                                                                                               |
| --------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requireChecks` | `false` | `true`: refuse to land a thread whose project declares no checks. With `false` such an entry lands with a note.                                                                                                       |
| `checks`        | all     | The check ids passed to `checks.run` before landing.                                                                                                                                                                  |
| `notify`        | `true`  | Post the recovery to the thread and notify the person who asked.                                                                                                                                                      |
| `paused`        | `false` | Hold the queue: entries stay `queued` and nothing is claimed.                                                                                                                                                         |
| `batchSize`     | `4`     | How many queued entries of one target are stacked and gated together. `1` lands one entry at a time.                                                                                                                  |
| `remote`        | off     | `{ name: "origin", fetch: true, push: true }`: fetch the base first, push the checked commit once, never forced. Off (the default) is a local-only landing: nothing is fetched and nothing is published.              |
| `hostLockPath`  | off     | An absolute path on this host's local disk that every landing holds under an exclusive `flock`, across targets and installations. Operator-provisioned: one same path per host, never inside a workspace or `TMPDIR`. |

## What the recorded landing phase measures

Every settled entry carries `phases`: what it spent in each phase of its landing, in ms. `phases.push` is the **landing
attempt** — the `workspaces.stackLand` (or `workspaces.integrate`, for a target no stack holds) call that advances the
base, publication included when it is configured. It is a duration, not a receipt:

- **Nothing is published unless `integration-queue.remote` is set**, which is the default. A landing then moves the local
  base only, and `phases.push` still records the landing it spent doing that. Both shapes settle `landed`, so the field
  never says whether a remote moved.
- **The setting that turns publication on** is `plugins.builtin.integration-queue.config: { remote: { name: "origin" } }`:
  once `remote` exists, `fetch` and `push` default to true, and `{ name: "origin", fetch: true, push: true }` is the
  explicit form. `{ name: "origin", fetch: true, push: false }` keeps the fetch and publishes nothing.
- **`phases.push: 0` is a fast landing, not a missing phase.** A phase the entry never reached is absent from `phases`
  altogether; a `0` is a measured instant. A resumed run replays the committed activity without running its body, so a
  replayed landing phase stays absent instead of claiming a wrong `0`.
- **A published landing is proven by the remote, not by this field.** `test/remote.system.test.ts` pins both shapes with a
  real bare origin: with publication on, the remote's base moves to the exact commit the local base moved to, carries the
  landed file and leaves every other ref alone; with publication off, the same timed landing leaves every remote ref
  where it was.

## Design

1. **One batch per target is the invariant.** `integration_batches` holds one row per target (`target TEXT PRIMARY KEY`),
   so SQLite — across processes — refuses a second running batch for one target. `claimBatch(target, size)` inserts that
   row first and then claims up to `size` queued entries in one statement; an insert that conflicts reads as "another
   process won the target", not as an error. The row is deleted when the batch ends, and a boot deletes the rows a dead
   process left with no running entry.
2. **One host, one lander.** `integration-queue.hostLockPath` names one absolute path on the host's local disk that every
   participating installation sets to the same file, and a batch holds an exclusive `flock` on it from its first staging
   step to its scratch drop — so two targets of one host never stack, gate or push at the same time, which the per-target
   claim cannot do. The holder is `flock -x -w 30 <path> /bin/sh -c 'printf "held\n"; read _'`: one ready line proves the
   lock, stdin stays open for as long as the body runs, and the body races the holder's exit, so a holder that goes away
   mid-landing fails the landing instead of letting two run. Closing the scope — a pass, a red, a cancellation, the
   process dying — kills the child and releases the path; the file is never unlinked, so the next lander opens the same
   one. A path that cannot be taken (no parent, no `flock`, another lander past the 30 s wait) refuses the entries with
   the setting to fix and stages nothing: the resumed batch body takes the lock too, because the body is what resumes.
   The claim and the base CAS still do their work — a lander on another host is outside what one file can order.

3. **A durable run per batch.** The pump claims the batch, sets one run id on every entry, and starts
   `integrations.batch` with the service participant (`service:integrations`, on behalf of the first requester,
   correlated as `integration:<id>`). Its activities are journaled under a deterministic sequence (`stack:1`, `gate:2`,
   `land:3`, `drop:4`, …), so a crash resumes at the step it stopped at instead of rebasing twice or notifying twice.
   `runs.start` drives synchronously, which is why `enqueue` forks the pump instead of running it on the caller's fiber:
   a one-shot `notre integrations enqueue` would otherwise exit first.
4. **Stack, gate once, land.** `workspaces.stack` stacks the entries in queue order on `merge-queue/staging-<run id>`
   (local, never pushed) and reports each one's conflicts; `checks.run` + `checks.done` then run once, in the last
   entry's workspace, which holds the whole stack (and once more, on its isolated argv, only for a proven watchdog red —
   item 5). On a pass, `workspaces.stackLand` moves the base to the stack tip with
   `expectedBaseCommit` — a base that moved under it requeues the entries while their attempts last. With `remote.push`
   it then publishes that exact commit in one non-forced push: a remote that moved while the gate ran is `baseMoved`, so
   the entries go back in line and are stacked and gated again on the new base, and a push the remote refused settles them
   `failed` with the `jj git push` recovery rather than a landed entry nobody could check out. Each gate run leaves
   one span (`integration queue gate`, with `batch` and `depth`), and `workspaces.stackDrop` deletes the bookmark as the
   run ends, success or failure. Before running anything the gate asks the shared result cache (`cache.get`) whether a
   pass covers **every** check it would run for that tree (`workspaces.stack`'s `topCommit`, the only content id the queue
   is given): a pass signed by a key the project enrols in `tooling/cache/trusted-keys.json` skips the run, and the landed
   entry's note says `cached from <machine>`. A pass for another tree, one signed by a key the project does not enrol, a
   tree the stack did not report (`topCommit: ''`), a cache that cannot answer and a queue without a cache plugin all run
   the checks; a partial hit does too, because a receipt of a subset is not a landing's proof.
5. **Only a proven watchdog red is rerun, once, on its own argv.** A red gate is rerun exactly when every failed required
   check's receipt carries `tests.timeoutOnly` — the reporter proved the whole failed tally was the runner's own per-test
   watchdog — and the project gave those checks a `timeoutRerunArgs`. The rerun runs the **same** full selection with
   `checks.run`'s `isolatedTimeoutChecks` for the failed ids, so it answers in one command and no second rerun follows.
   A passing rerun is a flake the landing accepts, names, and journals (`rerun: { of, receipt, isolated }` on the gate's
   activity) — both receipts must describe the same candidate, or the landing refuses with the reason the rerun proves
   nothing about the gated tree. A rerun that is red too refuses and keeps the gate's own receipt as the evidence; a
   mixed red, a killed run (no report at all), an unknown receipt and a check with no `timeoutRerunArgs` are never rerun,
   and no cached pass stands in for a rerun.

6. **Bisection finds the culprit in O(log N) gate runs.** A red batch is probed by prefix: gate the first half; pass, and
   that half lands and the search moves right; fail, and it moves left. Three probes name one bad entry in a batch of
   four, and its verdict carries the failing gate, the batch size and the first line the check printed. The entries after
   the culprit are then restacked on what landed (`from` names where each one sits) and gated again, so they still land.
7. **Parking is a recovery, not a dead end.** A conflict, a failing required check or a moved base settles the entry and
   posts, as the service in the thread, what to do next: resolve and re-enqueue for a conflict, `notre checks get <id>` for
   a failing check, enqueue again otherwise. The person behind the requester also gets an inbox notification
   (`source: { kind: 'integration', id }`). It also publishes `integration.parked` on `events.watch` (source
   `plugin:integration-queue`), whatever `notify` says, so one trigger can wake the thread's agent to fix the entry and
   enqueue again (the recipe below). Notification is best effort: a missing threads, inbox or `events.publish` plugin, or
   a local failure, is logged and never fails the run.
8. **Restart recovery.** Setup releases the batch rows a dead process left with no running entry, settles every
   `running` entry whose run already ended (or whose journal is gone) from the run's output, then drains every target
   that still has a queued entry. A `paused` queue does none of it.

## Recipe: fix a parked landing

A parked entry is a thread whose workspace needs an edit: resolve the conflict or break the check, snapshot, enqueue
again. The event carries the entry id, the thread, the status and one bounded line (the first line of the entry's note),
so a trigger can hand an agent exactly that and nothing more:

```json
{
  "name": "fix a parked landing",
  "source": { "type": "event", "config": { "sources": ["plugin:integration-queue"], "types": ["integration.parked"] } },
  "where": [{ "path": "data.data.status", "in": ["refused", "conflicted"] }],
  "action": {
    "_tag": "Wake",
    "threadId": "{{event.data.data.threadId}}",
    "message": "Your landing {{event.data.data.entryId}} parked ({{event.data.data.status}}): {{event.data.data.firstLine}}. Fix it in this workspace, snapshot with `notre workspaces snapshot {{event.data.data.threadId}}`, then run `notre integrations enqueue {{event.data.data.threadId}}`."
  }
}
```

```sh
notre triggers create --input '<the JSON above>'
notre triggers history <id>     # fired, filtered by where, or rateLimited
```

The recipe is not created for you: a wake spends model tokens, so it is yours to add. A loop is bounded twice:
`maxAttempts` (default 2) stops the queue re-enqueuing the same entry, and the trigger's rate limit (30 fires per hour
unless you set `rateLimit`) stops the waking. Leave `firstLine` in the message: it is the one line that answers "what do
I fix", and the full check output stays in the thread and `notre checks get <id>`.

## The landing queue CLI

`tooling/land-queue/landq.sh` is a launcher: it finds landq.conf (`LANDQ_CONFIG`, default beside it) and the main
checkout its `checkout=` key names (or `LANDQ_CHECKOUT`), then runs
`node plugins/integration-queue/src/landing-ledger-main.ts --conf <landq.conf> <command>`. The tool reads landq.conf
(`src/landing-config.ts`: the keys and host lines `setup-lander.sh --queue` writes, then each `LANDQ_*` override) and
binds the consumer's host steps itself (`src/landing-host-steps.ts`: drift read and auto-deploy, lander choice, lanes,
hooks, mirror). A `when=unreachable` host line (the old `local` last resort) is no candidate.

```text
enqueue <branch>... [--by <who>]   `QUEUED <seq> <branch>`, or `QUEUED <seq> <branch> (already <state>)`; then starts
                                   the consumer in the background (LANDQ_NO_START=1: not)
cancel <seq|branch> [--by <who>]   `CANCELLED <seq> <branch>`; exit 1 when nothing is queued or it is running
wait <seq> [--timeout <s>]         the final ledger row; exit 1 for an unknown entry, 2 on timeout
status [--json] [--all]            the consumer, the lander it picked, each lane and the entries; a refused entry in
                                   --json carries its last gate record's `repro` and `tail`
unlock                             remove a consumer lock whose owner is gone; exit 1 while it is alive
run                                the consumer: the lease and the loop (the launcher passes --pid, node's own)
landers                            each candidate probed now: can-land, stale (older land-git.sh), skipped, never-lands
stats [args]                       landq.conf's stats_cmd with the arguments appended
```

Exit 64 for a command line it cannot read, 78 for a landq.conf it cannot use (the message names the setup step).

## Tests

`pnpm exec vitest run plugins/integration-queue` (77): the exposure test pins all four tool ids; the system tests drive a
real `jj` repository and the real runs engine — two threads land in order with `batchSize: 1` (the second's check sees the
first's file, and `startedAt` of the second follows `settledAt` of the first), a conflicted thread parks with
`notre integrations enqueue` in its thread while a clean sibling lands, a failing check refuses the landing with a `failed`
receipt and an unchanged base, a queued entry survives a restart and lands on the next boot, and a queued entry can be
cancelled once. The batch suite (`test/batch.system.test.ts`) gates with a real check command that is red when one
entry's file is in the stack: a green batch of four lands in one gate run on a stack that leaves no bookmark behind, a
failed batch is bisected to its culprit in three gate runs with the other three landed, a conflicting entry is taken out
and landed alone afterwards, and `batchSize: 1` behaves exactly like the old queue. The gate's cache suite
(`test/gate-consults-cache.test.ts`) counts `checks.run` through a contribution: a pass a trusted key signed for the
stacked tree skips the run and the entry lands with `cached from m1`, while a pass for another tree, a stranger's key or
a stack that reports no tree still run the checks. The host-lock suite (`test/host-lock.system.test.ts`) drives two
kernels with their own queue database and their own repository against one lock path: neither stages while the other
holds it, a holder that dies mid-stage frees the path for the one waiting (and both leave the file alone), and a path
that cannot be taken refuses the entry instead of landing it. The timeout-gate suite
(`test/timeout-gate.system.test.ts`) prints real Vitest reporter text from a `/bin/sh` check: a watchdog-only red lands
after one isolated rerun that both receipts agree is the same candidate, while a mixed red, a run the watchdog killed,
a rerun that is red too and a rerun on another revision all refuse — the last two naming the original receipt — and a
batch of four whose red no receipt proves is still bisected with no rerun recorded. The remote suite (`test/remote.system.test.ts`) drives a real bare
origin: a landed batch reaches it, a base that moved before the stack is fetched and landed on top of, a base that moved
while the gate ran keeps the competing tip because the stack is re-stacked and re-gated instead of published, and a push
the remote refuses withholds the landing and names the `jj git push` that publishes it. Two cases pair publication on and
off on the same timed landing: with `remote.push` on, the remote's base moves to the exact commit the local base moved to,
carries the landed file and touches no other ref, and the receipt the landing was decided on passed the check that looked
for that file; with `push: false`, the entry still settles `landed` with a recorded landing phase and every remote ref
stays where it was.

The guards were broken once each to prove the tests bite: dropping the unique index and the `NOT EXISTS` makes the second
thread refuse (two claims of one target), skipping the rebase makes its check find no `a.txt` (refused), and returning
`passed` from `checks` lets the failing check land. The landing-phase proof was broken too: publishing the same landing
with `remote.push` off leaves the local base moved and `phases.push` recorded while the remote-tip assertion goes red,
which is the difference between a timed landing and a published one.

## Limits

1. `integrations.watch` is in-process: another process's changes are not pushed (its own watchers are), so a UI watching
   a queue served by another process re-reads with `integrations.list`. `goals.watch` has the same boundary.
2. A check that writes an untracked file changes the workspace revision between the rebase and the landing, so
   `checks.done` reports the receipt stale and the landing is refused. Declare read-only checks (typecheck, lint, test
   in a clean tree) for the queue.
3. Only `workspaces.integrate` moved behind the queue. `reviews.accept` (with `integrate`) and the backlog's item flow
   still integrate immediately; routing them through the queue when it is enabled is open work
   ([plans/14-gap-audit.md](../../plans/14-gap-audit.md) row 5.6).
4. One target is one `project#base` pair: two bases of the same project (a release branch next to `main`) land in
   parallel, on purpose.
5. `hostLockPath` orders the landers that name it, on one host, and nothing else: another tool that pushes to the same
   base, or a coordinator landing on a second host, is outside what one file can see. It also never infers liveness from
   a PID — `flock` owns that — so nothing must delete the file, and an operator who removes it while a landing holds it
   lets a second lander in.
