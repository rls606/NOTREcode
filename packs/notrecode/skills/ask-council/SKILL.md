---
name: ask-council
description: Convene a council of models from different providers as parallel read-only subagents to review, validate or debate anything — code, a design, a plan, a product decision — and merge their findings over rounds until the core seats are satisfied. Default seats Claude Opus 5.5 (medium), GPT 6.3 Astra (medium) and DeepSeek 4.1 Flash (high); a visual or design council adds a second Flash account and always keeps one Opus seat. Use when the owner says "council", asks for several opinions, or a decision is costly to get wrong. Adapted from tbrowang's council skill (gist e412dc9f17766c135706e2d19f3cc797).
---

# Ask the council

## Which council for which question

| Question                                                                  | Council                                                                                   |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Which option, which product to copy, before anything is built             | `ask-rephrased` round 1, then this skill on our default; read the findings, not the score |
| A new or redesigned screen, before it lands                               | [replicate-best](../replicate-best/SKILL.md) §5 visual council                            |
| A design that touches storage, protocols, concurrency or existing modules | [blind-council](../blind-council/SKILL.md) on the snapshot plus the design, per revision  |
| How notrecode compares from outside                                       | [blind-council](../blind-council/SKILL.md), one question per run                          |
| A diff or a plan already written                                          | this skill, seats with read access to the diff                                            |
| A small, reversible choice                                                | none: decide and record it                                                                |

A knowledge-only council grades the story it is told: the r76 sync design reached 8 from every seat in three rounds
while blind seats reading the code scored it 5 and found defects the design text hid.

## Before convening

1. Fix what you already know is wrong and run the relevant checks: the council reviews the current state.
2. For a design or product question, write the neutral description first (`ask-rephrased`): the council judges the
   need and the options, not our existing version, unless the task is to review that version.

## Seats

| Seat           | Route (find it at run time)                           | Effort |
| -------------- | ----------------------------------------------------- | ------ |
| Claude Opus    | the Claude account with quota, latest `claude-opus-*` | medium |
| GPT Astra      | any account whose catalog lists `gpt-*-astra`         | medium |
| DeepSeek Flash | an OpenCode Go account, latest `deepseek-*-flash`     | high   |

Always use Astra at medium effort for the GPT seat (owner, 2026-12-12).

