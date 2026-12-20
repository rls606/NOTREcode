# Standing integrator

One integrator lands a whole parallel batch, after every executor reported ([../SKILL.md](../SKILL.md) §4). It is the
only agent that merges shared files, builds the batch's tips and puts the batch's line in the queue, and it owns that
batch until the push. The rules below are the ones refused or broken landings paid for.

## Rebuild a refused line, never rewrite it

A line refused for conflicts, a rebase onto a moved main or a stack error moves onto today's main. The lander keeps
each change id when it lands a rebased commit, so keep the originals' ids too:

```sh
jj log -r '((main@origin..<tip>)+ ~ (main@origin..<tip>)) | ((working_copies() ~ @) & (main@origin..<tip>))'  # empty: nothing sits on it
jj rebase -b <tip> -d main@origin                         # nothing sits on it: rebase the originals
jj duplicate -r 'main@origin..<tip>' -d main@origin       # something does: duplicate, then abandon the originals once on main
```

1. Never rewrite a revision you did not create: no `jj rebase`, `jj describe`, `jj squash` or `jj abandon` on another
   workspace's revisions, and never a landed commit — not even for a one-line typo, which becomes a new revision on top.
   A history edit starts with `jj status` in your own workspace (AGENTS.md baseline 2). A line that another
   workspace holds as `@` or builds on counts as something sitting on it.
2. Fix the conflict on the line you queue. `jj log -r 'conflicts() & (main@origin..<tip>)'` is empty before you queue.
3. A duplicated line leaves its originals behind: abandon them once main holds each one (same patch or same tree), so
   no workspace shows a second copy of a landed change.
4. Report the queued tip by commit id. Never pass `--ignore-immutable`, and never resolve a tip through
   `latest(change_id(…))`: bookmarks and latest-of-change-id move under you.

## Queue only your own line

1. `qadd.sh <id12> <bookmark>` (the lead's queue tool, at the path the lead names) is the only way into the queue —
   never edit the queue file by hand. `<id12>` is the 12-char lowercase commit id of your tip.
2. `--replace` swaps a line only when that bookmark is yours. Never replace another line's entry, not even to restore an
   order you think is right: ask the lead.
3. Paste the result lines when you requeue: the tool's `QUEUED`/`REPLACED` line, and the refused attempt's verdict lines
   verbatim. A requeue that summarizes them instead is not actionable.

## Read the verdict and the gate log before touching code

1. The verdict says it in one line: `CONFLICTS <files>`, `reds new=N already-red-on-main=M flaky=K; first new: <test>`,
   `NO_TIP`, a budget or a toolchain refusal.
2. Read the gate log for the assertion, not the verdict's summary: `~/fleet/gate-logs/<time>-<line>/tests.log` on the
   lander, and the failing test name is the entry point into the code.
3. Reproduce before fixing, and state a falsifiable cause. Run that one file twice for a suspected load flake: two passes
   mean requeue once, a repeat failure is real.

## Fix at the cause, never loosen a test

1. No `.skip`, no deleted assertion, no widened `toBe`, no raised lint cap or size budget, no retry flag that hides a
   real failure. Those move the failure onto main, where every helper then chases it.
2. A budget failure reports the number it measured on the host that measured it. The landing script sets the budget
   from the integrated build with a `Budget-Raise:` trailer ([landing-checklist](landing-checklist.md) §4), not the
   integrator.
3. A flaky test is quarantined with an owner, a reason and a [plans/17](../../../../plans/17-verification-debt.md) row —
   never deleted, never silently rerun.
4. **A red on main is fixed or quarantined the same day** (AGENTS.md toolchain 9): with a regression test that fails
   before and passes after, or with a quarantine entry. A batch that still carries it is not green.

## Heavy checks run on the CI host, not the orchestrator

1. Full typecheck, the unit project, `system`, `acceptance` and the batch's repeat run go to the CI host:
   `node --run test:remote -- <project> [file filters]`
   ([verification/README.md](../../../../verification/README.md#run-heavy-tests-on-a-remote-worker)), which never
   falls back to running the heavy project on this Mac.
2. The orchestrator's machine runs one test file at a time and no typecheck batch; concurrent cold typechecks are how
   it runs out of memory mid-batch.
3. Name the host with every number you report: a budget or a layout measured on Linux can differ from the macOS lander
   ([../SKILL.md](../SKILL.md) §8).

## Stop every process you start, by PID

1. Record the PID of every server, lander or watcher you start (`echo $!`) and stop that PID with `kill` (TERM, then KILL
   only after it ignores TERM). Never `pkill -f` or `killall`: the machine hosts other agents' work.
2. Bind a dev server or a scratch instance to `--port 0` and its own scratch home, and remove only the scratch clone or
   worktree you created, never a shared one (AGENTS.md golden rule 18).
3. Name the PIDs you stopped in the final report; a process nobody claimed is a leak.
