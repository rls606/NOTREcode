#!/usr/bin/env bash
# land-git.sh <branch>... — runs ON A FLEET LANDER (git, no jj; macOS or Linux). Stages fleet branches onto main in one
# batch: cherry-pick each branch's own commits (origin/main..origin/<b>) onto a staging worktree at origin/main, skip a
# branch that conflicts, gate the stack once, then leave the verified commit in this clone as branch `_lander` and print
# `LANDED <token> <sha>`. The queue host fetches that sha over ssh and pushes main fast-forward only: a lander never
# pushes main, so a sleeping or stale lander has nothing to push with. Prints exactly one VERDICT line per branch (the
# Mac's auto-fix reads them).
# A refusal also carries `repro=<sha> <command>`: the staged commit, and the exact command that reproduces the red step in
# a checkout of it (it installs first). The gate record keeps that command as `repro{sha,run}` and the failing log's last
# 40 lines as `tail`, so a helper fixes a refusal without an ssh roundtrip to read the log (2026-12-08,
# tooling/land-queue/README.md).
# A Linux lander cannot check the macOS-only TUI frames (the caffeinate snapshots under apps/tui/test/__screens__): its
# verdicts carry `frames=mac-only`, one word, so a Mac session knows the refresh is still owed.
set -uo pipefail
# Every path comes from the host's lander.conf (written by tooling/land-queue/setup-lander.sh), named by LANDER_CONFIG:
# the queue passes it on every run. Nothing is derived from a home directory; a missing file or key is a host failure
# that names the fix, never a guess. LAND_W / LAND_G still override the worktree and gate folder (gate replay, stubs).
LANDER_KEYS="LANDER_CLONE LANDER_WT LANDER_MAIN_WT LANDER_GATES LANDER_GATE_LOGS LANDER_TEST_MAP LANDER_KNOWN_REDS LANDER_FLAKES LANDER_GATES_FILE LANDER_SHARD_HOSTS"
config_error() { # config_error <why> <branch>...: one HOST_FAILED verdict per line, so the queue requeues them elsewhere
  local why=$1; shift
  echo "land-git: $why" >&2
  for b in "$@"; do echo "VERDICT agent-imp-$b HOST_FAILED missing-config: $why"; done
}
CONFIG_WHY=""
if [ -z "${LANDER_CONFIG:-}" ]; then CONFIG_WHY="LANDER_CONFIG is not set: write this host's lander.conf with tooling/land-queue/setup-lander.sh and pass LANDER_CONFIG=<path>"
elif [ ! -f "$LANDER_CONFIG" ]; then CONFIG_WHY="$LANDER_CONFIG does not exist: write it with tooling/land-queue/setup-lander.sh"
else
  . "$LANDER_CONFIG"
  for k in $LANDER_KEYS; do [ -n "${!k:-}" ] || { CONFIG_WHY="$LANDER_CONFIG has no $k: rerun tooling/land-queue/setup-lander.sh"; break; }; done
fi
if [ -n "$CONFIG_WHY" ]; then config_error "$CONFIG_WHY" "$@"; return 78 2>/dev/null || exit 78; fi
# Retried landings reuse signed gate results from the R2 result cache (2026-12-04); no LANDER_CACHE_ENV = no cache.
[ -n "${LANDER_CACHE_ENV:-}" ] && [ -f "$LANDER_CACHE_ENV" ] && set -a && . "$LANDER_CACHE_ENV" && set +a
[ -n "${LANDER_PATH:-}" ] && export PATH=$LANDER_PATH:$PATH
# A lander that shards nothing (the queue host as last resort): LANDER_NO_SHARD=1 runs every unit file here, on at most
# LANDER_MAX_WORKERS workers (4). The variables LAND_NO_SHARD / LAND_MAX_WORKERS override them.
NO_SHARD=${LAND_NO_SHARD:-${LANDER_NO_SHARD:-0}}; MAX_WORKERS=${LAND_MAX_WORKERS:-${LANDER_MAX_WORKERS:-4}}
# load_cap: a host whose load1 is over LANDER_LOAD_LIMIT (16) when a gate starts runs its unit workers, here and in its
# own shard, at LANDER_MAX_WORKERS_UNDER_LOAD (2026-12-07: m1 ran 4 workers at load 22-33 and 8 of 39 failures were
# 10 s timeouts). Unset key = no cap. LOADNOTE says so in the verdict.
LOADNOTE=""
load_cap() {
  local limit=${LANDER_LOAD_LIMIT:-16} cap=${LANDER_MAX_WORKERS_UNDER_LOAD:-} load
  [ -n "$cap" ] || return 0
  load=$( (sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}') || cut -d' ' -f1 /proc/loadavg)
  awk -v l="${load:-0}" -v m="$limit" 'BEGIN { exit !(l > m) }' || return 0
  [ "$cap" -lt "$MAX_WORKERS" ] && MAX_WORKERS=$cap
  export SHARD_LOCAL_MAX_WORKERS=$cap
  LOADNOTE="; load $load over $limit: $cap unit workers here"
}
# One persistent Vitest transform cache per host (shard-unit.sh passes --fsModuleCachePath); unset = off.
[ -n "${LANDER_VITEST_CACHE_DIR:-}" ] && export LAND_VITEST_CACHE_DIR=$LANDER_VITEST_CACHE_DIR
# The shard and rerun helpers read the same config; these name their keys explicitly for any helper version.
export LANDER_CONFIG SHARD_HOSTS_FILE=$LANDER_SHARD_HOSTS SHARD_DURATIONS=$LANDER_TEST_MAP/results.json
[ -n "${LANDER_SHARD_REMOTE_ROOT:-}" ] && export SHARD_REMOTE_ROOT=$LANDER_SHARD_REMOTE_ROOT
[ -n "${LANDER_SHARD_REMOTE_PATH:-}" ] && export SHARD_REMOTE_PATH=$LANDER_SHARD_REMOTE_PATH
[ -n "${LANDER_SHARD_REMOTE_TMP:-}" ] && export SHARD_REMOTE_TMP=$LANDER_SHARD_REMOTE_TMP
# A local run's scratch space: on a host whose /tmp is a tmpfs under fleet's own free-disk floor (cachyos: 7.8 GB against
# fleet.minFreeDiskMb's 8 GB) every local vitest run fails the fleet placement tests, and a gate that fills /tmp cannot
# write its reruns or its leak check (2026-12-08: 30 reds on main that pass on the gate volume, two refused lines).
# LANDER_LOCAL_TMP names a directory on that volume; unset keeps the host's own temp root.
[ -n "${LANDER_LOCAL_TMP:-}" ] && { mkdir -p "$LANDER_LOCAL_TMP" && export TMPDIR=$LANDER_LOCAL_TMP; }
command -v timeout >/dev/null || timeout() { shift; "$@"; }  # macOS hosts ship no coreutils timeout
R=$LANDER_CLONE; W=${LAND_W:-$LANDER_WT}; G=${LAND_G:-$LANDER_GATES}
# helper <name> <tree dir>: a fleet helper deployed beside this script, else the gated tree's copy.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
helper() { if [ -f "$HERE/$1" ]; then echo "$HERE/$1"; else echo "$W/$2/$1"; fi; }
BASE=${LAND_BASE:-origin/main}  # what test-select reads the stack against; a replay of a landed line names its parent
# 2026-12-06 (previous version: land-git.sh.bak-known-reds): the tests gate runs the WHOLE unit project. It used to run
# a fixed list plus the test files the branch changed, so a test that reads the tree instead of importing it
# (plugins/ui-kit/test/coverage.test.ts, apps/web/test/styles.test.ts) went red on main while every landing passed.
# A failure already red on main does not refuse a landing (LAND_STRICT_REDS=1 makes it refuse); a new one does, after
# one rerun alone (a load flake passes alone, and is written to flakes.txt). The bundled CLI (AGENTS.md toolchain rule
# 10) is the `system` gate, triaged the same way (2026-12-06 evening; previous version: land-git.sh.bak-system-triage).
SYSTEM_ALWAYS="apps/cli/test/bundle-pty.system.test.ts apps/cli/test/bundle-smoke.system.test.ts"
# Known reds: failing unit test ids at main's tip, so a refusal says "already red on main" or "new". Line 1 is
# `main <sha> <time>`, then `checked <file>` (run on that main; `checked *`: the whole unit project ran on it) and
# `red <file> > <test>`. land-remote.sh copies it to the Mac as notrecode-threads/known-reds.txt.
KR=$LANDER_KNOWN_REDS; MW=$LANDER_MAIN_WT
# Only `<file>.test.ts[ > <test>]` counts as an id (2026-12-06, previous version: land-git.sh.bak-oom): a verdict's
# "first new" named a stray log line (`[22:11:06.350] ERROR (#1): …`) when vitest died without a FAIL line.
failing_ids() { sed 's/\x1b\[[0-9;]*m//g' "$1" | grep -E '^ FAIL ' | sed -E 's/^ FAIL +(\|?[a-z]+\|? +)?//; s/ +\[ [^]]* \]$//; s/ +[0-9]+ms$//' | grep -E '^[^ ]+\.test\.[cm]?[jt]sx?( > |$)' | sort -u; }
# A refusal a helper can act on without an ssh roundtrip (2026-12-08, tooling/land-queue/README.md):
# repro_command names the staged commit and the exact red step; log_tail keeps the last 40 lines of that step's log. The
# command installs first because a checkout of the sha is a fresh one (`pnpm install --frozen-lockfile`), then reruns only
# what the gate failed on (the failing test files, or the project's own command for a static step).
# A refusal with several red steps (REDS) reruns each of them, every one to its end: `install && { a; b; }`.
repro_command() { # repro_command <gate> → `<sha> <command>`, or nothing for a gate with no runnable step
  local gate=$1 sha step cmd cmds="" n=0
  sha=$(git -C "$R" rev-parse HEAD 2>/dev/null) || return 0
  for step in $(red_steps "$gate"); do
    cmd=$(step_command "$step")
    [ -n "$cmd" ] || continue
    cmds="${cmds:+$cmds; }$cmd"; n=$((n + 1))
  done
  [ -n "$cmds" ] || return 0
  [ "$n" -gt 1 ] && cmds="{ $cmds; }"
  echo "$sha pnpm install --frozen-lockfile && $cmds"
}
red_steps() { # red_steps <gate> → the red steps a refusal reports: REDS when it names this gate, else the gate alone
  case ",${REDS:-}," in *",$1,"*) echo "${REDS//,/ }" ;; *) echo "$1" ;; esac
}
step_command() { # step_command <step> → the command that reruns that step alone
  local gate=$1 cmd files project workers
  case $gate in
    tests | system)
      files=$(failing_ids "$G/$gate.log" | sed 's/ > .*//' | sort -u | head -10 | tr '\n' ' ')
      files=${files% }
      [ -z "${files// /}" ] && files=${TESTS% }
      project=unit; workers=$MAX_WORKERS
      [ "$gate" = system ] && { project=system; workers=2; }
      cmd="pnpm exec vitest run --project $project --maxWorkers=$workers $files"
      ;;
    typecheck) cmd="node --run typecheck" ;;
    lint) cmd="node --run lint" ;;
    fmt) cmd="node --run fmt:check" ;;
    regen) cmd="node --run regen -- --check" ;;
    map) cmd="node verification/src/scratch/main.ts map --check" ;;
    features) cmd="node --run features:check" ;;
    *) return 0 ;;
  esac
  echo "$cmd"
}
# Several red steps share the 40 lines, each under a `== <step>` header, so the kept tail shows every one of them.
log_tail() { # log_tail <gate> → the last 40 lines of its log (of each red step's), ANSI stripped, 200 columns each
  local steps step each
  steps=$(red_steps "$1")
  if [ "$(echo $steps | wc -w)" -le 1 ]; then
    [ -f "$G/$1.log" ] || return 0
    sed 's/\x1b\[[0-9;]*m//g' "$G/$1.log" | tail -40 | cut -c1-200
    return 0
  fi
  each=$(( 40 / $(echo $steps | wc -w) - 1 ))
  for step in $steps; do
    [ -f "$G/$step.log" ] || continue
    echo "== $step"
    sed 's/\x1b\[[0-9;]*m//g' "$G/$step.log" | grep -v '^\s*$' | tail -"$each" | cut -c1-200
  done
}
# What no test read and what the line did to tests (2026-12-08, tooling/land-queue/README.md): advice in the
# verdict, never a refusal. `verdict-notes.ts` reads the gate's own file list and main-check's traced reads, so the clause
# names the changed files no selected unit file opened and the test files the line edited, deleted, added or newly skipped.
# A gate with no recorded file list says `untested unknown`, and a gated tree without the helper says nothing at all.
verdict_notes() { # → NOTESNOTE (`; untested …; test lock: …`), or empty
  NOTESNOTE=""
  local h; h=$(helper verdict-notes.ts tooling/land-queue)
  [ -f "$h" ] || return 0
  local sel=() common=() line
  [ -f "$G/selected.files" ] && sel=(--selected "$G/selected.files")
  common=(--base "$BASE" --reads "$READS" ${sel[@]+"${sel[@]}"})
  ( cd "$W" && timeout 60 node "$h" ${common[@]+"${common[@]}"} --json >"$G/verdict-notes.json" 2>"$G/verdict-notes.err" ) || return 0
  line=$( cd "$W" && timeout 60 node "$h" ${common[@]+"${common[@]}"} --line 2>/dev/null ) || line=""
  [ -n "$line" ] && NOTESNOTE="; $line"
}
# complete <log>: vitest printed its summary, so its FAIL lines are the whole answer.
complete() { sed 's/\x1b\[[0-9;]*m//g' "$1" | grep -qE '^ +Test Files '; }
# ran_files <log>...: the test files a vitest log ran (a ✓, ❯ or × file line, any project).
ran_files() { sed 's/\x1b\[[0-9;]*m//g' "$@" 2>/dev/null | sed -nE 's/^ +(✓|❯|×) +(\|[a-z]+\| +)?([^ ]+\.test\.[cm]?[jt]sx?)( .*)?$/\3/p' | sort -u; }
# kr_drop_passed <log>...: a known red whose file ran in these logs without that test failing is green now: its row
# goes (2026-12-07: rows were only ever carried forward, the list reached 107 while main was green, and verdicts said
# "already red on main" for tests that pass). Called on a gate that lands and on a rerun of main itself, never on a
# refused gate: a line that fixes a red but is refused would otherwise drop a row main still fails.
kr_drop_passed() {
  [ -f "$KR" ] || return 0
  ran_files "$@" >"$KR.ran"; [ -s "$KR.ran" ] || { rm -f "$KR.ran"; return 0; }
  for l in "$@"; do [ -f "$l" ] && failing_ids "$l"; done | sort -u >"$KR.fails"
  awk -v ranf="$KR.ran" -v failf="$KR.fails" 'BEGIN { while ((getline l < ranf) > 0) R[l] = 1; while ((getline l < failf) > 0) F[l] = 1 }
    /^red / { id = substr($0, 5); f = id; sub(/ > .*/, "", f); if ((f in R) && !(id in F)) next } !seen[$0]++' "$KR" >"$KR.tmp" && mv "$KR.tmp" "$KR"
  rm -f "$KR.ran" "$KR.fails"
}
# kr_reds: the red lines of the current known-reds whose file still exists (carried into a new main's file, see land()).
kr_reds() { sed -n 's/^red //p' "$KR" 2>/dev/null | while IFS= read -r id; do if [ -f "${id%% > *}" ]; then echo "$id"; fi; done; }

