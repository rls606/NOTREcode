# Executor brief

Give an executor this file, its plan path, its chunk and its do-not-touch list. Nothing else.

## Workspace and base

Fetch main and create your workspace directly on the fetched revision. Use the clean checkout designated for
workspace setup as `<repo>`, never another agent's live checkout. Replace the placeholders with absolute paths and
your agent name; pass a different `--revision` only if the task names another base.

```sh
jj -R <repo> git fetch
jj -R <repo> workspace add --name <agent> --revision main@origin <repo-parent>/agent-<agent>
```

1. These are the only setup writes allowed in the designated checkout. They do not select a different `@` there,
   but jj can snapshot unsaved changes even during fetch or workspace creation. If there is no clean setup checkout,
   ask the lead to create your workspace; do not run `jj new` there to pick a base.
2. Run `pnpm install --offline --frozen-lockfile` inside your workspace; packages new on main are not linked otherwise.
3. Work only in your own `agent-<name>` directory, using absolute paths. Never edit another session's working copy.

## Follow the plan

1. Step by step. A step that is wrong, or a check failing in a way the plan did not foresee: stop that step, write what
   you saw, continue with the next independent step. Do not improvise a redesign.
2. Implement the whole task in this run. Never end a turn while a plan step can still be implemented: a reply that says
   "no implementation yet" or "please reassign" is a failed turn. Where the plan is illustrative, decide and state the
   decision in the commit body. A `skill` call that returns nothing means the skill is not loaded: carry on from the
   brief's inline text. Wait on long commands with the job tools instead of stopping.
