#!/usr/bin/env bash
# main-system-stub.sh [<main-system.sh>]: the nightly system run on main. A complete run records main's system reds,
# merges them into every lander's known reds (never a when=unreachable host) and names the new ones; the same main is
# not run twice; an incomplete run changes nothing. Fake node/pnpm/ssh/dshx stand in for test:remote and the landers
# (ssh runs the remote script here, against lander.conf files in this folder); nothing leaves this folder.
set -u
MS=${1:-$(cd "$(dirname "$0")/.." && pwd)/main-system.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$T/origin.git"
git init -q -b main "$T/src" && git -C "$T/src" commit -q --allow-empty -m one && git -C "$T/src" push -q "$T/origin.git" main
MAIN=$(git -C "$T/src" rev-parse HEAD)
git init -q --bare "$T/push.git" && git -C "$T/push.git" remote add origin "$T/origin.git"
mkdir -p "$T/fleet" "$T/bin"
REAL_NODE=$(command -v node)
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
[ "\$1" = -e ] && exec "$REAL_NODE" "\$@"
echo "node \$*" >>"$T/calls"
case \$(cat "$T/scenario") in
  red) printf '%s\n' '[w1]  FAIL  |system| apps/web/test/onboarding.system.test.ts > onboarding > opens the wizard 812ms' \
    '[w1]       Tests  1 failed | 9 passed (10)' '[w2]  FAIL  |system| apps/tui/test/boot.system.test.ts > boots [ apps/tui/test/boot.system.test.ts ]' \
    '[w2]       Tests  1 failed | 9 passed (10)' '  [stderr] {"event":"failed-case","project":"system","file":"apps/web/test/onboarding.system.test.ts","test":"onboarding > opens the wizard"}' '[remote] system: 2 shards on w1, w2' '[remote] verdict for system:' '[remote]   1/2  w1  red' '[remote]   2/2  w2  red'; exit 1 ;;
  timeout) printf '%s\n' '[w1] {"event":"failed-case","project":"system","file":"apps/web/test/docks.system.test.ts","test":"docks > moves a \\"thread\\""}' \
    '  [stderr] {"event":"failed-case","project":"system","file":"apps/web/test/docks.system.test.ts","test":"docks > moves a \\"thread\\""}' \
    '[remote] system: 2 shards on w1, w2' '[remote] shard 1/2 on w1: timed out in 1809.8s' '[remote] verdict for system:' '[remote]   1/2  w1  -  timed out'; exit 1 ;;
  half) printf '%s\n' '[w1]       Tests  10 passed (10)' '[remote] system: 2 shards on w1, w2' '[remote] verdict for system:'; exit 1 ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/pnpm"
printf '#!/usr/bin/env bash\necho "dshx $*" >>"%s/calls"\n' "$T" >"$T/bin/dshx"
# ssh: the alias is logged, the remote script runs here with this ssh's stdin.
printf '#!/usr/bin/env bash\nwhile [ "${1#-}" != "$1" ]; do shift 2; done\necho "ssh $1" >>"%s/calls"; shift\nbash -c "$*"\n' "$T" >"$T/bin/ssh"
chmod +x "$T/bin/"*
for l in l1 l2 l3; do printf 'LANDER_KNOWN_REDS=%s/kr-%s\n' "$T" "$l" >"$T/$l.conf"; done
printf 'main %s 2026-12-13 00:00:00\nchecked *\nred plugins/x/test/old.test.ts > old\n' "$MAIN" >"$T/kr-l1"
printf 'main 0000 2026-12-12 00:00:00\nchecked *\n' >"$T/kr-l2"
run() { (cd "$T" && PATH="$T/bin:$PATH" LANDQ_CONFIG=${1-$T/landq.conf} bash "$MS" >"$T/out" 2>&1; echo $? >"$T/rc"); }

run ""
check "no landq.conf: exit 78 naming setup-lander" '[ "$(cat "$T/rc")" = 78 ] && grep -q "setup-lander.sh --queue" "$T/out"'
bash "$SETUPDIR/setup-lander.sh" --queue --config "$T/landq.conf" --fleet "$T/fleet" --state "$T/state" --repo "$T/push.git" \
  --main-check-leads lead-session --main-check-notify "$T/notify.log" \
  --host "l1,ssh=a1,config=$T/l1.conf" --host "l2,config=$T/l2.conf" --host "l3,config=$T/l3.conf,when=unreachable" >/dev/null