# Flakes: a test that failed in a gate and passed when rerun alone. It does not refuse the landing, but it is written down
# (`<date> <time> line=<branches> <file> > <test>`) so it is fixed or quarantined the same day, never passed silently.
# land-remote.sh copies it to the Mac as notrecode-threads/flakes.txt.
FLAKES=$LANDER_FLAKES
# The 3-minute gate (owner, 2026-12-06: "CI or local project checks before landing shouldn't take more than 3 minutes").
# Unit tests = test-select over the stack's diff against origin/main (Vitest's dependency map) plus the tree guards it
# always adds; the static checks and the unit files ask the signed result cache first. The map comes from main-check.sh
# (the full unit project on cachyos after every push) and is restored before each selection, because any vitest run in
# the lander worktree rewrites it with only the files it ran. When the selector refuses, the whole unit project runs on
# cachyos (12 cores) and the verdict says why. The full gate of the afternoon is land-git.sh.bak-3min.
MAP=$LANDER_TEST_MAP/dependencies.json
# 2026-12-07 (previous version: land-git.sh.bak-r67): main-check's traced run keeps reads.json beside the map (what each
# unit file read, listed and probed); the selector answers added, deleted and unrecorded paths from it, and names every
# data path no trace covered in `fallbacks`, which the verdict prints. A selection whose recorded work is over
# LAND_SHARD_ABOVE seconds on this host (results.json reference seconds / LAND_SHARD_SPEED) runs sharded like a full run,
# without the per-file cache (0 hits in 99 gates): 400-900 selected files took 180-520 s here alone, the sharded whole
# project about 215 s. Branch deletion after a push moved to the queue host with the push itself (2026-12-07).
READS=$LANDER_TEST_MAP/reads.json
SHARD_ABOVE=${LAND_SHARD_ABOVE:-60}; SHARD_SPEED=${LAND_SHARD_SPEED:-12.7}
# 2026-12-08 (owner: "a landing (a batch of 4) must take 3–6 minutes at most; we don't need to run all these tests every
# time"): the selection is cut to LAND_TEST_BUDGET recorded seconds (900, results.json time), nearest files first, and no
# file over LAND_FILE_MAX recorded seconds (90) runs in a gate; the rest is `deferred` in select.json and the verdict, and
# main-check.sh runs it with the whole unit project after the push. Before: tests p50 418 s, selections p50 775 files
# (tooling/land-queue/README.md). LAND_TEST_BUDGET=off runs the whole selection.
TEST_BUDGET=${LAND_TEST_BUDGET:-900}; FILE_MAX=${LAND_FILE_MAX:-90}
# Each budgeted file also costs LAND_FILE_OVERHEAD seconds (1): the recorded duration leaves out import, transform and
# setup, so the 900 s budget let 1,862 tiny files through and the first budgeted gate's tests step took 405 s (16:30,
# l-main-reds). Fitted on today's 2+2-worker gates, tests wall ≈ 0.06 s per recorded s + 0.18 s per file: at 1 s per file
# the same budget keeps about 700 files and about 140 s.
FILE_OVERHEAD=${LAND_FILE_OVERHEAD:-1}
MAPDIR=node_modules/.vitest/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709
# Size budgets (2026-12-07): land-line sets them per line against main alone, so two stacked lines that both moved one
# conflict here, or pass alone and overflow together. Such a batch takes the incoming side, then set-budgets.sh measures
# the integrated tree once and moves what it must, in one `build:` commit with the Budget-Raise trailers.
BUDGET_FILES='apps/web/src/bundle-size.ts apps/cli/test/thin-import-graph.test.ts packages/docklayout/test/bundle-size.ts packages/sdk/test/browser-bundle-size.test.ts'
CACHE="node tooling/cache/main.ts"
# Only a Mac can refresh or check the macOS-only TUI frames; a Linux lander leaves them alone and says so in one word.
FRAMESNOTE=""; [ "$(uname -s)" = Darwin ] || FRAMESNOTE=" frames=mac-only"
# Gate records (2026-12-07): the record is computed from the staged tree and printed as `GATE_RECORD <json>`. This host
# does not push, so the queue host appends it after its own push: a gate that never lands records nothing as pushed.
gate_record() { # gate_record <verdict line> [<extra gates-main args>] → prints `GATE_RECORD <json>` and the SLOW note, or nothing
  [ -f "$W/tooling/land-queue/gates-main.ts" ] || return 0
  local file=$G/gates.record.jsonl line=$1
  shift
  rm -f "$file"
  ( cd "$W" && timeout 60 node tooling/land-queue/gates-main.ts record --file "$file" --gates-dir "$G" \
      --members "$(IFS=,; echo "${MEMBERS[*]}")" --line "$line" ${@+"$@"} 2>>"$G/gates-record.err" ) || true
  [ -s "$file" ] && sed 's/^/GATE_RECORD /' "$file"
}
secs() { local t=$1; printf '%dm%02ds' $((t / 60)) $((t % 60)); }

cached() { # cached <task>: the signed cache first; a checkout whose cache has no such task runs the plain command
  local task=$1; shift
  if $CACHE run "$task" --trust signed >"$G/$task.cache.json" 2>&1; then cat "$G/$task.cache.json"; return 0; fi
  grep -q '"ok":false' "$G/$task.cache.json" && { cat "$G/$task.cache.json"; return 1; }
  "$@"  # no such task, or the cache itself failed: never a verdict from an optimisation
}

# The scoped re-gate (land-10x R5, owner 2026-12-13: "a refused line must never pay for a full re-gate"). LAND_REGATE=1
# (off by default) records a refused batch of one: its tip and the steps it has to see again (red, ended early, untested).
# The next gate of that branch on this host asks plugins/integration-queue's planner what the fix is (the refused tip
# merged onto today's main, against the tree staged now) and runs the red steps plus the steps the fix can reach; the
# others are reused, lint and fmt run on the changed files when they were green, and the unit selection reads the fix
# instead of the whole stack. A requeue that only rebased reruns the red steps alone. The records live beside the gate
# folder, never in it (`gates` empties $G). Anything the planner cannot read answers a full gate.
REGATE_CLI=plugins/integration-queue/src/landing-regate-main.ts
REGATE_DIR=${LAND_REGATE_DIR:-${LANDER_GATES%/}-regate}
regate_on() { [ "${LAND_REGATE:-0}" = 1 ] && [ -f "$W/$REGATE_CLI" ]; }
regate() { local c=$1; shift; node "$W/$REGATE_CLI" "$c" --dir "$REGATE_DIR" "$@"; }
regate_runs() { [ "${REGATE_MODE:-full}" = full ] && return 0; case " $REGATE_RUN " in *" $1 "*) return 0 ;; esac; return 1; }
regate_scoped() { [ "${REGATE_MODE:-full}" != full ] && case " $REGATE_SCOPED " in *" $1 "*) true ;; *) false ;; esac; }
regate_reuse() { # regate_reuse <step>: green on the refused tree and out of the fix's reach
  echo "regate: reused ($REGATE_WHY)" >"$G/$1.log"; echo 0 >"$G/$1.rc"; echo 0 >"$G/$1.secs"; : >"$G/$1.reused"
}
regate_lint() { # the lint a green lint step owes a fix: oxlint on its files, knip, and the plans index when it moved
  local rc=0
  [ -n "$REGATE_LINT_FILES" ] && { pnpm exec oxlint $REGATE_LINT_FILES || rc=1; }
  node --run lint:unused || rc=1
  printf '%s\n' $REGATE_FIX | grep -q '^plans/' && { node --run plans:check || rc=1; }
  return $rc
}
regate_fmt() { [ -z "$REGATE_FMT_FILES" ] && { echo "regate: the fix changed no formatted file"; return 0; }; pnpm exec oxfmt --check --config .oxfmtrc.json $REGATE_FMT_FILES; }
regate_rerun_steps() { # the steps a refusal has to see again, comma-separated
  local n out=""
  for n in typecheck lint fmt regen map features tests system; do
    if [ -f "$G/$n.killed" ] || [ -f "$G/$n.untested" ] || [ "$(cat "$G/$n.rc" 2>/dev/null)" != 0 ]; then out="${out:+$out,}$n"; fi
  done
  echo "$out"
}

# What still needs a run, before the gate sizes its work (2026-12-08): the per-file cache keys each test file by its
# recorded imports and traced reads, so an unchanged file is served even when the rest of the tree moved. A cache that
# cannot plan (no env on this host, an older tooling in the gated tree) prints the filters back: never less than before.
planned() { # planned <filter>... → $G/cache-plan.json, and the files with no pass, one per line
  local plan misses
  # A gated tree older than the plan itself would run the filters as an ordinary vitest call: ask only a tree that has it.
  grep -q 'missFiles' tooling/cache/cache.ts 2>/dev/null || { printf '%s\n' "$@"; return 0; }
  plan=$($CACHE vitest --project unit --trust signed --plan "$@" 2>"$G/cache-plan.err") || plan=""
  misses=$(node -e 'try{const l=process.argv[1].trim().split("\n").pop();console.log(JSON.parse(l).missFiles.join("\n"))}catch{process.exit(1)}' "$plan" 2>/dev/null) || { printf '%s\n' "$@"; return 0; }
  printf '%s\n' "$plan" >"$G/cache-plan.json"
  [ -z "$misses" ] || printf '%s\n' "$misses"
}

