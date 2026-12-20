---
name: ask-rephrased
description: Get outside ideas on something of ours that is weak — a screen, a flow, a command, an API, a workflow, a plan — without anchoring the helpers on our version. Rewrite it as a neutral product description of the need and the constraints, ask one or more agents (and the other lead, if there is one) how good software usually solves it and which products to replicate or adapt, then fold the answers in. Use with replicate-best before a redesign, when a choice is open, or when the owner says "validate", "debate", "ask for ideas" or "get an opinion".
---

# Ask, rephrased

A reviewer shown "our X" improves X a little. A reviewer shown the need proposes what the best software does.
So never show our version; describe the need.

## 1. Look at the current state yourself

This skill is the asker's job: when the owner says "this sucks, improve it", you do the rephrasing, he does not.

1. Open the thing as it is today: a screenshot at 1280 and 390 of the screen, or a run of the command or flow,
   with realistic data. Read the owner's complaint next to it.
2. Write down for yourself what it shows, what a person does with it, and what goes wrong. This stays private:
   it feeds the description below, it is never sent.

## 2. Write the neutral description

From that, a short product description, as if for a product that does not exist yet:

1. Who the person is and what they are trying to get done, in their words.
2. What data or capabilities exist, and the constraints that matter (phone and desktop, keyboard, offline, what
   must stay a person's decision, performance, cost).
3. What goes wrong today, stated as user pain ("they can't tell which of eight copies has unfinished work"),
   never as our screen's flaws.
4. Never include our names, labels, screenshots, code, file paths or "our/the current" anything.

## 3. Ask

1. Questions, numbered:
   1. Which 2–4 products solve this, or something close enough to adapt, with the best UX? Why those?
   2. What exactly to copy from each, and what to skip.
   3. The usual way to make this kind of thing good, step by step.
   4. One idea we would not think of.
2. Never state your default in round 1: it anchors the answer. Exception: a yes/no validation of something
   already decided (by the owner) may name it, labeled as decided. Batch several questions per round.
3. Send it to:
   1. one or more fresh agents with no repository context (different models give different references);
   2. the other lead, if there is one (`dshx_comm_send`, `intent: request`, one correlation id per topic), to
      validate or debate.
4. Keep working on whatever the answers do not block. For a structured multi-model debate use `ask-council`.

## 4. Round 2: show your default

1. First record each round-1 answer as it came (research doc or plan), so the critique can't rewrite it.
2. Then send your default and ask: "what would you change in this default, and what in your own answer do you
   now drop?" Both sides move explicitly.

## 5. Use the answers

1. Merge them with your own research table (element → best product → copy, adapt or skip).
2. Record the decision, who agreed and who disagreed, in the research doc or the plan.
3. The owner's word wins over any lead's or agent's. If answers conflict and he is reachable, ask him with both
   options and their references.

## Without subagents

When no subagent can start, ask fresh models through their official CLIs from bash, with the same commands as
[ask-council](../ask-council/SKILL.md#without-subagents-seats-through-the-official-clis) (Sol through `codex exec -s
read-only`, Opus through `claude -p` with the prompt on stdin, Flash through `opencode run`). The prompt starts with
"Answer from knowledge only; do not run commands or edit files.", carries only the neutral description, and runs from a
folder outside the repository so no seat reads our version. Save each answer verbatim before round 2 in the
repository's ignored `.tmp/<topic>/<date>/`, never in `/tmp`: only the decision lands, as a `plans/` row or in the
owning README.