A visual or design council seats four by default (owner, 2026-12-08): Claude Opus 5.5, DeepSeek Flash on two accounts
(your two OpenCode Go accounts, then the next one) and GPT Astra. It always keeps at least one Opus seat, and every round hands each seat the reference
images themselves — a link is not a reference, and a round where a seat saw no image is invalid
([replicate-best §5](../replicate-best/SKILL.md#5-visual-council-before-landing)).

The owner may name other seats or efforts; his choice wins.

1. Never hard-code ids: `list_subagent_models` with no arguments for providers, then with `provider` for the newest
   matching model, then with `provider` and `model` to confirm the effort. If an effort is missing, take the
   nearest one below and say so.
2. An account labelled `council` is kept for councils: child routing never leases it, and a council seat tries it
   first. A seat falls back to any other signed-in account with quota whose catalog lists the seat's model.
3. A seat with no such account is reported, not substituted by another provider. Opus and Flash are enough to run the
   round (owner, 2026-12-20); with fewer than those two, ask the owner before continuing.

## Running a round

1. Start all seats in one message, one `subagent` call each with `provider`, `model` and `reasoning_effort`. Each
   prompt is self-contained: the question, the material (paths, diff, revision, or the neutral description), the
   checks already run.
2. Read-only: no file edits, no formatters or generators, no VCS changes.
3. Ask for: findings ranked by severity (with `file:line` for code), the options they prefer and why, references
   to software that solved it, and a score out of 10.
4. Don't wait idle. Check each finding against the material as it arrives; decide what to act on while the rest
   are still answering. Don't edit what a seat is still reviewing.

## Rounds

1. One full pass is one round. Act on the findings you agree with, then start a fresh round.
2. Continue until every seat is satisfied or the disagreement is understood and recorded.
3. Keep scope: decline out-of-scope requests, record them as follow-ups.
4. A decision round's score measures how much of the seats' own advice was folded in (round 2 "our default" scores 7
   from almost every seat, round 3 "folded" 8): the findings and references are the result, never the number alone.
5. Before reading a median, save each seat's answer in a round folder with a `round.json` manifest and run
   `node --run council:check -- <folder>/round.json`: it refuses an empty or preamble answer, a single provider, and
   for a visual round a seat with no picture, a link instead of a picture, or no Opus seat.
6. Round folders, prompts, answers and pictures live in the repository's ignored `.tmp/<topic>/<date>/`, never in
   `/tmp` (`council:check` refuses a round there): they are what the next round re-reads. Seats run from an empty
   folder outside the repository. Only the decision lands, as a `plans/` row or in the owning README; `docs/research`
   is refused.
7. Before paying for a council, run `node --run council:check -- recall <words…>`: an earlier council may have answered.
   After the round, list its `findings` (`id`, `text`, the `seats` that raised it, `fate`) in `round.json` and keep it with
   `council:check -- record <council> <folder>`, which copies it under the private home (`~/.notrecode/councils`), refused
   rounds included. When a finding lands or is dropped, `resolve <council> <finding> <fate> [revision]`. `stats` counts
   each seat's rounds, failures, round-1 median and unique findings; rank seats only past ~30 resolved findings each.

## Seat biases

1. Opus is the strict seat (6–7.5 typical on screens) and scores the chrome around the change; ask it for an
   "outside this change" list scored apart.
2. Flash swings the most (8.5 → 7 → 6 on an unchanged pair) and scores a text description as if it were the screen:
   it counts only when `flash-seat.sh --image` wrote its `.saw` file, four pictures at most per call.
3. GPT Sol is lenient and flat, sticky at 8: an 8 from it moves less than any other seat's number. In a checkout it is
   never blind; run it from outside the repository.
4. Decision rounds converge by construction: round 2 on our default scores about 7, round 3 with the seats' advice
   folded in about 8 from every seat. The number measures how much of their own advice was taken; use the findings and
   the references.

## Rounds that did not count

Each of these lost whole rounds; `node --run council:check` refuses most of them before the median is taken.

1. A seat never saw the pictures: a text description or a script that sent no images.
2. The prompt was eaten by the image flags (`codex exec -i` before the prompt).
3. A stale or broken capture: a moved working copy, a PNG barely changed, a page not yet painted, a font that never
   loaded, the scene viewer's own chrome in the frame.
4. A weak reference (tutorial screenshots, recall with no capture) flatters our side; a reference at another device
   pixel ratio makes ours read small.
5. An empty or preamble-only answer read as agreement.
6. One provider sitting as a council (two accounts of the same model).
7. Asks that reverse after three or four rounds: stop and decide.

## Report

```markdown
## Council

Rounds: 2

| Seat           | Round 1 | Round 2 |
| -------------- | ------- | ------- |
| Claude Opus    | 7/10    | 9/10    |
| GPT Astra      | 6/10    | 9/10    |
| DeepSeek Flash | 8/10    | 9/10    |
```

Then the useful findings, the disagreements between seats, what was changed and the next steps. A seat that gave no
score reads `no score`; never invent one. Record the decision in the plan or research doc it belongs to.

## Without subagents: seats through the official CLIs

When subagents are unavailable (no slot left, a depth limit, a provider not allowed for the session), run the seats
yourself from bash instead of waiting. Same seats, read-only, prompt saved to a file first, answers saved verbatim:

```bash
council_home() { # council_home <model>: the CODEX_HOME of a signed-in account with quota whose catalog lists <model>, label council first
  notre accounts list --json | jq -r --arg home "$HOME/.codex" '[.[] | select(.account.kind == "codex" and .account.enabled and .account.host == "local" and .auth.state == "authenticated" and .account.profileDir != $home and (.quota.exhausted | not))] | sort_by((.account.labels | index("council") | not), -(.quota.remainingPercent // -1)) | .[] | "\(.account.id)\t\(.account.profileDir)"' |
    while IFS=$'\t' read -r id dir; do
      if notre accounts models --account "$id" --json | jq -e --arg model "$1" 'any(.[]; .id == $model)' > /dev/null; then echo "$dir"; break; fi
    done
}
CODEX_HOME=$(council_home gpt-6.3-astra)
if [ -n "$CODEX_HOME" ]; then
  export CODEX_HOME
  codex exec --skip-git-repo-check -s read-only -m gpt-6.3-astra -c model_reasoning_effort=medium "$(cat prompt.txt)" > astra.out 2>&1 &
else
  echo "astra seat not run: no signed-in account with quota lists gpt-6.3-astra (notre accounts list)" > astra.out
fi
claude -p --model claude-opus-5-5 --allowedTools "Read,Grep,Glob" < prompt.txt > opus.out 2>&1 &
opencode run -m opencode/deepseek-v4.1-flash-free "$(cat prompt.txt)" > flash.out 2>&1 &
wait
```

1. Codex runs only under the CODEX_HOME of an enabled, signed-in NOTREcode account with quota left whose catalog lists
   the seat's model: an account labelled `council` first, then the one with the most quota. Never `~/.codex`: a bare
   `codex exec` spends whoever is signed in there, and NOTREcode records none of it. No such account: Opus and Flash
   still run and `astra.out` names the missing seat.
2. Opus reads the prompt from stdin, never as an argument.
3. Start the prompt with "Read-only: read and grep only; no edits, builds or tests." (or "Answer from knowledge only; do
   not run commands or edit files." when the seat needs no code), and keep the asked answer short (≤ 350 words).
4. Check the newest model ids before a run (`codex debug models`); the ones above are 2026-12-12's. `gpt-6.3-astra`
   needs Codex CLI 0.177 or newer.
5. An empty or preamble-only answer is a failed seat: retry once, then report it as failed. For an outside read of the
   whole repository, use [blind-council](../blind-council/SKILL.md), which snapshots it first.

## Lessons

One line per lesson: the rule, why it exists, the day it landed and the thread that taught it. The `tooling/agents-md`
lessons check enforces that shape; a rule a check now enforces is deleted, and the check that replaced it is named in
the commit that removed the entry.

- **Re-check a seat's claim on main before folding it in.** Why: a seat answer is untrusted text, and two of the nine round-2 claims were judgement calls on scope, not code, so only a `path:line` settles the rest. [2026-12-08 | thread r99-lessons]
- **Ask a blind seat for the falsifier, not only the shape.** Why: both round-2 blind seats scored the design 6/10 with one sentence — the shape is sound, the first slice tests neither load-bearing assumption. [2026-12-08 | thread r99-lessons]
- **Give the seats the baseline number.** Why: without the measured starting count, "the corrections fall" cannot be told apart from a signal that never fired. [2026-12-08 | thread r99-lessons]