# drop_slow <file>...: the files whose recorded time (results.json) is at most FILE_MAX seconds, one per line; the others
# go to $G/slow.files as `<file> <seconds>`. A full gate runs no file over the cap either: main-check runs those after the
# push (2026-12-08: docs/test/catalog-projection.test.ts, two site builds, 296 s, was the floor of every FULL gate).
drop_slow() {
  : >"$G/slow.files"
  [ "$TEST_BUDGET" = off ] || [ "$FULL_BUDGET" = off ] && { printf '%s\n' "$@"; return 0; }
  node -e '
    const fs = require("fs"); const [results, max, slowFile, ...files] = process.argv.slice(1)
    let known = {}; try { known = JSON.parse(fs.readFileSync(results, "utf8")).projects.unit.files } catch {}
    const slow = files.filter((f) => (known[f]?.duration ?? 0) / 1000 > Number(max))
    fs.writeFileSync(slowFile, slow.map((f) => `${f} ${Math.round(known[f].duration / 1000)}`).join("\n") + (slow.length ? "\n" : ""))
    console.log(files.filter((f) => !slow.includes(f)).join("\n"))' "$LANDER_TEST_MAP/results.json" "$FILE_MAX" "$G/slow.files" "$@" \
    || printf '%s\n' "$@"
}
slownote() { [ -s "$G/slow.files" ] && echo "; slow over ${FILE_MAX}s, main-check only: $(cut -d' ' -f1 "$G/slow.files" | head -3 | tr '\n' ',' | sed 's/,$//')"; }

# budget_full <file>... → the files a refused-selection gate runs. The gate NEVER runs the whole unit project (owner
# target, 2026-12-13: 3–6 min a batch): the line's own test files and the tree guards always run, then the shortest of the
# rest until LAND_FULL_BUDGET recorded seconds (180) and at most LAND_FULL_MAX files (60). Everything else goes to
# $G/deferred.full and $G/deferred.unknown, named in the verdict as `untested N`, and main-check runs it on main after the
# push (report-only, it opens a fix line). Before, this filled the selection's 900 s budget — about 700 files, and ~900 of
# them at 0 s each when the record was missing — which is what made a 25-min batch and the queue's 1 500 s kill.
# LAND_FULL_BUDGET=off keeps every file, for a replay that wants the old whole-project run.
FULL_BUDGET=${LAND_FULL_BUDGET:-180}; FULL_MAX=${LAND_FULL_MAX:-60}
#
# A file the record does not name has no seconds to spend from the budget (2026-12-13). Before, an absent or stale
# results.json — a lander whose test map was not written yet, or one from another sha — costed EVERY file 0 s, the 1 s
# overhead let ~900 of them through, and a gate promised a cut ran the whole project: ~25 min on m1-perso, past the
# queue's 1 500 s full budget, killed, requeued and killed again (17 batches, 71 line-attempts over 2026-12-11..12). Now
# a file the record does not name costs LAND_UNKNOWN_FILE_COST seconds (25), and a record that names nothing at all runs
# the line's own test files and the tree guards only, deferring the rest to main-check with one clause in the verdict.
UNKNOWN_FILE_COST=${LAND_UNKNOWN_FILE_COST:-25}
budget_full() {
  [ "$FULL_BUDGET" = off ] && { printf '%s\n' "$@"; return 0; }
  rm -f "$G/deferred.unknown"
  FILE_OVERHEAD=$FILE_OVERHEAD UNKNOWN_FILE_COST=$UNKNOWN_FILE_COST FULL_BUDGET=$FULL_BUDGET FULL_MAX=$FULL_MAX node -e '
    const fs = require("fs"); const [results, budget, slowFile, guardFile, deferredFile, unknownFile, changed, ...files] = process.argv.slice(1)
    const budgetSeconds = Number(process.env.FULL_BUDGET || budget)
    const maxFiles = Number(process.env.FULL_MAX || 0)
    let known = {}; try { known = JSON.parse(fs.readFileSync(results, "utf8")).projects.unit.files } catch {}
    const recorded = f => known[f]?.duration !== undefined
    const seconds = f => (known[f]?.duration ?? 0) / 1000
    const hasRecord = Object.keys(known).length > 0
    const unknownCost = Number(process.env.UNKNOWN_FILE_COST || 0)
    const deferred = fs.readFileSync(slowFile, "utf8").split("\n").filter(Boolean).map(line => line.split(" ")[0])
    let guards = []; try { guards = fs.readFileSync(guardFile, "utf8").split("\n").filter(Boolean) } catch {}
    const always = new Set([...guards, ...changed.split(" ").filter(Boolean)])
    const kept = files.filter(f => always.has(f))
    const rest = files.filter(f => !always.has(f)).sort((a, b) => seconds(a) - seconds(b) || a.localeCompare(b))
    const cost = f => (recorded(f) ? seconds(f) : hasRecord ? unknownCost : budgetSeconds + 1) + Number(process.env.FILE_OVERHEAD || 0)
    let spent = 0, loose = 0
    for (const file of rest) {
      if (maxFiles > 0 && loose >= maxFiles) { deferred.push(file); continue }
      if (spent + cost(file) <= budgetSeconds) { kept.push(file); spent += cost(file); loose++ } else deferred.push(file)
    }
    fs.writeFileSync(deferredFile, deferred.map(f => `${f} ${Math.round(recorded(f) ? seconds(f) : unknownCost)}`).join("\n") + (deferred.length ? "\n" : ""))
    if (!hasRecord) fs.writeFileSync(unknownFile, "no-record\n")
    else { const unrecorded = rest.filter(f => !recorded(f)).length; if (unrecorded > 0) fs.writeFileSync(unknownFile, `${unrecorded}\n`) }
    console.log(kept.sort().join("\n"))' "$LANDER_TEST_MAP/results.json" "$TEST_BUDGET" "$G/slow.files" "$LANDER_TEST_MAP/tree-guards.txt" "$G/deferred.full" "$G/deferred.unknown" "$(echo $TESTS)" "$@"
}
# full_budget_note: the deferred count of a whole-project gate, in the words the budgeted selection uses.
full_budget_note() {
  local u=""
  if [ -f "$G/deferred.unknown" ]; then
    if [ "$(tr -d '[:space:]' <"$G/deferred.unknown")" = no-record ]; then
      u="; no recorded seconds on this host: only the line's test files and the tree guards ran"
    else
      u="; $(tr -d '[:space:]' <"$G/deferred.unknown") unrecorded, costed at ${UNKNOWN_FILE_COST}s"
    fi
  fi
  if [ ! -s "$G/deferred.full" ]; then printf '%s\n' "$u"; return 0; fi
  local n s; n=$(wc -l <"$G/deferred.full" | tr -d ' ')
  s=$(awk '{ t += $2 } END { printf "%d", t }' "$G/deferred.full")
  echo "; untested $n (${s}s recorded) to main-check over the ${FULL_BUDGET}s full budget$u"
}

served() { # served <count>: every file a plan asked for has a pass; the gate passes with the plan as its log
  cp "$G/cache-plan.json" "$G/tests.log" 2>/dev/null || echo "every selected file served from the result cache" >"$G/tests.log"
  echo "${1:-1}" >"$G/tests.ran"
}

# The floor (2026-12-13): the tree guards (main-check's tree-guards.txt and the gated tree's own list) and the line's own
# test files run first and always to completion; LAND_GATE_DEADLINE cuts only the rest of the selection (`untested N`).
# Before, the deadline ended the whole test step: a batch of 6 landed on cachyos at load ~30 with zero tests run and turned
# main red on apps/cli/test/core-commands.test.ts, which a 2-min gate had caught a minute earlier.
floor_split() { # floor_split <file>... → $G/floor.files (the floor among them) and $G/extra.files (the rest), one per line
  local guards
  guards=$(cat "$LANDER_TEST_MAP/tree-guards.txt" 2>/dev/null)
  [ -f plugins/project-checks/src/tree-guards.ts ] && guards="$guards
$(node --input-type=module -e 'const m = await import(process.cwd() + "/plugins/project-checks/src/tree-guards.ts"); console.log(m.treeGuardsIn(process.argv.slice(1)).join("\n"))' "$@" 2>/dev/null)"
  node -e '
    const fs = require("fs"); const [floorFile, extraFile, guards, changed, ...files] = process.argv.slice(1)
    const always = new Set([...guards.split("\n"), ...changed.split(" ")].filter(Boolean))
    const lines = list => list.map(f => `${f}\n`).join("")
    fs.writeFileSync(floorFile, lines(files.filter(f => always.has(f))))
    fs.writeFileSync(extraFile, lines(files.filter(f => !always.has(f))))' "$G/floor.files" "$G/extra.files" "$guards" "$(echo $TESTS)" "$@"
}
unit_run() { # unit_run <name> <file>...: the signed per-file cache, then its failing files plainly so triage reads FAIL lines
  local n=$1 failed; shift
  if $CACHE vitest --project unit --trust signed "$@" >"$G/$n.cache.json" 2>"$G/$n.cache.err"; then cp "$G/$n.cache.json" "$G/$n.log"; return 0; fi
  failed=$(node -e 'try{const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop();console.log(JSON.parse(l).failed.join(" "))}catch{process.exit(1)}' "$G/$n.cache.json") || failed=$*
  [ -z "${failed// /}" ] && failed=$*
  timeout 1800 pnpm exec vitest run --project unit --maxWorkers="$MAX_WORKERS" $failed >"$G/$n.log" 2>&1
}
# floor_first <runner>...: runs the floor with `<runner> floor <files>`, never deadline-cut → $G/tests.floor.rc; the files
# it ran count in $G/tests.ran, and $G/tests.extra.start is the point from which the deadline may end the step.
floor_first() {
  local rc=0 n; n=$(grep -c . "$G/floor.files" 2>/dev/null); : >"$G/floor.log"
  [ "${n:-0}" -gt 0 ] && { "$@" floor $(cat "$G/floor.files"); rc=$?; }
  echo "$rc" >"$G/tests.floor.rc"; echo "${n:-0}" >"$G/tests.ran"
  [ "$rc" = 0 ] && : >"$G/tests.extra.start"
  return "$rc"
}
# extra_done <rc>: the floor's log goes in front of the rest's, so triage and the known-reds read both.
extra_done() {
  local rc=$1 n; n=$(grep -c . "$G/extra.files" 2>/dev/null)
  cat "$G/floor.log" "$G/tests.log" >"$G/tests.log.all" 2>/dev/null; mv "$G/tests.log.all" "$G/tests.log"
  echo $(( $(cat "$G/tests.ran" 2>/dev/null || echo 0) + ${n:-0} )) >"$G/tests.ran"
  return "$rc"
}
plain_run() { # plain_run <name> <file>...: one unsharded vitest run, bounded by $RUNTO
  local n=$1; shift
  timeout "$RUNTO" pnpm exec vitest run --project unit --maxWorkers="$MAX_WORKERS" "$@" >"$G/$n.log" 2>&1
}

