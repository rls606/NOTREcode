#!/usr/bin/env bash
# main-system.sh: the nightly SYSTEM project on main (lead for the owner, 2026-12-13: the onboarding reds sat unseen on
# main for a week, because main-check runs only the unit project and nothing ran the system tests after a push). Once a
# night (cron on the queue host) it checks out main's tip in its own worktree of the queue's bare repo, runs
# `node --run test:remote -- system` there (sharded over the fleet test workers; this host only packs and ships the
# snapshot), and on a complete run:
#   - writes the red test ids to <fleet>/main-system/reds.txt (main-check carries them into every known-reds rebuild),
#   - merges them into every lander's known reds as `red <id>` (plus `checked <file>` when that list is already on this
#     main), so a gate counts them as already-red-on-main instead of new,
#   - logs one summary line to <fleet>/land-queue.log and, on a NEW red, messages main_check_leads and appends to
#     main_check_notify, as main-check does for the unit project.
# An incomplete run (a shard without vitest's summary, no verdict, a timeout) still records the reds it printed, but
# only adds to the known list (it proves nothing green) and leaves that main to run again; with no red read it changes
# nothing. Shards get MAIN_SYSTEM_SHARD_MINUTES (120) through NOTRECODE_TEST_REMOTE_SHARD_MINUTES.
# One run at a time; a main whose run completed is skipped unless MAIN_SYSTEM_FORCE=1.
#
# Locations come from landq.conf (LANDQ_CONFIG; tooling/land-queue/setup-lander.sh --queue): fleet, repo, every `host`
# line with a config= (a when=unreachable host is no lander), main_check_leads, main_check_notify, and the optional
# main_system_workers (a test-workers.json for test:remote; else NOTRECODE_TEST_REMOTE_WORKERS from the environment).
set -uo pipefail
CONF=${LANDQ_CONFIG:-}
fail() { echo "main-system: $1; known reds NOT refreshed. $2"; exit 78; }
[ -f "$CONF" ] || fail "no landq.conf (LANDQ_CONFIG='$CONF')" "Write it with tooling/land-queue/setup-lander.sh --queue."
conf_fleet="" conf_repo="" conf_main_check_leads="" conf_main_check_notify="" conf_main_system_workers=""
while IFS= read -r line || [ -n "$line" ]; do
  case $line in fleet=* | repo=* | main_check_leads=* | main_check_notify=* | main_system_workers=*) eval "conf_$line" ;; esac
done <"$CONF"
FLEET=$conf_fleet R=$conf_repo LEADS=$conf_main_check_leads NOTIFY=$conf_main_check_notify WORKERS=$conf_main_system_workers
SETUP="tooling/land-queue/setup-lander.sh --queue --config $CONF"
[ -d "$FLEET" ] || fail "no fleet folder ($CONF fleet=)" "Rewrite it: $SETUP --fleet <dir> …"
git --git-dir="$R" rev-parse --git-dir >/dev/null 2>&1 || fail "repo '$R' is not a git dir ($CONF repo=)" "Rewrite it: $SETUP --repo <bare repo>"
[ -z "$WORKERS" ] || [ -f "$WORKERS" ] || fail "main_system_workers '$WORKERS' is not a file" "Point it at a test-workers.json (tooling/test-remote/README.md)."
cd "$FLEET" || exit 1
OUT=main-system; mkdir -p "$OUT"
mkdir "$OUT/.lock" 2>/dev/null || { echo "main-system: a run holds $FLEET/$OUT/.lock; this one stops"; exit 0; }
trap 'rmdir "$OUT/.lock"' EXIT
log() { printf '%s\n' "$1"; printf '%s %s\n' "$(date '+%F %T')" "$1" >>land-queue.log; }

