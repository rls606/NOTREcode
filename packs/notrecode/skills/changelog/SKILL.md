---
name: changelog
description: Writes a product changelog of landed work in plain language, grouped by area. Use when asked what changed for users in a window.
---

# Changelog

A recap is changelog copy, not an engineering report. It answers one question for someone who uses the product: what
can I do now, or do better, that I could not before? Everything else in this file is evidence gathering — the
evidence stays out of the text unless the requester asks for it.

## Gather before writing

1. Establish the window: start, end and time zone; ask when a time is ambiguous. Read main's history
   (`jj log -r '::main@origin'`) and filter it by committer timestamp. Do not equate a commit with a landing.
2. Cross-check landing verdicts and relevant changes against main. A commit alone is not proof of landing.
3. Start from the decisions made at landing: `notre workstream changelog --from <older tip> --to main@origin --json`
   (the `workstream` plugin, on by default since 2026-12-08). Each landed revision
   says `Changelog: <sentence>` or `Changelog: none` (plans/work/work-hierarchy.md WH29). Lines with `source: trailer`
   are the author's sentences: group them by area and polish the wording, but never add a claim they do not make and
   never revive a `none`. Lines with `source: subject` are the fallback for a `feat`/`fix`/`perf` revision that decided
   nothing, and `missing` lists every revision that decided nothing: read those subjects yourself and keep only what a
   user would notice.

Cross-check contradictory sources and keep the conflict visible instead of picking a side. If a source is
unavailable, say which claims it would have covered and mark them unverified.

## Keep the evidence, leave it out of the text

For every line you write, keep one private evidence line naming its source: the commit, the verdict and its first
failure line, the thread and host, the plan section, the check that passed. Print that list only when the requester
asks for proof, and then print it entire, as an appendix under `### Evidence`, rather than sprinkling it through the
prose. A line you cannot trace does not go in.

## Output

Under about 60 lines, in this order. Write in the product's own voice: what a person using it sees, names, clicks or
reads. Group by area, and use only the areas that have something in them — CLI, web, TUI, agents, fleet, plugins, runs
and automation, and so on for this product. One line per change. Prefer the user-facing consequence over the
mechanism: "a refusal now names the command that fixes it", not "the error carries a hint field".

Never print, unless the requester explicitly asks for them: commit IDs, jj changes or refs, tracker IDs, test names,
file paths, operation IDs, span names, verdict codes, or a quote of a stack trace or failure line.

### What changed

One short paragraph saying what this window amounts to for a user, then the areas as `####` sub-sections. Each line is
a change, not a task: what someone can now do, see, or stop worrying about. Past tense, no bullet longer than two
lines. A fix belongs here stated as the behavior that now holds, not as the bug that was there. Mark anything you could
not confirm with `(unverified)`.

### Technical notes

At most four lines, and only for internal changes a maintainer would be wrong to miss: a contract or storage change, a
format or config migration, a budget moved, a plugin API break, an operation renamed. Plain sentences; keep the IDs
and paths out here too. Say "none this window" when there is nothing at this level.

If a section has nothing confirmed, write one line saying so rather than dropping it.

## Releases

A changelog for a CLI release (`cli-vX.Y.Z`, cadence in plans/09-decisions.md: about a week of user-visible changes, CI green at the tagged commit) uses this same format as the release notes, windowed from the previous tag.