unit_tests() { # → tests.log; SELECTNOTE says what ran and why
  local sel files
  date +%s >"$G/tests.start"
  mkdir -p "$MAPDIR" && [ -f "$MAP" ] && cp "$MAP" "$MAPDIR/dependencies.json"
  rm -rf node_modules/.vitest/reads node_modules/.vitest/reads.json; [ -f "$READS" ] && cp "$READS" node_modules/.vitest/reads.json
  local budget=()
  # A gated tree whose selector predates the budget answers --budget with a usage error: ask only one that has it.
  [ "$TEST_BUDGET" != off ] && grep -q -- "'--budget'" tooling/test-select/main.ts 2>/dev/null \
    && budget=(--budget "$TEST_BUDGET" --max-file "$FILE_MAX" --durations "$LANDER_TEST_MAP/results.json")
  [ ${#budget[@]} -gt 0 ] && grep -q -- "'--file-overhead'" tooling/test-select/main.ts 2>/dev/null && budget+=(--file-overhead "$FILE_OVERHEAD")
  # 2026-12-13 (owner: a gate takes 5-10 min; nothing ever selects the whole project): the whole run is bounded to
  # LAND_TEST_WALL seconds (600) over the shard hosts, split by recorded duration, and a change the record cannot carry
  # answers a bounded selection (touched files and tree guards first) instead of `Full`; the rest is deferred, named.
  [ ${#budget[@]} -gt 0 ] && grep -q -- "'--hosts'" tooling/test-select/main.ts 2>/dev/null && [ -f "${LANDER_SHARD_HOSTS:-}" ] \
    && budget+=(--hosts "$LANDER_SHARD_HOSTS" --wall "${LAND_TEST_WALL:-600}")
  local selbase=$BASE; [ "${REGATE_MODE:-full}" != full ] && [ -n "${REGATE_BASE:-}" ] && selbase=$REGATE_BASE
  sel=$(node tooling/test-select/main.ts --base "$selbase" --json ${budget[@]+"${budget[@]}"} 2>"$G/select.err")
  if [ -z "$sel" ]; then sel='{"_tag":"Full","reason":"selector-failed","paths":[]}'; fi
  echo "$sel" >"$G/select.json"
  if node -e 'process.exit(JSON.parse(process.argv[1])._tag==="Selected"?0:1)' "$sel"; then
    files=$(node -e 'console.log(JSON.parse(process.argv[1]).files.join(" "))' "$sel")
    # A tree without checks.select's tree guards (main before they landed): add the copy main-check keeps beside the map.
    node -e 'process.exit((JSON.parse(process.argv[1]).added??[]).includes("tree-guards")?0:1)' "$sel" \
      || files="$files $(while read -r f; do [ -f "$f" ] && echo "$f"; done <"$LANDER_TEST_MAP/tree-guards.txt" 2>/dev/null | tr '\n' ' ')"
    # A re-gate reruns the unit files its refusal saw fail, whatever the fix selects.
    [ "${REGATE_MODE:-full}" != full ] && for t in ${REGATE_TEST_FILES:-}; do case $t in *.system.test.ts) ;; *) [ -f "$t" ] && files="$files $t" ;; esac; done
    files=$(echo $files | tr ' ' '\n' | sort -u | tr '\n' ' ')
    SELECTNOTE="selected $(echo $files | wc -w | tr -d ' ') ($(node -e 'const s=JSON.parse(process.argv[1]);console.log((s.bounded?[`bounded ${s.bounded.reason} ${s.bounded.paths.slice(0,2).join(",")}`]:[]).concat(s.added??[]).join("+")||"record")' "$sel"))"
    local deferred; deferred=$(node -e '
      const d = JSON.parse(process.argv[1]).deferred; if (!d) process.exit(0)
      const slow = d.slow.length ? `; slow over ${process.argv[2]}s, main-check only: ${d.slow.slice(0, 3).join(",")}` : ""
      console.log(`; deferred ${d.files.length} (${d.seconds}s recorded) to main-check over the ${d.budgetSeconds}s budget${slow}`)' "$sel" "$FILE_MAX")
    SELECTNOTE="$SELECTNOTE$deferred"
    local fb; fb=$(node -e 'console.log((JSON.parse(process.argv[1]).fallbacks??[]).slice(0,5).join(","))' "$sel")
    [ -n "$fb" ] && SELECTNOTE="$SELECTNOTE; fallback: $fb"
    echo "$SELECTNOTE" >"$G/select.note"
    [ -z "${files// /}" ] && { echo "nothing to run" >"$G/tests.log"; : >"$G/selected.files"; return 0; }
    # Ask the cache before sizing anything: only what moved decides the budget, and an all-served selection runs nothing.
    local misses; misses=$(planned $files | tr '\n' ' '); misses=$(echo $misses)
    if [ -z "${misses// /}" ]; then
      SELECTNOTE="$SELECTNOTE; every file served from the result cache"; echo "$SELECTNOTE" >"$G/select.note"
      served "$(echo $files | wc -w | tr -d ' ')"; return 0
    fi
    [ "$(echo $misses | wc -w | tr -d ' ')" != "$(echo $files | wc -w | tr -d ' ')" ] && SELECTNOTE="$SELECTNOTE; $(echo $files | wc -w | tr -d ' ') selected, $(echo $misses | wc -w | tr -d ' ') need a run"
    local work; work=$(node -e '
      const fs = require("fs"); let known = {}; try { known = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).projects.unit.files } catch {}
      const ms = process.argv.slice(3).reduce((sum, f) => sum + (known[f]?.duration ?? 3000), 0);
      console.log(Math.round(ms / 1000 / Number(process.argv[2])))' "$LANDER_TEST_MAP/results.json" "$SHARD_SPEED" $misses)
    if [ "$NO_SHARD" != 1 ] && [ "${work:-0}" -gt "$SHARD_ABOVE" ]; then
      echo $misses | tr ' ' '\n' >"$G/selected.files"
      floor_split $misses
      floor_first unit_run || { cp "$G/floor.log" "$G/tests.log"; return 1; }
      [ -s "$G/extra.files" ] || { cp "$G/floor.log" "$G/tests.log"; return 0; }
      # Sharded like a full run, so the queue gives it the full budget: it reads FULL in select.note while the gate runs
      # (2026-12-07: a 2060-file selection on cachyos alone went over the 600 s selected budget three times).
      echo "$SELECTNOTE; ~${work}s here, sharded with the FULL budget" >"$G/select.note"
      local rc; SHARD_FILES="$G/extra.files" bash "$(helper shard-unit.sh tooling/land-shard)" "$W" "$G/shards" --tag lander >"$G/shards.out" 2>&1; rc=$?
      cp "$G/shards/tests.log" "$G/tests.log" 2>/dev/null || cp "$G/shards.out" "$G/tests.log"
      SELECTNOTE="$SELECTNOTE; ~${work}s here, sharded: $(cat "$G/shards/shards.note" 2>/dev/null)"; echo "$SELECTNOTE" >"$G/select.note"
      [ "$rc" = 75 ] && echo "selected unit run: a shard never completed ($(cat "$G/shards/shards.note" 2>/dev/null))" >"$G/tests.host"
      extra_done $rc; return
    fi
    # Per-file cache: a file whose imports did not change since a signed pass is a hit and does not run; the cache names
    # failing files, not tests, so unit_run runs those again plainly. The file list the cache would have planned: a gate
    # that ran without one still lets the verdict say what no test read.
    echo $files | tr ' ' '\n' >"$G/selected.files"
    floor_split $files
    floor_first unit_run || { cp "$G/floor.log" "$G/tests.log"; return 1; }
    [ -s "$G/extra.files" ] || { cp "$G/floor.log" "$G/tests.log"; return 0; }
    unit_run tests $(cat "$G/extra.files"); extra_done $?; return
  fi
  local reason; reason=$(node -e 'const s=JSON.parse(process.argv[1]);console.log(s.reason+" "+(s.paths??[]).slice(0,3).join(","))' "$sel")
  # The selector refused, so it could not name the readers. The gate still never runs the whole unit project (owner target,
  # 2026-12-13): the line's own test files and the tree guards always run, then the shortest fill up to LAND_FULL_BUDGET
  # recorded seconds and LAND_FULL_MAX files (budget_full), and the rest are `untested N`, main-check's. The list runs here,
  # unsharded: ≤60 files at ≤180 recorded seconds is a local run, and sharding it across hosts cost the minutes a small
  # list does not save (2026-12-13: shard 5m11s for a 224-file selection on cachyos). Before, this branch filled 900 s
  # (~700 files) or, at 0 s each when the record was missing, ~900 files — a 25-min gate killed by the queue's 1 500 s
  # full budget and requeued into the same run.
  local misses budgetnote="" floor_only=0
  misses=$(planned | tr '\n' ' '); misses=$(echo $misses)
  if [ -n "$misses" ]; then
    misses=$(drop_slow $misses | tr '\n' ' '); misses=$(echo $misses)
    misses=$(budget_full $misses | tr '\n' ' '); misses=$(echo $misses)
    budgetnote=$(full_budget_note)
  fi
  if [ -z "${misses// /}" ] && [ -s "$G/cache-plan.json" ]; then
    SELECTNOTE="bounded: every file served from the result cache (selection refused: $reason)"; echo "$SELECTNOTE" >"$G/select.note"
    served; return 0
  fi
  local fullnote=""; [ -n "$misses" ] && fullnote="; cache serves $(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop()).hits)}catch{console.log(0)}' "$G/cache-plan.json") file(s)"
  # A cache that cannot plan (no `--plan` in the gated tree, no cache env on this host) leaves `misses` empty without
  # writing cache-plan.json: take the project's own list, bounded the same way (2026-12-08: a missing selected.files made
  # every such gate refuse in 45 s as "shard plan failed").
  if [ -z "${misses// /}" ]; then
    ( cd "$W" && timeout 300 pnpm exec vitest list --filesOnly --project unit --json="$G/selected.list.json" >/dev/null 2>"$G/selected.list.err" ) \
      && node -e 'const fs=require("fs"),[f,root]=process.argv.slice(1);const files=JSON.parse(fs.readFileSync(f,"utf8")).map((e)=>e.file.startsWith(root+"/")?e.file.slice(root.length+1):e.file);if(!files.length)process.exit(1);console.log(files.join("\n"))' "$G/selected.list.json" "$W" >"$G/selected.list" \
      && misses=$(budget_full $(drop_slow $(cat "$G/selected.list")) | tr '\n' ' ') && misses=$(echo $misses) \
      && budgetnote=$(full_budget_note) \
      || { misses=$(git ls-files '*.test.ts' | grep -v '\.system\.test\.ts$' | tr '\n' ' '); floor_only=1
           budgetnote="; no file list here: the floor only (tree guards and the line's test files)"; }
  fi
  echo $misses | tr ' ' '\n' >"$G/selected.files"
  SELECTNOTE="bounded, unsharded ($MAX_WORKERS workers): selection refused ($reason)$fullnote$(slownote)$budgetnote"; echo "$SELECTNOTE" >"$G/select.note"
  [ "$FULL_BUDGET" = off ] && RUNTO=${LAND_RUN_TIMEOUT:-1800} || RUNTO=$(( FULL_BUDGET + 300 ))
  floor_split $misses
  [ "$floor_only" = 1 ] && { cp "$G/floor.files" "$G/selected.files"; : >"$G/extra.files"; }
  floor_first plain_run || { cp "$G/floor.log" "$G/tests.log"; return 1; }
  [ -s "$G/extra.files" ] || { cp "$G/floor.log" "$G/tests.log"; return 0; }
  plain_run tests $(cat "$G/extra.files"); extra_done $?
}

# 2026-12-08 (tooling/land-queue/README.md): triage used to answer "is this test red on main?" by
# installing and rerunning the files in a worktree at origin/main — 4 minutes in one gate, and main has to be installed
# again for a question a full run already answered. main-check runs the whole unit project on main after every push and
# leaves results.json (a `failed` flag per file) beside the sha it ran: a file recorded green cannot be red on main, a
# file recorded red is. Which files the record still answers for on today's main is plugins/integration-queue's
# base-reds (2026-12-13: a record that trusted "the test file did not change" answered green for two tree guards main had
# turned red, and 15 of 22 refusals that evening were main's): only its own sha answers a tree guard, and an older one
# answers only a file whose imports, reads and listed folders main left alone.
record_answer() { # record_answer <file>... → one `<green|red|unknown> <file>` line; reads the record for origin/main
  [ -f plugins/project-checks/src/tree-guards.ts ] \
    && node --input-type=module -e 'const m = await import(process.cwd() + "/plugins/project-checks/src/tree-guards.ts"); console.log(m.treeGuardsIn(process.argv.slice(1)).join("\n"))' "$@" >"$G/own-guards.txt" 2>/dev/null
  node plugins/integration-queue/src/base-reds-main.ts --map "$LANDER_TEST_MAP" --base "$main" --repo "$R" --guards "$G/own-guards.txt" "$@" 2>/dev/null \
    || for f in "$@"; do echo "unknown $f"; done
}

# 2026-12-13: main-check stopped writing the map on Dec 8 (its git dir was a deleted thread folder) and no verdict said
# so; five days later 221 unit files had no record and every gate ran them. The verdict now names a map more than
# LAND_MAP_STALE commits (20) behind origin/main, or one whose sha is missing or unknown to the clone.
map_age_note() { # → `; test map …` or nothing
  local rec behind main; main=$(git -C "$W" rev-parse origin/main 2>/dev/null) || return 0
  rec=$(tr -d '[:space:]' 2>/dev/null <"$LANDER_TEST_MAP/sha")
  [ -n "$rec" ] || { echo "; test map has no sha: main-check never recorded one, every unit file is unrecorded"; return 0; }
  git -C "$W" cat-file -e "$rec^{commit}" 2>/dev/null || { echo "; test map sha ${rec:0:12} is not in this clone: main-check is not refreshing it"; return 0; }
  behind=$(git -C "$W" rev-list --count "$rec..$main" 2>/dev/null) || return 0
  [ "$behind" -gt "${LAND_MAP_STALE:-20}" ] || return 0
  echo "; test map $behind commits behind main (${rec:0:12}, $(git -C "$W" log -1 --format=%cs "$rec")): main-check is not refreshing it"
}

known_reds() { # known_reds <ids> → $G/reds.main (ids red on origin/main); what main-check's record answers never runs there
  local ids=$1 main unchecked answered green
  main=$(git rev-parse origin/main)
  # A new main keeps the reds already known (never an empty list, 2026-12-06): only what is checked on it is trusted.
  [ "$(head -1 "$KR" 2>/dev/null | cut -d' ' -f2)" = "$main" ] || { { printf 'main %s %s\n' "$main" "$(date '+%F %T')"; kr_reds | sed "s/^/red /"; } >"$KR.tmp"; mv "$KR.tmp" "$KR"; }
  # `checked *` covers the unit project only: a system file is checked by name.
  unchecked=$(sed 's/ > .*//' "$ids" | sort -u | while read -r f; do
    grep -qxF "checked $f" "$KR" && continue
    case $f in *.system.test.ts) ;; *) grep -qxF 'checked *' "$KR" && continue ;; esac
    echo "$f"; done | tr '\n' ' ')
  # main-check's record first: it answers a green or red file on this main for the cost of reading one JSON (2 ms for
  # the 2 067-file record, against the 4 minutes the worktree rerun cost). Only what it cannot answer is rerun there.
  answered=$G/main-record.txt; : >"$answered"
  if [ -n "${unchecked// /}" ]; then
    record_answer $unchecked >"$answered"
    sed -n 's/^green /checked /p; s/^red /checked /p' "$answered" >>"$KR"
    awk '!seen[$0]++' "$KR" >"$KR.tmp" && mv "$KR.tmp" "$KR"
    unchecked=$(sed -n 's/^unknown //p' "$answered" | tr '\n' ' ')
  fi
  if [ -n "${unchecked// /}" ]; then
    [ -d "$MW" ] || git -C "$R" worktree add -f -q --detach "$MW" origin/main
    ( cd "$MW" && git checkout -q -f --detach "$main" && git clean -fdq -e node_modules \
      && timeout 900 pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1 \
      && timeout 1800 pnpm exec vitest run --maxWorkers=2 $unchecked >"$G/main-rerun.log" 2>&1 )
    # Only a run that finished checks its files: a killed or broken one leaves them unchecked for the next refusal.
    if complete "$G/main-rerun.log"; then
      kr_drop_passed "$G/main-rerun.log"
      for f in $unchecked; do echo "checked $f" >>"$KR"; done
      failing_ids "$G/main-rerun.log" | sed 's/^/red /' >>"$KR"
      awk '!seen[$0]++' "$KR" >"$KR.tmp" && mv "$KR.tmp" "$KR"
    fi
  fi
  # A carried row whose file the record ran green is not main's: the gate's failure there is new (a red in a file that
  # also holds a known red stays filtered only while the record says the file failed).
  green=$(sed -n 's/^green //p' "$answered")
  if [ -n "$green" ]; then
    printf '%s\n' "$green" >"$G/main-green.txt"
    sed -n 's/^red //p' "$KR" | awk -v greenfile="$G/main-green.txt" 'BEGIN { while ((getline l < greenfile) > 0) G[l] = 1 }
      { f = $0; sub(/ > .*/, "", f); if (!(f in G)) print }' >"$G/reds.main"
  else
    sed -n 's/^red //p' "$KR" >"$G/reds.main"
  fi
}

RERUN_ALONE=${LAND_RERUN_ALONE:-}
rerun_where() { sed -n 's/^RERAN //p' "$G/$1.rerunwhere" 2>/dev/null | tail -1; }
# A known flake costs no rerun (2026-12-13, owner cut 9): the flake log already recorded this exact test id failing in a
# gate and passing alone, so a line that did not touch that test file meets the same test again without paying the 30-120 s
# rerun inside its gate (82 rerun events in three days; 14 refusals carried flaky>0). It is still written to flakes.txt
# again, naming today's line, so it keeps being fixed or quarantined; only an id whose file the LINE changed, or a row
# older than LAND_FLAKE_DAYS (7), still reruns. LAND_KNOWN_FLAKES=off restores the rerun-always behaviour.
FLAKE_DAYS=${LAND_FLAKE_DAYS:-7}
known_flaky() { # known_flaky <gate>: move the new reds already in flakes.txt (inside the window, file untouched) to flaky
  local n=$1 id file cut
  [ "${LAND_KNOWN_FLAKES:-1}" = off ] && return 0
  [ -f "$FLAKES" ] || return 0
  cut=$(date -v-"${FLAKE_DAYS}"d '+%F' 2>/dev/null || date -d "${FLAKE_DAYS} days ago" '+%F' 2>/dev/null) || return 0
  # `<date> <time> line=<branches> <file> > <test>`: the id is everything after the branches field.
  sed -n -E 's/^([0-9]{4}-[0-9]{2}-[0-9]{2}) [0-9]{2}:[0-9]{2}:[0-9]{2} line=[^ ]* /\1 /p' "$FLAKES" \
    | awk -v cut="$cut" '$1 >= cut { sub(/^[^ ]+ /, ""); print }' | sort -u >"$G/$n.known"
  [ -s "$G/$n.known" ] || return 0
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    file=${id%% *}
    # The line's own test file was edited: what flakes there is this line's, not the recorded one's.
    case " $TESTS " in *" $file "*) continue ;; esac
    grep -qxF "$id" "$G/$n.new" || continue
    printf '%s\n' "$id" >>"$G/$n.flaky"
    grep -vxF "$id" "$G/$n.new" >"$G/$n.new.next" || true
    mv "$G/$n.new.next" "$G/$n.new"
  done <"$G/$n.known"
}