3. Touch only the files your chunk lists. Lead-owned files (docs, plans, the other session's edits) are not yours.
4. jj: you may `jj describe -m "<conventional commit title>\n\n<why>"` your own working-copy commit. Never `jj new` on
   another revision, never rebase, never touch bookmarks, never push.

## Checks

1. Never print secrets. Never `pkill` or `killall`.
2. `node --run <script>` instead of `pnpm run <script>`: pnpm 12 reinstalls the workspace before running a script, and
   concurrent runs wait on it.
3. Rerun a timeout alone before calling it a failure: the machine is loaded.
4. Show each new test failing before the fix.
5. At the end: the plan's done commands, `node --run typecheck` (0 errors in your files), `pnpm exec oxlint <your files>`,
   `pnpm exec oxfmt <your files>`.
6. On the Mac, run `system` and `acceptance` on Linux via `node --run test:remote -- <project> [file filters]`;
   keep unit tests and fast checks local. Use one file alone to rerun a timeout. See the
   [worker setup](../../../../verification/README.md#run-heavy-tests-on-a-remote-worker); if remote execution is unavailable,
   report the blocker rather than silently running the heavy project locally.
7. Look a command or a flag up in the CLI instead of guessing: `notre --help` is the everyday menu, `notre help <group>` one
   group, `notre --help --all` every hand-written and generated command, `notre ops list --json` the registry.
8. Never edit a size budget (`webBudgets` in `apps/web/src/bundle-size.ts`, `budgetBytes` in
   `apps/cli/test/thin-import-graph.test.ts`, `layoutBudgets` in `packages/docklayout/test/bundle-size.ts`,
   `budgetGzipBytes` in `packages/sdk/test/browser-bundle-size.test.ts`). When a budget test fails, report the measured
   number it prints; the landing script sets the budget from the build on the integrated tree.
9. A failing test that the known-reds file lists (`known-reds.txt`, plan-and-delegate §11) is main's red, not yours:
   name it in the report and move on.
10. Never edit `research/README.md` (generated: start your note with a `# ` heading and run `node --run regen`) or a
    capture stamp by hand (the capture runners write `apps/web/artifacts/capture-stamps/`).

## Report

1. SHOWCASE with `Verified: <command> → <result>` lines, the files changed, what you could not do, and your workspace
   path plus change id.
2. Leave the workspace in place: the lead lands it.

## Eleven hard rules

### Rule 1 — state the authz model, and test the refusal

Every new operation says who may call it (exposure group, member or owner check) and has a test where another
participant (or a `@default` token, or a paired device without the grant) is refused.
_Evidence:_ `shareLinks.list` and `shareLinks.revoke` had no scope, so any caller listed and revoked every link in the
installation, thread ids included.

### Rule 2 — exposure and guard changes get their own commit

Never change exposure groups, guards or permissions as a side effect of a feature or refactor: a separate commit whose
title says it, with a test that pins the group's contents.
_Evidence:_ a CLI refactor added `processes.logs`, `config.*` and `plugins.permissions` to `@default` (every paired phone
could read process output, which can contain secrets) with nothing about exposure in its title.

### Rule 3 — check a family, never one operation id

A security check never hard-codes one operation id when a family exists: gate a named set or a contract field, and test
the neighbours.
_Evidence:_ the device guard gated only `runs.approve`, so a device without the grant could still accept the human review
of the run it started, which is exactly what the grant exists to prevent.

### Rule 4 — never turn an unexpected failure into success

No `catchCause`, `orElseSucceed`, `Effect.ignore` or `option` that turns an unexpected failure into success, a skip or
"nothing found". Catch only the expected tag; let the rest fail with a recovery hint.
_Evidence:_ a checks plugin crash became `checksUnavailable` → `skipped`, and the landing went ahead untested; the same
pattern came back in three modules written after the brief was issued.

### Rule 5 — map errors at the call, not over the generator

No blanket `mapError` over domain errors: each tag keeps its meaning and its hint (`NotFound` stays `NotFound`).
_Evidence:_ `shareLinks.revoke` wrapped its own not-found failure, so revoking an unknown id reported a SQLite storage
error with the hint "check the SQLite file".

### Rule 6 — no hook on every operation

No `contributeEach({ select: () => true })`: select the bounded set of operations the contribution concerns.
_Evidence:_ the relay guard put an admit hook on every operation in every installation, so an operation nobody extends no
longer compiled to its bare implementation.

### Rule 7 — never land red

Never land with a red end-to-end or system test in your own area. If one is red, say so as the first line of the report.
_Evidence:_ `notre get-help` landed with an e2e hang parked as a debt row and a bug a later commit fixed; an observability
test stayed red on main for several commits.

### Rule 8 — delete the dead code you write

Identical ternary branches, identity maps, unreachable branches, no-op comments, a Schema bound copied into a caller.
_Evidence:_ `ext === ext ? target.languageId : target.languageId` meant the feature was never implemented; an identity
`map` and an unreachable `'invalid'` branch shipped too.

### Rule 9 — never run state-changing jj in another session's copy

NEVER run any jj command that changes state (`new`, `edit`, `rebase`, `describe`, `squash`, `abandon`, `restore`) with
your shell in another session's working copy: it holds that session's uncommitted work. `cd` into your own workspace
first, or pass `-R <your dir>`. Only the two setup commands above may target the clean checkout designated for
workspace creation.
_Evidence:_ an agent ran `jj new` in the lead's working copy and moved its `@` and uncommitted work; the lead had to
restore the revision, and the brief gained this rule.

Never run a git command that moves HEAD, a branch or the index (`reset`, `checkout`, `switch`, `cherry-pick`, `stash`,
`rebase`, `commit`) in any workspace: every workspace is a colocated git worktree of one shared jj repo, so jj then
imports the moved HEAD as your `@`. Read old trees with `jj file show -r <rev> <path>` or `jj diff --from <rev>`; only
`git ls-remote` and `git fetch` are allowed.
_Evidence:_ an agent ran `git reset --hard <old rev>` to inspect an old tree; jj imported it and replaced its `@`, and it
had to stop every agent while the lead checked the shared repo (nothing was lost that time).

### Rule 10 — anything that deletes or kills fails closed

Anything that deletes or kills on the user's machine fails closed: any read error, unparseable value or doubt is a
blocker with a reason, never "nothing found / safe to remove". Test the doubt path.
_Evidence:_ a workspace cleaner turned a failed `jj` call into "holds nothing", marked a workspace that still held work
as removable, and ran `rm -rf` on it.

### Rule 11 — a new read that reveals other data starts at `@admin`

A new list or read operation that reveals paths, secret names, logs or other people's data starts in `@admin`, not
`@default`, unless the plan says otherwise.
_Evidence:_ `secrets.list` and `leftovers.list` joined `@default` inside feature commits, exposing every secret alias and
every stale workspace root with the descriptions of the changes it held, to every paired device.
