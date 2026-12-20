---
name: plan-and-delegate
description: Run large multi-agent work as a planner→executor pipeline — a read-only planner writes a mechanical plan under ~250 lines with failing-first tests and disjoint file chunks, a cheaper executor carries it out in its own jj workspace, and a lead lands the batch through one integrator and a fixed checklist. Use when the work spans more than three disjoint chunks, when several agents run in parallel against one repository, or when an overnight or quota-bound run must stay reviewable.
---

# Plan and delegate

Multi-agent work fails in two places: the plan leaves a decision to the executor, and the batch lands without one
consistent check. Everything below was learned from one night of ~187 commits and two audits of the result.

## When it is worth it

1. Four or more independent chunks with disjoint files: one planner, one executor per chunk, one lead.
2. Overnight or quota-bound runs where the expensive model plans and a cheap model executes.
3. Not for one file, one test or one review question: do it inline.

## 1. Planner (read-only, strongest model)

Read `AGENTS.md`, `PRINCIPLES.md` and the relevant plan first. The planner writes only its plan file: no jj writes, no
installs, no kills, no edits to the working copy. Base everything on `main@origin`; another session's uncommitted edits
in the shared working copy are not your code. Measure the root cause before planning it: commands and numbers in the
goal, not a guess.

The plan must make the executor's job mechanical. File layout: [references/planner-brief.md](references/planner-brief.md).

1. Goal and measured evidence in 3–5 lines.
2. Ordered steps; each names exact files (and symbol or line anchor), the exact change, and the command whose output says
   pass/fail. Many small steps beat one big one.
3. Every behavior change: the test that fails before and passes after, and how to show the "before" failure.
4. Files the executor must not touch (the other session's edits, other chunks' files, lead-owned docs).
5. Done criteria: exact commands and their expected output.
6. Traps found while planning (timeouts under load, `node --run` not `pnpm run`, the 2 s test timeout).
7. Chunks: split only when two executors can run without touching the same file; name which chunk goes to whom.
8. Every new operation states its authz model (exposure group, who may read or change which rows) and its denial test.

Keep it under ~250 lines. Reply with a short summary and the plan path.

## 2. Executors (cheap model)

Eleven hard rules, each carrying the audit defect that motivated it: [references/executor-brief.md](references/executor-brief.md).
Load them into every executor prompt; a rule the executor cannot read is a rule it will break on new code.

1. Follow the plan step by step. A wrong step or an unforeseen failure: record what you saw, skip it, continue with the
   next independent step. Never improvise a redesign.
2. One-file fixes are a different model tier than plan chunks: a small model stopped early on 5 of 7 chunks, and was
   fine on single-file work. Do not hand a cheap model a refactor it has already refused.
3. **Model tiers (owner, 2026-12-15).** Executors run only on `opencode-go/deepseek-v4.1-flash`, as narrow, fully
   specified orders. When Flash is stuck (a refused landing, conflicts, a red gate, a rebase onto a moved main, or two
   failed tries), the fallback is Claude Opus 5.5 at medium effort, never another cheap model. Codex runs only Astra
   6.3, and only for council or planning. Never Terra, never DeepSeek Pro.
4. **Design and UX decisions get a Claude review (owner, 2026-12-02).** GPT models are weak at UI
   design; DeepSeek V4.1 Flash is somewhat better but still below Claude models. A plan or order that changes the
   design (layout, styling, visual language) or makes a significant UX decision (a new flow, a new interaction model,
   moving where things live) is reviewed by a Claude model before dispatch, and its landed result gets a Claude review
   with desktop and phone screenshots. Small UI additions on existing patterns (a button, a field, a row) need none.
5. **Decisions nobody made go to the council, not the owner (owner, 2026-12-15).** A plan step that needs a product,
   UX or default-value choice the owner did not make runs `ask-rephrased`, `replicate-best` and `ask-council`, and
   reports the verdict for a veto. Only outward-facing, destructive, money or owner-taste calls block on the owner.
6. **Depth over breadth (owner, 2026-12-02).** Run few orders at a time and finish them well; do not open new batches
   while started ones are still landing or failing.

## 3. Workspaces (one per agent)