triage() { # triage <gate> (tests|system), after it failed: reds on main do not count; the rest reruns alone once — a pass
  # there is a flake (recorded, verdict says so), a second failure refuses. A new red flakes.txt already names for an
  # untouched test file is a flake without the rerun (known_flaky). Nothing new left → the gate passes.
  local n=$1 files rr old new flaky
  failing_ids "$G/$n.log" >"$G/$n.failing"
  [ -s "$G/$n.failing" ] || return 0  # vitest died without naming a test: stays a failure
  known_reds "$G/$n.failing"
  local answered; answered=$(grep -c . "$G/main-record.txt" 2>/dev/null || echo 0)
  [ "$answered" = 0 ] || TESTNOTE="$TESTNOTE; $n: $answered file(s) triaged from main-check's record ($(grep -c '^red ' "$G/main-record.txt" 2>/dev/null || echo 0) red on main)"
  grep -vxF -f "$G/reds.main" "$G/$n.failing" >"$G/$n.new"
  : >"$G/$n.flaky"; : >"$G/$n.known"
  known_flaky "$n"
  if [ -s "$G/$n.flaky" ]; then
    TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.flaky" | tr -d ' ') known flake(s) in flakes.txt, no rerun"
  fi
  if [ -s "$G/$n.new" ]; then
    files=$(sed 's/ > .*//' "$G/$n.new" | sort -u | tr '\n' ' ')
    echo "RERUN_ALONE $n $files"
    # 2026-12-07 (previous version: land-git.sh.bak-rerunhost): the unit rerun runs on the least-loaded shard host, up to
    # two tries, and a test is new red only when it failed on every try (rerun-alone.sh, versioned in
    # tooling/land-shard): rerun here, beside every gate at once, files that pass alone bounced lines.
    if [ "$n" = tests ] && [ -f "$RERUN_ALONE" ]; then
      bash "$RERUN_ALONE" . "$G/$n-rerun.log" $files >"$G/$n.rerunwhere" 2>&1; rr=$?
    else
      timeout 1800 pnpm exec vitest run --maxWorkers=1 $files >"$G/$n-rerun.log" 2>&1; rr=$?
      echo "RERAN lander" >"$G/$n.rerunwhere"
    fi
    failing_ids "$G/$n-rerun.log" >"$G/$n.rerun"
    grep -xF -f "$G/$n.rerun" "$G/$n.new" >"$G/$n.still"  # only what was rerun counts: a new id there is noise
    # A rerun that failed without naming a test proves nothing passed: every new failure stands.
    [ "$rr" != 0 ] && ! [ -s "$G/$n.rerun" ] && cp "$G/$n.new" "$G/$n.still"
    grep -vxF -f "$G/$n.still" "$G/$n.new" >"$G/$n.flaky"
    mv "$G/$n.still" "$G/$n.new"
  fi
  # Every flake is rewritten with today's line, whether the rerun proved it or flakes.txt already knew it: the entry keeps
  # its owner and its date, so a flake nobody fixes still ages out of the window (and the unit suite still fails on an
  # entry older than 14 days).
  while IFS= read -r id; do [ -n "$id" ] && printf '%s line=%s %s\n' "$(date '+%F %T')" "$(IFS=,; echo "${MEMBERS[*]}")" "$id" >>"$FLAKES"; done <"$G/$n.flaky"
  old=$(grep -cxF -f "$G/reds.main" "$G/$n.failing"); new=$(wc -l <"$G/$n.new" | tr -d ' '); flaky=$(wc -l <"$G/$n.flaky" | tr -d ' ')
  if [ "$new" = 0 ] && { [ "$old" = 0 ] || [ "${LAND_STRICT_REDS:-0}" != 1 ]; }; then
    echo 0 >"$G/$n.rc"
    [ "$old" != 0 ] && TESTNOTE="$TESTNOTE; $n: $old already red on main"
    [ "$flaky" != 0 ] && TESTNOTE="$TESTNOTE; $n: FLAKY $flaky $([ -f "$G/$n.rerunwhere" ] && echo "passed alone on $(rerun_where "$n")" || echo 'known in flakes.txt, not rerun') ($(head -1 "$G/$n.flaky" | cut -c1-120)), recorded in flakes.txt"
  fi
  return 0
}

# merge_markdown <path>: the same word-level three-way merge land-line runs (tooling/land-line/merge-tool.ts), on git's
# rebase stages (:1 base, :2 main, :3 line). A side that changes lines the other touches is not resolved: NotResolvable.
merge_markdown() {
  local f=$1 d=$W/.tmp-land-merge
  mkdir -p "$d"
  git show ":1:$f" >"$d/base" 2>/dev/null || : >"$d/base"
  git show ":2:$f" >"$d/main" 2>/dev/null || return 1
  git show ":3:$f" >"$d/line" 2>/dev/null || return 1
  node "$W/tooling/land-line/merge-tool.ts" "$d/base" "$d/main" "$d/line" "$W/$f" "$f" >"$d/out" 2>&1 && return 0
  # A fresh worktree has no node_modules yet: one offline install, then one retry (the merge tool imports effect).
  ( cd "$W" && timeout 600 pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1 )
  node "$W/tooling/land-line/merge-tool.ts" "$d/base" "$d/main" "$d/line" "$W/$f" "$f" >"$d/out" 2>&1
}

# take_main <path>: main's side of a path during the rebase (HEAD is main plus the line's commits replayed so far), staged.
# A path main deleted is deleted: `git checkout --ours` has no side to take there, which refused a line that retook a PNG
# main had replaced by its WebP.
take_main() {
  if git cat-file -e "HEAD:$1" 2>/dev/null; then git checkout -q HEAD -- "$1" 2>/dev/null
  else git rm -q -f --cached -- "$1" >/dev/null 2>&1; rm -f -- "$1"; fi
}

