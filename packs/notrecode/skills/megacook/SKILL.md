---
name: megacook
description: One-shot chain for an open product, UX, design or default-value decision nobody has made yet — run ask-rephrased (neutral need, outside ideas), then replicate-best (study and copy the best software for it), then validate the result with a council (ask-council for a decision or diff, blind-council for a design built into existing code or an outside read). Use when the owner says "megacook", "cook it", or delegates a decision with "ask/rephrase/council it, idc".
---

# Megacook

Three skills, always in this order. Each step loads the real skill and follows it; this file only chains them and
says what passes between steps. A project that ships its own copy of a step (for example `.agents/skills/` in the
repository) wins over any shared one.

## 1. `ask-rephrased`: the need, not our version

1. Look at the current state yourself, then write the neutral description (who, what they need, constraints, pain).
   Never our names, screenshots, code or paths.
2. Round 1 to fresh agents (two providers at least): which 2–4 products solved it best, what to copy, what to skip.
3. Record every round-1 answer verbatim before round 2 shows our default.
4. Output for step 2: the reference products, ranked, with what each answer said to copy.

## 2. `replicate-best`: study, then copy

1. Start from step 1's references (add any the research finds better). Real sources, cited URLs, recall marked.
2. Write the research note the project expects (element → best product → today → copy, adapt or skip).
3. Build the replica first, adapt only where project rules force it, compare side by side at desktop and phone width
   with realistic data until the remaining gaps are deliberate.
4. Not a UI? Replicate the reference flow, command or API shape the same way; skip the screenshots.

## 3. Council: validate

Pick one, by the question:

| Result of step 2                                                       | Council                                       |
| ---------------------------------------------------------------------- | --------------------------------------------- |
| A new or redesigned screen                                             | `replicate-best` visual council (median ≥ 8)  |
| A decision, plan or diff                                               | `ask-council`, seats with read access         |
| A design that sits on storage, protocols, concurrency or existing code | `blind-council` on a snapshot plus the design |

1. Fix what you already know is wrong and run the narrow checks first: the council reviews the current state.
2. At least two providers, answers saved verbatim with the project's checker (`council:check` when it exists).
3. At most three rounds under the bar, or as soon as asks reverse: stop and hand the owner both options.

## Where the material goes

Prompts, answers, captures and round folders are recoverable artifacts: keep them in the repository's ignored
`.tmp/megacook/<YYYY-MM-DD>/`, never in `/tmp`. Seats still run from an empty folder outside the repository, so
they cannot read our version. Only the decision lands, where the project records decisions.

## Report

1. The neutral description (one paragraph) and the references chosen, with who proposed each.
2. What was copied, adapted and skipped, and the research note path.
3. The council: seats, score per round, findings acted on, findings declined with reason.
4. The verdict, stated so the owner can veto it in one line.