git --git-dir="$R" fetch -q origin main 2>/dev/null || fail "fetch origin main failed in $R" "Check the bare repo's origin remote."
sha=$(git --git-dir="$R" rev-parse FETCH_HEAD)
if [ "$(cat "$OUT/last-sha" 2>/dev/null)" = "$sha" ] && [ "${MAIN_SYSTEM_FORCE:-0}" != 1 ]; then echo "main-system: main ${sha:0:12} already checked"; exit 0; fi
start=$(date +%s); echo "=== $(date '+%F %T') main-system $sha"
W=$PWD/$OUT/wt
[ -d "$W" ] || git --git-dir="$R" worktree add -f -q --detach "$W" "$sha" || fail "worktree $W could not be added" "Remove it (git --git-dir=$R worktree prune) and rerun."
( cd "$W" && git checkout -q -f --detach "$sha" && git clean -fdq -e node_modules -e .notrecode \
  && nice -n 10 pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1 ) || { log "main-system ${sha:0:12}: INCOMPLETE (checkout or install failed in $W), known reds kept"; exit 1; }
[ -z "$WORKERS" ] || { mkdir -p "$W/.notrecode" && cp "$WORKERS" "$W/.notrecode/test-workers.json"; }
RUN=$OUT/system-$sha.log
# 2026-12-13 proof on 442303cf: both shards of the whole system project hit test:remote's 30-minute shard timeout.
MIN=${MAIN_SYSTEM_SHARD_MINUTES:-120}
(cd "$W" && NOTRECODE_TEST_REMOTE_SHARD_MINUTES=$MIN nice -n 10 timeout "${MAIN_SYSTEM_TIMEOUT:-$((MIN * 60 + 900))}" node --run test:remote -- system) >"$RUN" 2>&1
rc=$?
# test:remote prefixes each shard's lines with `[<worker>] ` and repeats the tails as `  [stdout] `; one copy is enough.
sed 's/\x1b\[[0-9;]*m//g' "$RUN" >"$OUT/raw.log"
sed 's/^  \[std\(out\|err\)\] //; s/^\[[^]]*\] //' "$OUT/raw.log" >"$OUT/plain.log"
shards=$(sed -n 's/^\[remote\] system: \([0-9][0-9]*\) shards on .*/\1/p' "$OUT/raw.log" | tail -1)
# One vitest summary per shard, each under its worker's own prefix (one shard per worker).
summaries=$(grep -E '^\[[^]]+\] +Tests ' "$OUT/raw.log" | grep -v '^\[remote\]' | cut -d']' -f1 | sort -u | wc -l | tr -d ' ')
total=$(grep -E '^\[[^]]+\] +Tests ' "$OUT/raw.log" | grep -v '^\[remote\]' | sed -E 's/^[^]]*\] +Tests +//' | tr '\n' ';')
complete=1
if [ "$rc" = 124 ] || [ -z "$shards" ] || ! grep -q '^\[remote\] verdict for system' "$OUT/raw.log" || grep -q '^\[remote\]   .*unplaced' "$OUT/raw.log" \
  || [ "$summaries" -lt "$shards" ]; then complete=0; fi
# The reds: vitest's FAIL lines, plus the `failed-case` events the repo's reporter prints as each test fails, which a
# shard that later timed out still printed (the proof run named eight real reds before both shards timed out).
{ grep -E '^ FAIL ' "$OUT/plain.log" | sed -E 's/^ FAIL +(\|?[a-z]+\|? +)?//; s/ +\[ [^]]* \]$//; s/ +[0-9]+ms$//'
  grep '^{"event":"failed-case"' "$OUT/plain.log" | node -e 'for (const line of require("fs").readFileSync(0, "utf8").split("\n")) {
    try { const o = JSON.parse(line); if (typeof o.file === "string" && typeof o.test === "string") console.log(`${o.file} > ${o.test}`) } catch {} }'
} | grep -E '^[^ ]+\.test\.[cm]?[jt]sx?( > |$)' | sort -u >"$OUT/found.txt"
note=""
if [ "$complete" = 0 ]; then
  # A partial run proves its reds red, never the others green: the known list only grows, and the same main runs again.
  [ -s "$OUT/found.txt" ] || { log "main-system ${sha:0:12}: INCOMPLETE (rc=$rc, ${summaries:-0} of ${shards:-?} shard summaries, no red read; $FLEET/$RUN), known reds kept"; exit 1; }
  sort -u "$OUT/found.txt" "$OUT/reds.txt" 2>/dev/null >"$OUT/reds-$sha.txt"
  note=" PARTIAL (rc=$rc, ${summaries:-0} of ${shards:-?} shard summaries; known reds only grow, this main runs again)"