echo red >"$T/scenario"; run
R1='apps/tui/test/boot.system.test.ts > boots' R2='apps/web/test/onboarding.system.test.ts > onboarding > opens the wizard'
check "a complete run records main's system reds, ids clean" '[ "$(cat "$T/rc")" = 0 ] && [ "$(cat "$T/fleet/main-system/reds.txt")" = "$(printf "%s\n%s" "$R1" "$R2")" ]'
check "it ran test:remote system in its own worktree of the queue repo at main's tip" 'grep -q "^node --run test:remote -- system" "$T/calls" && [ "$(git -C "$T/fleet/main-system/wt" rev-parse HEAD)" = "$MAIN" ]'
check "every lander's known reds gain them and keep their rows" 'grep -qxF "red $R2" "$T/kr-l1" && grep -qxF "red plugins/x/test/old.test.ts > old" "$T/kr-l1" && grep -qxF "red $R1" "$T/kr-l2" && head -1 "$T/kr-l2" | grep -q "^main 0000"'
check "checked <file> only where the list is on this main" 'grep -qxF "checked apps/tui/test/boot.system.test.ts" "$T/kr-l1" && ! grep -q "^checked apps" "$T/kr-l2"'
check "a when=unreachable host is no lander, and the ssh alias is used" '[ ! -e "$T/kr-l3" ] && grep -qx "ssh a1" "$T/calls" && grep -qx "ssh l2" "$T/calls"'
check "the new reds reach the leads, the notify log and land-queue.log" 'grep -q "^dshx comm send .*lead-session" "$T/calls" && grep -c "MAIN-RED (system)" "$T/notify.log" | grep -qx 2 && grep -q "main-system ${MAIN:0:12}: 2 red, 2 new" "$T/fleet/land-queue.log"'
: >"$T/calls"; run
check "the same main is not run twice" '[ "$(cat "$T/rc")" = 0 ] && grep -q "already checked" "$T/out" && ! grep -q "^node" "$T/calls"'
cp "$T/kr-l2" "$T/kr-l2.before"; echo half >"$T/scenario"; : >"$T/calls"
(cd "$T" && PATH="$T/bin:$PATH" LANDQ_CONFIG=$T/landq.conf MAIN_SYSTEM_FORCE=1 bash "$MS" >"$T/out" 2>&1; echo $? >"$T/rc")
check "an incomplete run (1 of 2 shard summaries) changes nothing and says so" '[ "$(cat "$T/rc")" = 1 ] && grep -q "INCOMPLETE (rc=1, 1 of 2" "$T/out" && cmp -s "$T/kr-l2" "$T/kr-l2.before" && grep -c . "$T/fleet/main-system/reds.txt" | grep -qx 2'
git -C "$T/src" commit -q --allow-empty -m two && git -C "$T/src" push -q "$T/origin.git" main; MAIN2=$(git -C "$T/src" rev-parse HEAD)
echo timeout >"$T/scenario"; : >"$T/calls"; run
R3='apps/web/test/docks.system.test.ts > docks > moves a "thread"'
check "a timed-out run still records the reds it printed, once, and keeps the known ones" '[ "$(cat "$T/rc")" = 0 ] && grep -q PARTIAL "$T/out" && grep -qxF "$R3" "$T/fleet/main-system/reds.txt" && grep -qxF "$R1" "$T/fleet/main-system/reds.txt" && [ "$(grep -c . "$T/fleet/main-system/reds.txt")" = 3 ] && grep -qxF "red $R3" "$T/kr-l2"'
check "a partial run leaves that main to run again" '[ "$(cat "$T/fleet/main-system/last-sha")" = "$MAIN" ] && : >"$T/calls" && run && grep -q "^node --run" "$T/calls"'
check "the lock is released" '[ ! -d "$T/fleet/main-system/.lock" ]'
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- calls"; cat "$T/calls"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