# A package directory the tree deleted keeps its ignored content behind: `git clean -fd` never removes a file git ignores,
# so a deleted package survives as a directory holding only its `node_modules`. A walk over the tree then reads a package
# that is not there (2026-12-08: `plugins/price-tag/` left one, and the notes' backticked `plugins/price-tag/test/quote.test.ts`
# became a live path with a missing file, refusing four lines across two landers). A directory under apps, packages or plugins
# that git tracks no file in is not part of the build: drop it before the gate reads the tree.
drop_stale_package_dirs() { # run in $W after the checkout; prints STALE_PKGDIR for every directory it drops
  local dir removed=""
  for dir in apps/*/ packages/*/ plugins/*/; do
    [ -d "$dir" ] || continue
    [ -z "$(git ls-files -- "$dir" 2>/dev/null | head -1)" ] || continue
    rm -rf "$dir"
    removed="$removed ${dir%/}"
  done
  [ -n "$removed" ] && echo "STALE_PKGDIR dropped:$removed"
  return 0
}

stage() { # stage <branch>... → sets MEMBERS, TESTS; prints CONFLICTS/NO_TIP verdicts for the ones it drops
  cd "$R" && git fetch -q origin
  [ -d "$W" ] || git worktree add -f -q "$W" origin/main
  cd "$W" && git rebase --abort >/dev/null 2>&1; git checkout -q -f -B _lander origin/main && git clean -fdq -e node_modules
  drop_stale_package_dirs
  # Gitignored generated output survives `git clean` and leaked one line's build into the next line's gates (2026-12-06):
  # wipe it, keeping only Vitest's dependency map (unit_tests restores main-check's copy over it anyway).
  rm -rf docs/site/src/generated apps/*/dist
  [ -d node_modules/.vitest ] && find node_modules/.vitest -mindepth 1 \( -type f ! -name dependencies.json -o -type l \) -delete 2>/dev/null
  [ -d node_modules/.vitest ] && find node_modules/.vitest -mindepth 1 -type d -empty -delete 2>/dev/null
  MEMBERS=(); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
  for b in "$@"; do
    if ! git rev-parse -q --verify "origin/$b" >/dev/null; then echo "VERDICT agent-imp-$b NOT_PUSHED no origin/$b"; continue; fi
    n=$(git rev-list --count "origin/main..origin/$b")
    if [ "$n" = 0 ]; then echo "VERDICT agent-imp-$b NO_TIP agent-imp-$b (already on main)"; continue; fi
    ok=1
    git rebase -q --onto _lander origin/main "origin/$b" >/tmp/land-git-pick.log 2>&1 || ok=0
    # Routine conflicts resolve exactly as land-line resolves them: tooling/land-line/classify.sh is the one list (take
    # main's side, regenerate, take the line's side, word-level Markdown merge), so a plans/docs conflict where both sides
    # only added rows lands instead of stopping the queue. Anything classify calls unhandled stays a real conflict.
    classify=$W/tooling/land-line/classify.sh
    [ -f "$classify" ] || classify=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/classify.sh
    [ -f "$classify" ] || classify=$(cd "$(dirname "${BASH_SOURCE[0]}")/../land-line" 2>/dev/null && pwd)/classify.sh
    [ -f "$classify" ] || { echo "land-git: no classify.sh (looked in $W/tooling/land-line and beside $0); deploy it with land-git.sh" >&2; classify=/bin/false; }
    while [ $ok = 0 ]; do
      u=$(git diff --name-only --diff-filter=U)
      [ -n "$u" ] || break
      handled=1 capture=0
      for f in $u; do
        case " $BUDGET_FILES " in *" $f "*) BUDGETS=1 ;; esac
        case $(bash "$classify" "$f") in
          main) take_main "$f" || handled=0 ;;
          capture) take_main "$f" && capture=1 || handled=0 ;;
          line) git checkout --theirs -- "$f" >/dev/null 2>&1 && git add -- "$f" || handled=0 ;;
          main-regen) take_main "$f" && REGEN=1 || handled=0 ;;
          merge | stamps) merge_markdown "$f" && git add -- "$f" || handled=0 ;;
          *) handled=0 ;;
        esac
      done
      # A picture that took main's side no longer matches the line's stamp: every stamp this commit changed goes back to
      # main's, so captures:check reads the group stale and main retakes it after the push instead of trusting it.
      [ "$capture" = 1 ] && for f in $(git diff --cached --name-only HEAD -- apps/web/artifacts/capture-stamps); do take_main "$f" || handled=0; done
      [ "$handled" = 1 ] || break
      GIT_EDITOR=true git rebase --continue >>/tmp/land-git-pick.log 2>&1 && ok=1
    done
    if [ $ok = 0 ]; then
      files=$(git diff --name-only --diff-filter=U | tr '\n' ' ' | cut -c1-150)
      git rebase --abort >/dev/null 2>&1; git checkout -q -f _lander
      echo "VERDICT agent-imp-$b CONFLICTS ${files:-$(head -1 /tmp/land-git-pick.log | cut -c1-150)}"
      continue
    fi
    git checkout -q -B _lander HEAD
    MEMBERS+=("$b")
    git diff --name-only "origin/main...origin/$b" | grep -qxF "$(echo $BUDGET_FILES | tr ' ' '\n')" && BTOUCH=$((BTOUCH + 1))
    [ "$BTOUCH" -ge 2 ] && BUDGETS=1
    for t in $(git diff --name-only "origin/main...origin/$b" | grep -E '\.test\.ts$'); do [ -f "$t" ] && TESTS="$TESTS $t"; done
  done
}

# Derived files never refuse a line (2026-12-07): a generated file comes from source, so a line that carries a stale
# copy of one (regen), an unformatted one (fmt) or a feature map whose registry columns moved (map) is repaired and
# committed here instead of being refused. The three checks then run once more; a TODO cell that needs a person, and
# every red a generator does not own, still refuses. Costs a green gate nothing: it runs only after a failure.
# Tests that only read a generated file: their red is the generator's too (2026-12-08: l-r70-ui's stale operations
# tables failed `regen --check` and these readers together, and the repair refused because a test was red).
derived_test_readers() { # every new failing test of gate $1 is a file that only reads generated output
  local id file
  [ -s "$G/$1.new" ] || return 1
  while IFS= read -r id; do
    file=${id%% *}
    case $file in
      apps/cli/test/generated.test.ts | apps/cli/test/help-tiers.test.ts | apps/cli/test/command-aliases.test.ts | apps/cli/test/exposed-flag-descriptions.test.ts | packages/sdk/test/codegen.test.ts | packages/sdk/test/codegen-ref-escaping.test.ts | tooling/regen/test/*.test.ts) ;;
      *) return 1 ;;
    esac
  done <"$G/$1.new"
  return 0
}
# A features red beside a generator red is the generator's too (2026-12-13: two lines were refused at features for a
# web scene "in no declaration of tooling/ui-scenes/index.json", a generated index regen rewrites): derived_fix
# regenerates, then checks features again. A features red with every generator green still refuses.
derived_owned() { # the only red steps are the ones derived_fix owns → 0
  local n reds=0 gen=0 feat=0
  for n in typecheck lint fmt regen map features tests system; do
    [ "$(cat "$G/$n.rc" 2>/dev/null)" = 0 ] && continue
    case $n in
      fmt | regen | map) reds=$((reds + 1)); gen=1 ;;
      features) feat=1 ;;
      tests) derived_test_readers tests && reds=$((reds + 1)) || return 1 ;;
      *) return 1 ;;
    esac
  done
  [ $feat = 1 ] && [ $gen = 0 ] && return 1
  [ $reds -gt 0 ]
}
derived_fix() { # regenerate, format, write the map's registry columns, commit what changed, re-check the three
  local t; t=$(date +%s)
  ( timeout 900 node --run regen >"$G/derived-regen.log" 2>&1
    timeout 600 node verification/src/scratch/main.ts map --fix >"$G/derived-map.log" 2>&1
    timeout 600 node --run fmt >"$G/derived-fmt.log" 2>&1 ) || true
  if [ -n "$(git status --porcelain)" ]; then
    git add -A
    git commit -q -m "chore(derived): regenerate what the line left stale" \
      -m "Derived files come from source. The landing batch regenerates them on the staged tree and commits the result, so a stale copy never refuses a line; the gate checks the committed tree again." \
      -m "Files: $(git diff-tree --no-commit-id --name-only -r HEAD | tr '\n' ' ' | cut -c1-300)"
    DERIVEDNOTE="; derived $(git diff-tree --no-commit-id --name-only -r HEAD | wc -l | tr -d ' ') file(s) regenerated and committed in $(($(date +%s) - t))s"
  else
    DERIVEDNOTE="; derived checks re-ran in $(($(date +%s) - t))s, no file changed"
  fi
  g fmt cached fmt-check node --run fmt:check
  g regen cached regen-check node --run regen -- --check
  g map node verification/src/scratch/main.ts map --check
  [ "$(cat "$G/features.rc" 2>/dev/null)" != 0 ] && g features node --run features:check
  # A test that only reads a generated file was red because the file was: rerun those files now that it is current.
  if [ "$(cat "$G/tests.rc" 2>/dev/null)" != 0 ] && [ -s "$G/tests.new" ]; then
    local files; files=$(sed 's/ > .*//' "$G/tests.new" | sort -u | tr '\n' ' ')
    timeout 1800 pnpm exec vitest run --maxWorkers=1 $files >"$G/tests-derived.log" 2>&1
    echo $? >"$G/tests.rc"
    failing_ids "$G/tests-derived.log" >"$G/tests.failing"
  fi
  wait
}