else
  if ! [ -s "$OUT/found.txt" ] && { [ "$rc" != 0 ] || echo "$total" | grep -q failed; }; then
    log "main-system ${sha:0:12}: the run failed (rc=$rc, $total) but no test id was read; known reds kept ($FLEET/$RUN)"
    exit 1
  fi
  cp "$OUT/found.txt" "$OUT/reds-$sha.txt"
fi
new=$(grep -vxF -f "$OUT/reds.txt" "$OUT/found.txt" 2>/dev/null || true)
[ -f "$OUT/reds.txt" ] || new=$(cat "$OUT/found.txt")
cp "$OUT/reds-$sha.txt" "$OUT/reds.txt.new" && mv "$OUT/reds.txt.new" "$OUT/reds.txt"
# Every lander's known reds: appended and deduplicated; `checked <file>` only when that list is on this very main.
sed -n 's/^host //p' "$CONF" | grep -v 'when=unreachable' | while IFS= read -r h; do
  name=${h%%,*}; alias=$(echo "$h" | tr ',' '\n' | sed -n 's/^ssh=//p'); config=$(echo "$h" | tr ',' '\n' | sed -n 's/^config=//p')
  [ -n "$config" ] || continue
  ssh -o ConnectTimeout=10 -o BatchMode=yes "${alias:-$name}" ". $(printf %q "$config") && K=\${LANDER_KNOWN_REDS:-} && [ -n \"\$K\" ] && mkdir -p \"\$(dirname \"\$K\")\" \
    && { cat \"\$K\" 2>/dev/null; while IFS= read -r id; do echo \"red \$id\"; [ \"\$(head -1 \"\$K\" 2>/dev/null | cut -d' ' -f2)\" = $sha ] && echo \"checked \${id%% > *}\"; done; } \
    | awk '!seen[\$0]++' >\"\$K.system\" && mv \"\$K.system\" \"\$K\"" <"$OUT/reds-$sha.txt" \
    || log "main-system ${sha:0:12}: known reds NOT merged on $name (ssh or LANDER_KNOWN_REDS in $config)"
done
if [ -n "$new" ]; then
  msg="main-system: NEW system red on main ${sha:0:12} (system project, fleet: $total):
$(echo "$new" | head -15)
Fix or quarantine today (AGENTS.md toolchain 9). Full log: $FLEET/$RUN"
  for s in $LEADS; do dshx comm send --quiet --principal main-system "$s" "$msg" >/dev/null 2>&1 || echo "LEAD_NOTICE_FAILED $s"; done
  [ -n "$NOTIFY" ] && printf '%s\n' "$new" | sed "s/^/$(date +%H:%M) MAIN-RED (system) /; s/\$/ after ${sha:0:12}/" >>"$NOTIFY"
fi
[ "$complete" = 1 ] && echo "$sha" >"$OUT/last-sha"
log "main-system ${sha:0:12}: $(wc -l <"$OUT/reds-$sha.txt" | tr -d ' ') red, $(printf '%s' "$new" | grep -c .) new, $(( $(date +%s) - start ))s, $total$note"
ls -t "$OUT"/system-*.log 2>/dev/null | tail -n +8 | while read -r f; do s=${f##*system-}; rm -f "$f" "$OUT/reds-${s%.log}.txt"; done
