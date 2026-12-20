# Report format

One file per session: `.tmp/qa-<surface>-<date>.md`. `.tmp/` is gitignored, so the report stays machine-local — cite it
by path from the skill, never as a link.

## Shape

```md
# QA report — <surface>, <host> (<session name>)

Date, build under test (`main@origin` short sha + how it was built), scratch home and port, how the surface was driven,
and one line of isolation proof: `~/.notrecode` untouched, the 7340 server not contacted.

## Blockers / ## Major / ## Minor

| #   | Step | What happened (verbatim, trimmed) | What a user expects | Severity | Status |
| --- | ---- | --------------------------------- | ------------------- | -------- | ------ |
```

1. **One row per finding.** The step is the exact sequence (`notre plugins enable hello`), not the feature name.
2. **Verbatim, trimmed.** Copy the output, cut the middle, keep the line that carries the symptom and its exit code.
   Never paraphrase an error: the wording is the finding. A screenshot name goes in the same row when one exists.
3. **Expectation is one sentence, from the user.** "Disable then enable works", "the first message answers". Not
   "implementation should return..." — that is the fix, which comes later.
4. **Severity**: `blocker` = the documented task cannot be done; `high` = done only with an undocumented workaround, or
   with silently wrong data; `medium` = costs time or misleads; `low` = polish. Rank worst first and say what you would
   downgrade if the list gets long.
5. **Status**: `open`, or `fixed — <change id>` once a failing-first test exists. Cite the change id, not just the file.

Three sections that make the report worth more than its bug list:

- **Checked and NOT a problem**: what you verified while suspecting it, with the measurement. It stops the next session
  re-filing it (the mermaid render, the WebMCP strip overlap, dark-mode contrast).
- **What worked (do not regress)**: the flows you drove end to end, with numbers (round trips, boot times).
- **Open question I could not settle**: the one thing your evidence cannot decide, phrased as the check that would.

## Evidence

1. Screenshots beside the report in `qa-<surface>-shots/`, named `NN-state-name.png` after the state. Capture the settled
   page, and note the one that shows the transient (a blank panel) as transient.
2. Frame captures from `tmux capture-pane -p` go in the report body as fenced blocks, ANSI stripped — a transparent
   overlay only proves itself as text.
3. Timings: a table (command, wall, peak RSS), three runs, hardware named. Never a single run.
4. Separate what you proved from what you inferred. A root cause you traced into source is labelled "as far as I could
   trace it" until a test reproduces it.

## Fixes section

End the report with the fixes landed during the session:

| Finding | Change id | Commit | What changed |
| ------- | --------- | ------ | ------------ |

Each names its failing-first test file, and the gates you ran on the fixed workspace. Findings you did not fix stay in
the ranked table with `open`, plus who owns them if you handed them to an executor — a report that reads as fully fixed
when half was deferred is worse than an honest half.
