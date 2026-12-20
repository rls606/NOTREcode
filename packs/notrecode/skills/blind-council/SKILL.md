---
name: blind-council
description: Ask several models from different providers to review notrecode as if it were an unknown third-party project — a snapshot renamed "Harness X" with every agent file and plan removed, one seat set per question, each seat run through its provider's official CLI, read-only, answers saved verbatim — then verify every claim against main before acting. Use when the owner asks how notrecode looks from outside, wants an unbiased score on a broad question (composability, theming, portability, UI quality…), or a plan needs outside claims rather than our own story.
---

# Blind council

A reviewer who reads our plans repeats our plans. A reviewer who meets the code cold, deciding whether to adopt it,
says what is actually there. So: strip our story, ask one question per run, and check every claim before it changes
anything. `ask-council` is for debating a decision over rounds; this skill is an outside read.

Use it also on a design that will be built into existing code (storage, protocols, concurrency, a new package): give
the seats the design text in the prompt and the code as the snapshot, and repeat per revision. The r76 sync design
reached 8 in three knowledge-only `ask-council` rounds and 5 here, where the seats found a stale-send and a power-loss
defect in the code it would sit on ([ask-council](../ask-council/SKILL.md), which council for which question).

## 1. Write the prompts

One file per question, `p1.txt` … `pN.txt`, each self-contained and with the same frame:

```text
You are reviewing a third-party open-source project, "Harness X" (a self-hosted AI coding-agent harness with CLI, web UI
and TUI), in the current folder, for a team deciding whether to adopt and fork it. Read-only: read and grep only; no
edits, builds or tests, and do not ask to run any: the team verifies. Read README.md, PRINCIPLES.md and VISION.md, then
verify in the code. Be blunt, cite file paths, max 700 words, score /10 with confidence, end with the 5 most valuable
changes (files they touch).
Focus ONLY on: <one question, in the owner's words, without our answer>.
```

1. One question per prompt. A seat given six questions answers the first two well.
2. Never name notrecode's plans, decisions or the answer you expect (round 1 of `ask-rephrased`).
3. Say what the snapshot removed (no `plans/`, no artefacts or images) if a seat could mistake it for a gap.

## 2. Snapshot and run

Run from any shell, outside the repository. The snapshot lives in an unrelated folder named `Harness X`, so no seat
picks up `AGENTS.md`, skills, plans or VCS history. Seats of one question run in parallel; questions run one after the
other (the owner's Mac stays usable). A seat that printed nothing or only a preamble (under 1 500 bytes) is retried once;
a second failure is recorded as failed, never read as agreement.

```bash
#!/usr/bin/env bash
# blind-council.sh <repo> <out-dir> <prompts-dir>: snapshot <repo> as "Harness X", run every p*.txt through three seats.
set -euo pipefail
repo=${1:?repository path}
out=${2:?output directory, outside any repository}
prompts=${3:?directory holding p1.txt…}
snap="$out/Harness X"
mkdir -p "$snap"
rsync -a --delete \
  --exclude node_modules --exclude .jj --exclude .git --exclude artifacts \
  --exclude '*.png' --exclude '*.jpg' --exclude '*.jpeg' --exclude '*.webp' --exclude '*.gif' --exclude '*.mp4' \
  --exclude .agents --exclude .claude --exclude .codex --exclude plans \
  "$repo/" "$snap/"
find "$snap" \( -name AGENTS.md -o -name CLAUDE.md \) -type f -delete
rm -rf "${snap:?}/.agents" "${snap:?}/plans"
council_home() { # council_home <model>: the CODEX_HOME of a signed-in account with quota whose catalog lists <model>, label council first
  notre accounts list --json | jq -r --arg home "$HOME/.codex" '[.[] | select(.account.kind == "codex" and .account.enabled and .account.host == "local" and .auth.state == "authenticated" and .account.profileDir != $home and (.quota.exhausted | not))] | sort_by((.account.labels | index("council") | not), -(.quota.remainingPercent // -1)) | .[] | "\(.account.id)\t\(.account.profileDir)"' |
    while IFS=$'\t' read -r id dir; do
      if notre accounts models --account "$id" --json | jq -e --arg model "$1" 'any(.[]; .id == $model)' > /dev/null; then echo "$dir"; break; fi
    done
}
CODEX_HOME=$(council_home gpt-6.2-sol)
seats="opus flash"
if [ -n "$CODEX_HOME" ]; then
  export CODEX_HOME
  seats="sol opus flash"
else
  echo "sol seat not run: no signed-in account with quota lists gpt-6.2-sol (notre accounts list)" >&2
fi

seat() { # seat <name> <prompt> <answer>
  case $1 in
    sol) codex exec --skip-git-repo-check -s read-only -m gpt-6.2-sol "$(cat "$2")" ;;
    opus) claude -p --model claude-opus-5-5 --allowedTools "Read,Grep,Glob" < "$2" ;;
    flash) opencode run -m opencode/deepseek-v4.1-flash-free "$(cat "$2")" ;;
  esac > "$3" 2>&1 || true
}

cd "$snap"
for prompt in "$prompts"/p*.txt; do
  q=$(basename "$prompt" .txt); q=q${q#p}
  for name in $seats; do seat "$name" "$prompt" "$out/$q-$name.out" & done
  wait
  for name in $seats; do
    answer="$out/$q-$name.out"
    if [ "$(wc -c < "$answer")" -lt 1500 ]; then seat "$name" "$prompt" "$answer"; fi
  done
done
```

1. Opus reads its prompt from stdin, never as an argument; `--allowedTools "Read,Grep,Glob"` keeps it read-only.
2. Sol runs under the CODEX_HOME of an enabled, signed-in NOTREcode account with quota left whose catalog lists its
   model: an account labelled `council` first, then the one with the most quota. Never `~/.codex`: a bare `codex exec`
   spends whoever is signed in there and NOTREcode records none of it. With no such account, Opus and Flash still run
   and the missing seat is recorded as failed.
3. Sol runs with `-s read-only`; the Flash command above passes no sandbox flag, so its prompt's "read-only" is the
   only guard: run it on the snapshot, never on a workspace.
4. Model ids change: check `codex`/`claude`/`opencode` for the newest Sol, Opus and Flash before a run and edit the
   three lines.
5. Answers stay verbatim in `$out`. Remove the snapshot when the verification is done (golden rule 13).

## 3. Verify before acting

1. Strip the snapshot's absolute paths from quoted links.
2. For every claim, check main and give a verdict with `file:line`: ✓ confirmed, ✗ wrong (say why: often a snapshot
   artefact such as "`plans/` missing" or "screenshots absent"), ⚠ not traced. Record main's numbers, not the seat's.
3. Fold confirmed claims into the matching `plans/*.md` as a claims table, decisions and failing-first slices; never
   promote a seat's proposal past `PREFERRED` without the owner.
4. Write `research/blind-council-<date>.md` (indexed): question × seat scores with confidence, failed seats,
   what verification confirmed and discarded, where each question was folded.

## Red flags

1. A prompt that mentions notrecode, a plan or the answer you hope for.
2. Acting on a claim nobody checked on main.
3. An empty or preamble-only answer counted as a score.
4. Running seats in the live workspace instead of the snapshot: `codex exec` inside a checkout reads the repository and
   named the product in three Discover rounds.