1. Fetch and create your own workspace on `main@origin` from the clean checkout designated for setup. Follow the
   [executor brief](references/executor-brief.md#workspace-and-base) for the exact commands; never target a live agent
   checkout, because jj can snapshot it while fetching or adding a workspace.
2. `pnpm install --offline --frozen-lockfile` inside the new workspace: packages that are new on main are not linked
   otherwise. Reinstall whenever the base moves.
3. Work only in your own directory, by absolute path.
4. **Never run a state-changing jj command (`new`, `edit`, `rebase`, `describe`, `squash`, `abandon`, `restore`) with
   your shell in another session's working copy.** One agent did, and moved that session's `@` and uncommitted work.
   `cd` into your workspace first, or pass `-R <your dir>`.
5. You may describe your own workspace commit. Never touch bookmarks, rebase another revision, push, `pkill` or
   `killall`.

## 4. Parallel batches: one integrator

When chunks touch the same plugin or shared files, the lead runs a single integrator over the whole batch, after every
chunk reports. Never let each executor merge its own copies of a shared file.

1. Regenerate generated output from its source; never hand-merge a generated file.
2. Keep both sides of a shared file when the sides are independent hunks; resolve only real edits.
3. Check `jj log -r 'conflicts()'` after any rebase or integration commit.

The integrator's own rules — rebuild a refused line, queue only your own line, read the verdict and the gate log, fix
at the cause, keep main green, run the heavy checks on the CI host, stop the processes you started:
[references/standing-integrator.md](references/standing-integrator.md).

### Burst mode: many small slices, cheap executors, one integrator

1. **When.** More than four small, independent slices whose exact files are disjoint, a cheap route for the executors
   and one strong route for the integrator. Not for one file, one decision, or work that needs a design review first.
2. **Manifest.** [burst/manifest.example.json](burst/manifest.example.json): `id`, `title`, `expectedBase`, and per slice
   `{ id, title, touchset, acceptance, precheck }`. Touchsets are exact files; `node --run burst:plan -- --manifest <f>`
   refuses overlap, globs, directories and an empty precheck before an executor starts.
3. **Waves.** The plan prints the waves within the session's live-child cap (12), and `--json` feeds the checked-in
   template [burst/workflow.js](burst/workflow.js): one executor per slice, no wave before the previous reported. Pin the
   template's revision, never a model id.
4. **Hold.** A repo-wide change (rename, respell, generated-file regeneration) rewrites every touched line: do not start
   a burst while one is in flight. `expectedBase` makes `burst:plan` refuse a trunk that moved; replan after it lands.
5. **Executors.** Own workspace on `expectedBase`, `jj describe` first, then `node --run burst:precheck -- --slice <id>`
   (format + `lint:changed` + the selected own tests; receipt under `.notrecode/burst/receipts/`), one commit, `jj new`.
   No push, no queue, no typecheck or knip: those are pooled for the integrator.
6. **Integrator.** Dedupe by slice id and patch id, rebase onto trunk, read every receipt, fix at the cause, run the
   pooled `typecheck:all` + `lint` + knip and the full selected tests on a fleet host, then queue one stack. A slice
   whose receipt is missing or red is held, never landed on trust.
7. **Tally.** `node --run burst:tally -- --tally <rows.json> --ledger <ledger.tsv> --out <file>`: AS-IS / FIX / DROP with
   its reason, and a row reads landed only when the landing ledger says the line was pushed.

Details and the exact refusals: [tooling/burst/README.md](../../../tooling/burst/README.md).

## 5. Landing

The lead runs one checklist per landing, not per commit: [references/landing-checklist.md](references/landing-checklist.md).
Focused tests first; the batch's full set once, before the push. Never push without authorization.

## Fleet lessons

Use [fleet-lead](../../../tooling/fleet-lead/README.md) with owner-supplied host configuration. Check disk as well as session
capacity, isolate failed landing batches, and supervise the fleet loop. Reclaim only confirmed orphaned session work after
a grace period; preserve dirty work for rescue before moving it to another host.

## 6. Audit every ~40 landed commits

A read-only audit by the strongest model over the landed range (`<base>::main@origin`), in its own workspace.

1. Grade sampled commits, name the top defects with `path:line`, and check rule by rule whether the brief was followed.
2. The finding that matters: executors follow a rule when it is named for the module they touch, and do not carry it to
   new code. Repeat the rule in the next brief; do not assume the previous brief taught it.
3. Fix the defects in a separate commit whose title says what class it fixes, with a regression test that can fail.

## 7. Quota

1. Keep the expensive planner lean: plan, do not implement.
2. Watch the month and week budget; when the executor's provider is near empty, switch to the next one before a chunk
   starts, not in the middle.
3. A chunk that cannot finish is handed back with its plan path and what stopped it, never silently abandoned.
4. Model tiers are interchangeable for plan chunks; quality of the plan decides the result.
5. Before calling a subagent provider unavailable, check DSH's `subagent-model-selection-settings.allowedModels` and add
   the route there: "not allowed for this Session" is that gate, not an outage.
6. Spread a batch over accounts: never start every helper on one subscription account. A batch on one account ends
   together when its window empties (it happened); give parallel helpers different accounts or providers up front.
7. **Which route for which helper.** Each subscription is one official CLI login per account profile
   (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, `VIBE_HOME`; plugins/ai-accounts/README.md), and each
   machine holds its own login: never copy a rotating login (Codex `auth.json`) between machines, the refresh race logs
   both out (§4 there). Before a batch, run `list_subagent_models` (no argument: providers and agents; `provider`: its
   models; `provider` + `model`: its efforts) and assign routes so no one account carries more than its share: planner
   and integrator on the strongest route, executors round-robin over the cheap routes of different accounts. On the
   fleet, `node --run fleet -- place --quota-file <file> --route <id>` names the account per session from fresh readings
   ([tooling/fleet-lead](../../../tooling/fleet-lead/README.md#quota-gated-preview)); stale or missing readings are
   "quota unknown", never capacity.
8. **An account at 0 %.** Do not start a chunk on it and do not retry into it. Send the next chunk (and the stopped
   one, with its plan path and what is done) to the fallback route: the same tier on another account of the same
   provider, then the same tier on another provider (`list_subagent_models` shows what this session may start). Note
   the reset time (`resetAt`) and move the route back after it, not before. A helper that stopped mid-chunk on quota is
   resumed with `send_message`, never restarted from scratch.

## 8. Lander refusals (2026-12-04/05: 13 landings, 9 refusals)

1. Read the verdict first: since 2026-12-06 evening the lander has a 3-minute budget (plans/09): the selected unit files
   plus the tree guards, the static checks through the result cache, the bundled-CLI `system` gate, and the time of
   every step in the verdict (`gate 1m45s (install 1 typecheck 37 … tests 95 system 13 s; cache hits …)`). A selection
   the record refuses runs the whole unit project on the Linux CI host and the verdict says why (`FULL on the Linux CI host: … (toolchain
   …)`). A tests refusal says `reds new=N already-red-on-main=M flaky=K; first new: <test>`. Only new reds refuse (each was
   rerun alone first); M is main's debt (§11). Then read the assertion in the gate log
   (`~/fleet/gate-logs/<time>-<line>/tests.log` on the lander) and run that one file on this Mac twice. Passes 2/2 →
   load flake, requeue once. Fails → real, fix it.
2. The lander is macOS; the test hosts are Linux. Font widths, `tar`, `pnpm` on `PATH` and bundle sizes differ: a
   narrow-layout check or a budget that passes on the Linux CI host can fail on the lander. Set size budgets ~100 B above the
   measurement and say which machine measured it.
3. A test that reloads the page waits for the layout save first (`[data-wb-saved="true"]`); a test that needs a
   fresh install starts with no scripted model.
4. Stale generated output (transcripts, indexes, `plans/work/README.md` rows) is the commonest refusal: regenerate
   and re-run the doc tests before queueing.
5. Fix a stack-caused failure in the revision that caused it, unless another workspace builds on that revision:
   then a tip revision.

## 9. Long autonomous runs

1. Save each owner round as a brief file with its images before dispatching; a helper reads the brief, not the chat.
2. Rewriting a goal: keep every standing clause. Dropping "when the queue is empty, keep going" ended one night
   3.5 h early. A goal that should never end at an empty queue says so and completes only when the owner says stop.
3. The session caps live children at 12 (a running workflow's children count) and refuses spawns while this Mac's
   load exceeds 3 per core: kill a helper's local batch run on sight and point it at `node --run test:remote`.
   `node --run check` runs `vitest related`, which can spill into hundreds of files: helpers use single files.
4. Decide the small things yourself (signing-key storage, a self-hosted runner when hosted CI is blocked) and
   report them; ask only what inspection cannot answer.
5. Concurrent ref writers (a branch cleanup) can hold git's `packed-refs.lock`: check every `jj` exit before
   forgetting a workspace, or its unsaved description is lost.
6. Never run `jj op restore`, `jj op undo` or `jj undo` in a repository shared by several workspaces: the op log is
   shared, so it rewinds every agent's work since that operation (2026-12-05: a helper's restore rewound another
   workspace's describe and new). Undo your own change on single revisions instead (`jj abandon`, `jj restore
   --from`, `jj duplicate`, `jj rebase`), and recover a lost revision by id from `jj op log` / `jj evolog`.

## 10. Red main, helper workspaces, landing (2026-12-06)

1. **Known reds.** Before dispatching a batch, the lead copies main's known reds (§11) into the brief. A helper that hits
   one names it and moves on; it never spends its run fixing a red it did not cause.
2. **Red on main is fixed or quarantined the same day** (AGENTS.md). The lead owns it: a fix with a regression test,
   or a `tooling/quarantine/quarantine.json` entry with owner and plans/17 row. A known-reds list older than a day is
   a bug.
3. **Never clean a workspace whose helper may still be resumed.** `jj workspace forget` and removing its directory
   happen only when `list_agents` shows the helper inactive and its result is collected or abandoned on purpose; a
   resumed helper with a deleted workspace loses its uncommitted work and writes into nothing.
4. **Land from change ids, never bookmarks.** Name the revisions by change id in the landing order and the land
   command; bookmarks move under you (editor extensions, other workspaces) and point at the wrong commit.
5. **The relay never moves a landing branch.** The lander relay and its auto-fixer never push to, rebase or add to an
   `l-*` branch; on a refusal they message the lead with the failing assertion and stop. The lead fixes the stack and
   re-queues by change id (plans/09, 2026-12-06).
6. **Read every result when its notice arrives.** A child's or a workflow's completion notice carries its return value:
   read it in that turn and act on it (land, re-dispatch, record), never "later"; a finished workflow's results once sat
   unread for two hours. Every recap lists the unlanded tips (workspace, change id, what blocks each).
7. **A landed commit is never rewritten.** Never pass `--ignore-immutable`; a fix to something on `main@origin` is a new
   revision on top, even a one-line typo.
8. **Mark the plan row in the landing push.** The slice's own plan row and resume line say built (with the change id)
   in the same push that lands it; a row left `open` sends the next helper to build it again.
9. **Helpers never edit size budgets.** A failing budget test is reported with the number it measured; the landing
   script ([tooling/land-line](../../../tooling/land-line/README.md)) sets the web, thin TUI graph, docklayout and SDK
   budgets from the build on the integrated tree, with a `Budget-Raise:` trailer. Generated files (the research index,
   `*.gen.*`, the scene index) and capture stamps (one file per group) are never merged by hand either.
10. **The auto-fixer never pushes to a line it did not create** (rule 5, as built). A refused `l-*` (or `relay-*`, or any branch the fleet
    did not import) gets its fixer on `autofix-<line>`, and the lead is messaged when the fixer starts and when the branch
    appears; the lead lands it or deletes it. `relay-<host>.sh` never relays an `l-*` branch (2026-12-06: three relayed
    fixer pushes moved landing lines under the lead).
11. **Every revision decides its changelog line.** A helper's brief requires a last description line
    `Changelog: <what a user can now do>` or `Changelog: none` on each revision (plans/work/work-hierarchy.md WH29);
    `node --run plans:check` warns about a pending revision without one and land-line prints the count before it
    queues the line. `workstream.changelog` and the `changelog` skill word releases from these lines.

## 11. Known reds

`main-check.sh` (beside `land-remote.sh`) runs the whole unit project on main's tip on the Linux CI host after every push, off the
landing path; it writes main's failing unit test ids to `~/fleet/known-reds.txt` on the lander (copied to
`known-reds.txt` beside `land-queue.log` on the Mac after each batch), refreshes the dependency map the lander selects
from, and messages the lead on a new red with the landings since the last green run. Format:

```
main <sha> <time>
checked *                        # the whole unit project ran on this main (else one `checked <file>` per file run)
red <file> > <describe> > <test>  # one line per test that fails on main
```

1. A landing that pushes starts the file for its new main (header and the reds it still saw); main-check fills in the
   full answer for that main about 15–20 minutes later.
2. A refusal whose failures are not yet checked on that main runs those files once on a clean main worktree and
   appends what it found, so the verdict can say "already red on main" against "new".
3. Readers: the lead's landing script prints its size on a refusal, helpers name a listed red instead of fixing it, and
   `auto-fix.sh` sees only new reds in a verdict. `LAND_STRICT_REDS=1` on the lander makes any red refuse.
4. **Flakes.** The unit and `system` gates rerun a new failure alone once; a pass there lands with `FLAKY` in the verdict
   and a line in `flakes.txt` beside `known-reds.txt` (`<date> <time> line=<branches> <file> > <test>`). Each one is
   fixed or quarantined the same day; a second failure refuses.
5. **Land the line, not a copy.** A fixer's git rebase keeps jj's change-id header, so after an import jj can take the
   fixer's copy for the newest version of the line's commits. Name the tip by commit id and let
   [tooling/land-line](../../../tooling/land-line/README.md) pin it with its own bookmark; never resolve a tip through
   `latest(change_id(…))`. Fixers build on the line's tip pinned by sha and add commits on top, never rewrite it.
6. The list going down is the lead's job (AGENTS.md: a red on main is fixed or quarantined the same day); a line that
   stays on it for a day is a bug.
