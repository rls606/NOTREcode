# Landing checklist

One landing, one pass of this list. Focused checks while working; the full set once, before the push. Never push without
authorization.

## 1. Workspaces and history

1. `jj status` and `jj log -r 'conflicts()'` in every workspace the landing touches.
2. The executor left its working copy described with its conventional commit title and its "why".
3. No revision another workspace holds as `@` is rewritten.
4. After every `jj new`, `jj edit` or rebase that moves the landing working copy, confirm the checkout happened (`jj st`
   shows no changes and no error) before editing or describing. A checkout that fails (for example a busy git
   `index.lock` in a colocated repo) leaves the old tree on disk, and the next snapshot silently records it as a revert of
   everything in between. Before pushing, `jj diff -r @ --stat` must show only the files you meant to change.
5. The landing is one logical change per revision; generated files were regenerated from their source, never merged by
   hand.

## 2. Integrate a parallel batch

1. One integrator, after every chunk reports. Never each executor merging its own copy of a shared file.
2. Shared file touched by two chunks: keep both sides when the hunks are independent, regenerate when the file is
   generated, and resolve only real edits.
3. Re-run the checks below once on the integrated tree; a chunk that passed alone proves nothing about the merged result.

## 3. The full check set

Run each from the repo root and require exit 0:

1. `node --run typecheck`
2. `node --run lint` (oxlint, warning ratchet, cycles, knip caps)
3. `node --run fmt:check`
4. `node --run docs:build` then `node --run docs:check`
5. `node --run sdk:gen -- --check` (generated SDK is in sync)
6. `node --run map -- --fix` then `node --run map -- --check` (the feature map still lists every operation; `--fix`
   rewrites its registry columns, so a conflicted map is regenerated and never merged)
7. `node --run features:check` (each plugin's `features.json` matches the files it names)
8. Focused tests for every changed area: `pnpm exec vitest run <changed paths>`, the feature's system test, and the
   batch's unit set once.

## 4. Landing conditions that are easy to miss

1. Every new operation has a feature-map row and its evidence, or an explicit `none`.
2. Every new user-facing capability is exposed on every channel (agent tool, MCP, CLI, palette).
3. A change to config, plugins or the CLI also runs `apps/cli/test/remote-*.test.ts` and
   `apps/cli/test/render-parity.test.ts`: the render baselines drift on main within the hour otherwise.
4. A lint cap was never raised to pass; no helper commit edits a size budget: the landing script
   ([tooling/land-line](../../../../tooling/land-line/README.md)) sets each from the integrated build, with its measured
   numbers in a `Budget-Raise:` trailer.
5. The lander's verdict came in under 3 minutes (`gate …` in the VERDICT line). A slower one names its step; a
   selection the record refused (`FULL on the Linux CI host`) is the exception, not the rule. A new test that reads the tree
   (a glob, a scan of every manifest, a build) is added to `plugins/project-checks/src/tree-guards.ts`.
6. The diff has no `as unknown as`, no `@ts-`, no `.skip(`, no `TODO`, no decorative `oxlint-disable` without a reason.
7. No red end-to-end test in the landed area, and no security boundary shipped with its e2e test parked as debt.
8. Every ready line goes into one enqueue. Refusals come back together and get fixed in one pass, then one requeue. Never land fix by fix, never retry a refused gate unchanged, never wait for the queue to go idle: the land lock queues.

## 5. Release

1. Never push without authorization; say exactly what will be pushed and where.
2. After the push, record what landed in the wave's queue or plan, with the commit ids.
3. Update the chunk's row in the roadmap at `plans/work/README.md#roadmap-agreed-work-not-yet-done` in the same push:
   its state, and remove the row when the whole item is done.
4. Mark the landed slice in its own plan in the same push: the slice row's state (built, change id) and the plan's
   "Resume here" line.
5. Lander test selection can skip a red it should have run (a test reached through a generated table, not an import):
   the batch's unit set runs once on the integrated tree whatever the selection picked.

## 6. Lander failure modes

Read the verdict before the code ([../SKILL.md](../SKILL.md) §8); these refusals look like a bad line and are not.

1. **A generated file conflicts.** It comes from source: take main's copy, regenerate (`node --run regen` and the
   owning generator), re-add. Never hand-merge it, never put a generated hunk back. A modify/delete (main split a file
   into a directory, or the reverse) is the same: take main's layout, regenerate. `tooling/land-line/classify.ts` is the
   one list of routine resolutions; anything it does not classify is a real conflict.
2. **A size budget measured on a different host than the gate.** The lander is macOS and the test hosts Linux, so byte
   budgets differ. Keep ~100 B of headroom above the measurement, name the machine, and never edit the budget on the
   line: the landing script sets it from the integrated build with a `Budget-Raise:` trailer (§4.4).
3. **`/tmp` as a small tmpfs.** Where `/tmp` is a tmpfs smaller than the gate's free-disk floor, a run's scratch fills it
   and the reruns or the leak check fail on a line that is fine. Point the scratch at the gate volume (`LANDER_LOCAL_TMP`,
   which sets `TMPDIR`) and delete what you wrote.
4. **A lander script that drifted from main.** The lander runs its deployed copy of `tooling/land-queue/land-git.sh`, not
   main's. A verdict that cannot happen on current main means the copy is older: land the change on main first, then
   redeploy the copy (keep a `.bak`) — never the other way round, and never while a line is running.
5. **A transient "no revision".** A concurrent ref writer holds a lock (`packed-refs.lock`), so the lander reports no
   revision for a line that exists. Check the id from a quiet checkout (`jj log -r <id>`, `git rev-parse origin/<bookmark>`),
   then requeue once; a second one is real.
6. **A shared repo lock.** The landing clone, the queue and a running landing share locks (`index.lock`,
   `packed-refs.lock`, the lander's own lock): a live holder means wait for the queue, never delete the lock. Only a lock
   whose PID is dead is removed, once, with the reason recorded.