# A child the kernel killed is the host's failure, not the line's (2026-12-10): the OOM killer takes tsrs or a vitest
# worker, the tool reports `PlatformError: Unknown … signal: 'SIGKILL'`, and the gate used to file that as `gate=typecheck`
# and refuse a line nobody could fix (five of nine refusals between 02:30 and 08:10 tonight). host_death reads that shape,
# host_state says what the host looked like, and the gate retries the step once before naming the host instead of the line.
host_death() { # host_death <step> → 0 when that step's log shows its child was killed rather than its code failing
  grep -qE "signal: 'SIGKILL'|signal: 'SIGTERM'|PlatformError: Unknown|out of memory|Cannot allocate memory|^Killed$" "$G/$1.log" 2>/dev/null
}
host_state() {
  local mem=""
  [ -r /proc/meminfo ] && mem=$(awk '/^MemAvailable/{printf "%d GiB available", $2/1048576}' /proc/meminfo)
  printf '%s%s' "$(hostname -s 2>/dev/null || echo this-host)" "${mem:+: $mem}"
}
g_now() { # g_now <name> <cmd...>: one step in the foreground, its log/rc/seconds, and the command a retry re-runs
  local n=$1; shift
  printf '%s\n' "$*" >"$G/$n.cmd"; printf '%s\n' "${STEP_NICE:-0}" >"$G/$n.nice"
  local t; t=$(date +%s)
  (
    [ "${STEP_NICE:-0}" != 0 ] && renice -n "$STEP_NICE" -p "$(sh -c 'echo $PPID')" >/dev/null 2>&1
    if declare -F "$1" >/dev/null; then "$@"; else timeout 1800 "$@"; fi >"$G/$n.log" 2>&1
  )
  echo $? >"$G/$n.rc"; echo $(($(date +%s) - t)) >"$G/$n.secs"
}
host_retry() { # host_retry <step> → 0 when the retried step passes; writes <step>.host when the host killed it again
  local n=$1 why prev
  host_death "$n" || return 1
  why=$(host_state)
  printf 'gate: %s was killed by the host (%s), not by the line: retrying %s once\n' "$n" "$why" "$n" >&2
  prev=$(cat "$G/$n.secs" 2>/dev/null || echo 0)
  STEP_NICE=$(cat "$G/$n.nice" 2>/dev/null || echo 0) g_now "$n" $(cat "$G/$n.cmd")
  echo $(( $(cat "$G/$n.secs" 2>/dev/null || echo 0) + prev )) >"$G/$n.secs"
  [ "$(cat "$G/$n.rc" 2>/dev/null)" = 0 ] && return 0
  host_death "$n" || return 1
  printf 'the host ran out of memory: %s was killed twice (%s), so the line was never gated; the queue requeues it\n' "$n" "$why" >"$G/$n.host"
  return 1
}
red_line() { # red_line <step> → the one line a refusal names that red step by
  local n=$1 line
  case $n in tests|system)  # a test gate's verdict names a failing test id, never a log line
    line=$(failing_ids "$G/$n.log" | head -1 | cut -c1-200)
    [ -s "$G/$n.new" ] && line="reds new=$(wc -l <"$G/$n.new" | tr -d ' ') already-red-on-main=$(grep -cxF -f "$G/reds.main" "$G/$n.failing") flaky=$(wc -l <"$G/$n.flaky" | tr -d ' '); first new: $(head -1 "$G/$n.new" | cut -c1-160); reran alone on $(rerun_where "$n")"
    [ -z "$line" ] && line="vitest exited $(cat "$G/$n.rc") without naming a failing test (gate-logs/$n.log)"
    echo "$line"; return ;;
  esac
  line=$(sed 's/\x1b\[[0-9;]*m//g' "$G/$n.log" | grep -m1 -E '^ FAIL ' | cut -c1-200)
  [ -z "$line" ] && line=$(sed 's/\x1b\[[0-9;]*m//g' "$G/$n.log" | grep -E 'error|Error|FAIL|✗|over cap' | grep -vE 'oxlint: 0 errors|within caps|Tests +[0-9]+' | head -1 | cut -c1-200)
  [ -z "$line" ] && line=$(sed 's/\x1b\[[0-9;]*m//g' "$G/$n.log" | grep -v '^\s*$' | tail -1 | cut -c1-200)
  echo "$line"
}
gates() { # gates → 0 when every gate passes; FAILGATE/FAILLINE/REDS set otherwise
  rm -rf "$G"; mkdir -p "$G"; GATESTART=$(date +%s); load_cap
  # The gate ends itself before the queue's budget can (owner target, 2026-12-13: a batch lands in ≤5 min, ≤10 on a busy
  # host). LAND_GATE_DEADLINE seconds after the unit test step STARTED (install, regen and the static steps never spend
  # it), the rest of the selection is stopped once the floor passed (floor_split: the tree guards and the line's own test
  # files, which always run to completion), and the batch lands with `untested N` in the verdict; main-check runs those
  # files on main after the push and opens a fix line. The system step (the bundle smoke and the line's own system files)
  # is floor too. Never a refusal for time, never a second identical job (before: 17 batches killed at the queue's 1 500 s
  # full budget and requeued into the same run, 71 line-attempts over 2026-12-11..12). The static steps keep no deadline
  # of their own: the queue's budget kill is their bound.
  DEADLINE=${LAND_GATE_DEADLINE:-300}
  # The gate runs its helpers from the gated tree, never from hand-copied host files (2026-12-07: cachyos had a land-git
  # but no shard-unit/rerun-alone/set-budgets, so a failover batch died at 127 mid-gate). main supplies them.
  local tool missing=""
  for tool in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.sh tooling/land-shard/rerun-alone.sh tooling/land-line/set-budgets.sh tooling/land-queue/gates.ts; do
    [ -f "$W/$tool" ] || missing="$missing $tool"
  done
  if [ -n "$missing" ]; then FAILGATE=host; FAILLINE="missing gate scripts in the gated tree:$missing"; return 1; fi
  RERUN_ALONE=${LAND_RERUN_ALONE:-$(helper rerun-alone.sh tooling/land-shard)}
  timeout 900 pnpm install --frozen-lockfile --prefer-offline >"$G/install.log" 2>&1; IRC=$?; echo $(($(date +%s) - GATESTART)) >"$G/install.secs"
  [ "$IRC" = 0 ] || { FAILGATE=install; FAILLINE=$(grep -m1 -E 'ERR|rror' "$G/install.log" | cut -c1-200); return 1; }
  if [ "${REGEN:-0}" = 1 ]; then
    timeout 900 node --run regen >"$G/regen-write.log" 2>&1
    [ -n "$(git status --porcelain)" ] && git add -A && git commit -q -m "chore(regen): regenerate the files the stacked branches both changed" -m "The landing batch rebased branches whose generated files conflicted; regenerating from the merged sources is the deterministic resolution."
  fi
  BUDGETNOTE=""
  if [ "${BUDGETS:-0}" = 1 ]; then
    local t raises; t=$(date +%s)
    raises=$(bash "$(helper set-budgets.sh tooling/land-line)" 2>"$G/budgets.log")
    if [ -n "$raises" ] && [ -n "$(git status --porcelain -- $BUDGET_FILES)" ]; then
      git add -- $BUDGET_FILES && git commit -q -m "build: size budgets for the landing batch ${MEMBERS[*]}" -m "Each line set its budgets against main alone; the stacked tree was measured once." -m "$raises"
    fi
    BUDGETNOTE="; budgets set once for the batch in $(($(date +%s) - t))s ($(echo "$raises" | grep -c Budget-Raise) raised)"
  fi
  # Timed: every gate writes its seconds; the verdict prints them, so a step over budget names itself.
  # A shell function (cached, unit_tests) cannot run under `timeout`: its own commands carry theirs.
  # A step running as its own background job: `$!` is kept so fail_fast can end it, and `set -m` gives each job its own
  # process group, so ending it takes its vitest workers with it (never a pkill pattern).
  g() { local n=$1; shift; ( g_now "$n" "$@" ) & }
  gm() { local n=$1; shift; g "$n" "$@"; eval "SP_$n=\$!"; }
  # gs: a static step (typecheck, lint, fmt, regen, map, features) at LAND_STATIC_NICE (10) below the test steps. They ran
  # at the unit shard's priority on its own cores: p90 typecheck 194 s, lint 202 s, regen 207 s against p50 67/76/69 s
  # (tooling/land-queue/README.md), while the tests step (405-643 s) is the gate's wall time. Lowered, they
  # still end before the tests and give way to the shard. LAND_STATIC_NICE=0 keeps them level.
  gs() { STEP_NICE=${LAND_STATIC_NICE:-10} gm "$@"; }
  # What this gate started and lost (golden rule 13): a test step ended by fail_fast, or a vitest run killed outright,
  # runs no finalizer, so the servers its tests started are reparented to init and stay — seven `apps/web/src/dev.ts
  # --port 0` processes under m1-perso's `~/wt/_lander` did that for days (2026-12-12). Only a process this gate orphaned
  # is swept: it names this gate's own tree, and its parent is gone (reparented to init). A detached leader's pid is its
  # group id, so its whole group goes with it (Vite, a supervisor); anything else gets its own pid and nothing else.
  # The selection is `orphan-sweep.sh`, shared with the periodic check (`lander/orphans`) so both answer the same
  # question; this gate's root is its worktree only, never the clone (a process started by hand in the clone is not ours).
  sweep_gate_children() { # sweep_gate_children: ends this gate's leftovers, writes $G/sweep.log, echoes what it ended
    local h p pgid pids=""
    h=$(helper orphan-sweep.sh tooling/land-queue)
    if [ ! -f "$h" ]; then
      echo "no sweep: orphan-sweep.sh is not beside land-git.sh (deploy tooling/land-queue/orphan-sweep.sh with it)" >"$G/sweep.log"
      echo "no sweep: the shared orphan rule is missing beside land-git.sh" >&2
      return 0
    fi
    . "$h"
    for p in $(orphan_ps | orphan_pids 0 "$W"); do
      pids="$pids $p"
      pgid=$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')
      if [ -n "$pgid" ] && [ "$pgid" = "$p" ]; then kill -TERM -- "-$p" 2>/dev/null; else kill -TERM -- "$p" 2>/dev/null; fi
    done
    [ -z "$pids" ] && return 0
    sleep 2
    for p in $pids; do kill -KILL -- "-$p" 2>/dev/null || kill -KILL -- "$p" 2>/dev/null; done
    echo "swept the leftovers this gate started:$pids" >"$G/sweep.log"
    echo "swept the leftovers this gate started:$pids"
  }
  kill_group() { # kill_group <pid>: the job's group, plus its children's groups (GNU timeout puts its command in its own)
    local p=$1 c g groups=" -$p"
    for c in $(ps -o pid=,ppid= -A 2>/dev/null | awk -v p="$p" '$2 == p { print $1 }'); do
      g=$(ps -o pgid= -p "$c" 2>/dev/null | tr -d ' ')
      [ -n "$g" ] && groups="$groups -$g"
    done
    for g in $groups; do kill -TERM -- "$g" 2>/dev/null; done
    sleep 1
    for g in $groups; do kill -KILL -- "$g" 2>/dev/null; done
  }
  # Fail fast (2026-12-07): the unit and system runs are the slow steps (300-500 s), and every check runs at once, so a
  # line already red on a cheap step used to hold the whole lander for its test run too. As soon as typecheck, lint,
  # features (or a step a generator owns) is red for good, the slow steps are ended and the verdict names the cheap
  # step; a derived red is not acted on here because derived_fix repairs and re-checks it after this wait.
  # LAND_FAIL_FAST (2026-12-13, land-10x): `batch` (default) ends the slow steps only for a batch of several lines, where a
  # red must bisect anyway; a single line keeps its test run, so one refusal names its test reds beside its cheap ones
  # instead of a second round finding them (a refusal round cost a median 17 min of fix and restage on 2026-12-13, the
  # lander about 2 min). `always` is the old behaviour, `never` never ends them.
  fail_fast_now() {
    case ${LAND_FAIL_FAST:-batch} in
      always) return 0 ;;
      never) return 1 ;;
      *) [ "${#MEMBERS[@]}" -gt 1 ] ;;
    esac
  }
  fast_wait() {
    local n p pending red
    while :; do
      red=""
      for n in typecheck lint fmt regen map features; do
        fail_fast_now || break
        [ -f "$G/$n.rc" ] || continue
        [ "$(cat "$G/$n.rc")" = 0 ] && continue
        host_death "$n" && continue  # the host killed it, not the line: no fail-fast, and host_retry runs it again
        case $n in fmt | regen | map) continue ;; esac
        red=$n; break
      done
      if [ -n "$red" ]; then
        for n in tests system; do
          [ -f "$G/$n.rc" ] && continue
          echo "$red" >"$G/$n.killed"
          eval "p=\$SP_$n"
          kill_group "$p"
          STOPNOTE="${STOPNOTE:-}; stopped at $red after $(cat "$G/$red.secs" 2>/dev/null)s, $n not waited for"
        done
        break
      fi
      # Out of time is not a refusal: what already passed counts and the rest is main-check's (see DEADLINE above).
      # The queue can ask for the same answer (it writes $G/landq.deadline before its own budget kill), so its kill never
      # becomes a requeue of the same job.
      if [ ! -f "$G/tests.rc" ] && [ ! -f "$G/tests.untested" ] && [ -f "$G/tests.extra.start" ] && [ "$(cat "$G/tests.floor.rc" 2>/dev/null)" = 0 ] \
        && { { [ "$DEADLINE" -gt 0 ] && [ $(( $(date +%s) - $(cat "$G/tests.start") )) -gt "$DEADLINE" ]; } || [ -f "$G/landq.deadline" ]; }; then
        echo "$DEADLINE" >"$G/tests.untested"
        p=$SP_tests; kill_group "$p"  # kill_group reads the caller's p while it expands its locals
        UNTESTEDNOTE="$UNTESTEDNOTE; untested: the rest of the selection stopped ${DEADLINE}s after the test step started (LAND_GATE_DEADLINE), the floor passed"
      fi
      pending=""
      for n in typecheck lint fmt regen map features tests system; do [ -f "$G/$n.rc" ] || [ -f "$G/$n.untested" ] || pending="$pending $n"; done
      [ -z "$pending" ] && break
      sleep 1
    done
    wait
  }
  TESTNOTE=""; SELECTNOTE=""; NOTESNOTE=""; STOPNOTE=""; UNTESTEDNOTE=""; MAPNOTE=$(map_age_note)
  rm -f "$G"/*.failing "$G"/*.new "$G"/*.flaky "$G"/*.killed "$G"/*.untested "$G"/*.reused
  REGATE_MODE=full; REGATENOTE=""
  if regate_on && [ ${#MEMBERS[@]} = 1 ]; then
    eval "$(regate plan --branch "${MEMBERS[0]}" --main origin/main 2>"$G/regate.err")"
    if [ "${REGATE_MODE:-full}" != full ]; then
      REGATENOTE="; regate $REGATE_MODE: ran ${REGATE_RUN// /,}${REGATE_SCOPED:+ (${REGATE_SCOPED// /,} on the changed files)}, reused ${REGATE_REUSE// /,}: $REGATE_WHY"
      for t in ${REGATE_TEST_FILES:-}; do [ -f "$t" ] && TESTS="$TESTS $t"; done
    fi
  fi
  # Everything at once: the static checks are mostly cache hits, the unit selection is small, and the system gate is
  # the bundle smoke plus the system files the stack changed.
  set -m  # each step is its own process group: fail_fast ends the slow ones as a group
  if regate_runs typecheck; then gs typecheck cached typecheck node --run typecheck; else regate_reuse typecheck; fi
  if ! regate_runs lint; then regate_reuse lint; elif regate_scoped lint; then gs lint regate_lint; else gs lint cached lint node --run lint; fi
  if ! regate_runs fmt; then regate_reuse fmt; elif regate_scoped fmt; then gs fmt regate_fmt; else gs fmt cached fmt-check node --run fmt:check; fi
  if regate_runs regen; then gs regen cached regen-check node --run regen -- --check; else regate_reuse regen; fi
  if regate_runs map; then gs map node verification/src/scratch/main.ts map --check; else regate_reuse map; fi
  if regate_runs features; then gs features node --run features:check; else regate_reuse features; fi
  if regate_runs tests; then gm tests unit_tests; else regate_reuse tests; fi
  if regate_runs system; then
    gm system pnpm exec vitest run --project system --maxWorkers=2 $SYSTEM_ALWAYS $(for t in $TESTS; do case $t in *.system.test.ts) echo "$t" ;; esac; done)
  else regate_reuse system; fi
  fast_wait
  set +m
  # A step the host killed is retried once here, before a red test run is triaged (a killed shard's "failures" are the
  # host's, not the line's), and a second death names the host: the queue requeues instead of refusing (2026-12-10).
  for n in typecheck lint fmt regen map features tests system; do
    [ -f "$G/$n.killed" ] && continue
    [ "$(cat "$G/$n.rc" 2>/dev/null)" = 0 ] && continue
    host_retry "$n" || true
  done
  # Before the verdict: whatever a step left running under this tree is ended here, never carried into the next landing.
  sweep_gate_children >/dev/null 2>&1
  [ -s "$G/sweep.log" ] && STOPNOTE="$STOPNOTE; $(cat "$G/sweep.log")"
  # 2026-12-13: a unit file the map lacks ran on every gate until main-check refreshed the map (201 on a Dec 8 map). The
  # rows this gate's run recorded for such files are folded into the map; rows it already has stay main-check's.
  [ -f tooling/test-select/merge-record.ts ] && [ -d "$MAPDIR" ] \
    && { timeout 60 node tooling/test-select/merge-record.ts --into "$LANDER_TEST_MAP" --from "$MAPDIR" >"$G/merge-record.log" 2>&1 || true; }
  # Triage first: a flake the rerun excuses rewrites that step's rc to 0, and only then can the derived repair tell a
  # line whose other steps are green from one that is red anyway (2026-12-08: a system 10 s timeout blocked tonight's
  # fmt repair and refused the line at fmt).
  SELECTNOTE=$(cat "$G/select.note" 2>/dev/null)
  # The deadline ended the rest of the selection after a green floor: its partial FAIL lines prove nothing, so the step's
  # answer is the floor's (green), and the files it did not finish are main-check's, named in the note.
  if [ -f "$G/tests.untested" ]; then
    cp "$G/floor.log" "$G/tests.log"; echo 0 >"$G/tests.rc"; echo $(( $(date +%s) - $(cat "$G/tests.start") )) >"$G/tests.secs"
    local left; left=$(grep -c . "$G/extra.files" 2>/dev/null)
    UNTESTEDNOTE="$UNTESTEDNOTE; untested ${left:-?} unit file(s) over ${DEADLINE}s, main-check owns them"
  fi
  [ -f "$G/tests.untested" ] || { [ "$(cat "$G/tests.rc" 2>/dev/null)" != 0 ] && triage tests; }
  [ "$(cat "$G/system.rc" 2>/dev/null)" != 0 ] && triage system
  # A red only a generator can explain is repaired, not refused (see derived_fix above).
  DERIVEDNOTE=""
  derived_owned && derived_fix
  verdict_notes
  HITS=$(cat "$G"/*.cache.json 2>/dev/null | grep -c '"hit":"')
  # Per-file test hits are a count in the vitest report, not a `hit` line: a gate that serves unchanged files says so.
  THITS=$(node -e 'try{const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop();console.log(JSON.parse(l).hits)}catch{console.log(0)}' "$G/tests.cache.json" 2>/dev/null || echo 0)
  [ -s "$G/cache-plan.json" ] && [ ! -s "$G/tests.cache.json" ] && THITS=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop()).hits)}catch{console.log(0)}' "$G/cache-plan.json" 2>/dev/null || echo 0)
  HITS=$((HITS + THITS))
  GATETIME="gate $(secs $(($(date +%s) - GATESTART))) (install $(cat "$G/install.secs") $(for n in typecheck lint fmt regen map features tests system; do printf '%s %s ' $n "$(cat "$G/$n.secs" 2>/dev/null)"; done)s; cache hits $HITS; unit $SELECTNOTE$BUDGETNOTE$LOADNOTE$DERIVEDNOTE$STOPNOTE$UNTESTEDNOTE$MAPNOTE${REGATENOTE:-})"
  # Every red step is named in one refusal (2026-12-13, land-10x): naming the first one only cost l-comp-w2 eight queue
  # rounds in an hour, each for one cheap step this same gate had already seen red. FAILGATE stays the first red step
  # (the ledger, gates.ts and the stats read `gate=`); REDS lists them all and FAILLINE joins each one's first line.
  for n in typecheck lint fmt regen map features tests system; do
    [ -s "$G/$n.host" ] && { FAILGATE=host; FAILLINE=$(cat "$G/$n.host"); return 1; }
  done
  REDS=""; FAILLINE=""
  local red
  for n in typecheck lint fmt regen map features tests system; do
    [ -f "$G/$n.killed" ] && continue  # ended by fail_fast: its red is the cheap step's, named below
    [ "$(cat "$G/$n.rc" 2>/dev/null)" != 0 ] || continue
    red=$(red_line "$n")
    REDS="${REDS:+$REDS,}$n"
    FAILLINE="${FAILLINE:+$FAILLINE | also red $n: }$red"
  done
  if [ -n "$REDS" ]; then FAILGATE=${REDS%%,*}; return 1; fi
  # A gate whose unit step ran (or the cache served) no file proved nothing: never READY. It is the host's failure, not the
  # line's, so the queue requeues it (2026-12-13: a batch landed with `tests  system  s` empty and main went red).
  local ran; ran=$(tr -dc '0-9' <"$G/tests.ran" 2>/dev/null)
  if [ "${ran:-0}" -le 0 ] && [ ! -f "$G/tests.reused" ]; then
    FAILGATE=host; FAILLINE="tests did not run (unit $(echo "$SELECTNOTE" | cut -c1-120)): the queue requeues the batch"
    return 1
  fi
  return 0
}

# This host never pushes main: it leaves the verified commit in this clone and prints `LANDED <token> <sha>`. The queue
# host fetches that sha over ssh and pushes main fast-forward only (lead, 2026-12-07), so a sleeping or stale lander has
# nothing to push with.
land() { # land <branch>...
  stage "$@"
  [ ${#MEMBERS[@]} = 0 ] && return
  if gates; then
    sha=$(git rev-parse HEAD)
    PRECHECKNOTE=""
    if [ "${LAND_PRECHECK:-0}" = 1 ]; then
      # A precheck (2026-12-07): the same gate, on an idle lander, before the line is queued. It lands nothing: no
      # LANDED line (so the queue has nothing to push), no rewrite of main's known reds, one verdict per line.
      PRECHECKNOTE=" precheck=1"
      echo "PRECHECK OK $sha"
    else
    kr_drop_passed "$G/tests.log" "$G/system.log"
        # This gate ran a selection, not the whole project: the new main starts with no `checked *` line; main-check.sh
    # writes the full answer for it within ~15 min, and until then a refusal checks its own files on main.
    # It keeps main's reds known so far (2026-12-06: this line wrote only the gate's own reds, emptying the file, and the
    # next two lines were refused for main's reds).
    { printf 'main %s %s\n' "$sha" "$(date '+%F %T')"
      { cat "$G/tests.failing" "$G/system.failing" 2>/dev/null | grep -xF -f "$G/reds.main" 2>/dev/null; kr_reds; } | sort -u | sed "s/^/red /"; } >"$KR.tmp"; mv "$KR.tmp" "$KR"
    echo "LANDED ${LANDQ_TOKEN:-direct} $sha"
    fi
    gate_record "VERDICT agent-imp-${MEMBERS[0]} READY (git batch of ${#MEMBERS[@]}) $sha $GATETIME$TESTNOTE$FRAMESNOTE${NOTESNOTE:-}" >"$G/gate.out" 2>&1
    local slow; slow=$(grep -v '^GATE_RECORD ' "$G/gate.out" | head -1)
    cat "$G/gate.out"
    regate_on && for b in "${MEMBERS[@]}"; do regate clear --branch "$b" >/dev/null 2>&1; done
    for b in "${MEMBERS[@]}"; do echo "VERDICT agent-imp-$b READY (git batch of ${#MEMBERS[@]}) $sha $GATETIME$TESTNOTE$FRAMESNOTE${NOTESNOTE:-}$PRECHECKNOTE${slow:+; $slow}"; done
    return
  fi
  if [ "${FAILGATE:-}" = host ]; then  # the host failed, not the lines: no refusal, no bisect; the queue requeues them
    [ -n "${GATETIME:-}" ] && gate_record "VERDICT agent-imp-${MEMBERS[0]} HOST_FAILED $FAILLINE $GATETIME" >/dev/null
    for b in "${MEMBERS[@]}"; do echo "VERDICT agent-imp-$b HOST_FAILED $FAILLINE ${GATETIME:-}"; done
    return
  fi
  if [ ${#MEMBERS[@]} = 1 ]; then
    regate_on && regate record --branch "${MEMBERS[0]}" --tip "$(git rev-parse "origin/${MEMBERS[0]}")" --rerun "$(regate_rerun_steps)" \
      --failing "$(cat "$G/tests.failing" "$G/system.failing" 2>/dev/null | sed 's/ > .*//' | sort -u | tr '\n' ',')" >/dev/null 2>&1
    A=$LANDER_GATE_LOGS/$(date +%Y%m%d-%H%M%S)-${MEMBERS[0]}; mkdir -p "$A" && cp "$G"/*.log "$A"/ 2>/dev/null; find "$LANDER_GATE_LOGS" -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + 2>/dev/null
    local headline="VERDICT agent-imp-${MEMBERS[0]} NOT_PUSHED agent-imp-${MEMBERS[0]} gate=${FAILGATE:-gates}${REDS:+ reds=$REDS} first=${FAILLINE:-} ${GATETIME:-}${NOTESNOTE:-}" v="" slow="" repro="" tailfile=$G/refusal.tail extra=()
    # The kept output and the runnable repro: written before the verdict names the commit, and kept beside the gate logs.
    log_tail "${FAILGATE:-gates}" >"$tailfile"
    if [ -s "$tailfile" ]; then cp "$tailfile" "$A/tail-40.log"; extra=(--tail-file "$tailfile"); else tailfile=""; fi
    repro=$(repro_command "${FAILGATE:-gates}")
    v="$headline${repro:+ repro=$repro}"
    [ -n "${GATETIME:-}" ] && { gate_record "$v" ${extra[@]+"${extra[@]}"} >"$G/gate.out" 2>&1; slow=$(grep -v '^GATE_RECORD ' "$G/gate.out" | head -1); cat "$G/gate.out"; }
    # `repro=<sha> <command>` ends the line (gates.ts reads the command as everything after the sha), so the words that
    # follow it, the Mac-only frames note on a Linux lander and the SLOW note, go before it: the printed refusal keeps
    # the repro a helper can paste, and `backfill --log` rereads the same line.
    echo "$headline$FRAMESNOTE${slow:+; $slow}${repro:+ repro=$repro}"
    return
  fi
  # Bisect: a red batch of N costs about log2(N) more gate runs to find the culprit, and every other half still lands.
  # Each passing half prints its own LANDED; the queue pushes them in order and re-gates whatever main moved under.
  local ms=("${MEMBERS[@]}") half=$(( ${#MEMBERS[@]} / 2 ))
  echo "BATCH_FAILED gate=${FAILGATE:-gates} ${FAILLINE:-}; bisecting ${#MEMBERS[@]} into ${half}+$(( ${#MEMBERS[@]} - half ))"
  land "${ms[@]:0:$half}"
  land "${ms[@]:$half}"
}

# `LAND_SOURCE_ONLY=1`: define the functions and stop (tooling/land-line's gate replay sources this file).
[ "${LAND_SOURCE_ONLY:-0}" = 1 ] && return 0 2>/dev/null
# One landing per host at a time: two would share the staging worktree and the gate logs.
until mkdir /tmp/land-git.lock 2>/dev/null; do
  holder=$(cat /tmp/land-git.lock/pid 2>/dev/null)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf /tmp/land-git.lock; continue; fi
  sleep 15
done
echo $$ > /tmp/land-git.lock/pid
trap 'rm -rf /tmp/land-git.lock' EXIT
echo "=== $(date '+%F %T') git-batch $*"
land "$@"
