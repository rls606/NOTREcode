---
name: work-recap
description: Reports the lead's work status, blockers and ranked remaining core work. Use when asked where work stands or what remains unfinished.
---

# Work recap

Establish the window and time zone; ask when ambiguous. Check main's landing history and verdicts, the lead's tracker, relevant plans and their resume lines, unlanded branches and working copies, and live threads and sessions. Distinguish committed from uncommitted and running from stale; do not infer live state from notes. Check CI for the current main tip. Cross-check contradictions; identify unavailable sources and mark dependent claims unverified. Ask for the tracker path if unknown rather than inventing rows.

## Output

In this order. Keep source evidence for each claim; do not invent missing details. State when a section has no confirmed items.

### TL;DR

Three lines on the most consequential status.

### Done in window

One line per item in product wording. Follow the changelog skill, or embed or link its output.

### In flight

Who, where and current state; include the next wake if known, otherwise say unknown. Include finished children and workflows whose results nobody read yet, and every unlanded tip (which workspace, what blocks it).

### Not finished / blocked

Distinguish unfinished from blocked; give the exact blocker and who can resolve it, or say unknown.

Always list every owner ask older than 24 hours that no work item covers (`notre workstream asks list` shows open asks and their links), in the owner's words: four of 104 asks were forgotten in one week (2026-12-17).

### Remaining core + most important missing

Rank gaps by importance, explain user impact and tie each to a tracker row or golden rule. Separate verified gaps from hypotheses.

Never print, unless the requester explicitly asks for them: commit IDs, jj changes or refs, tracker IDs, test names, file paths, operation IDs, span names, verdict codes, or a quote of a failure line. Keep that evidence for yourself and print it, entire, only when the requester asks for proof.
