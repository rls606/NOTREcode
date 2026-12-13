#!/usr/bin/env bash
# setup-lander-stub.sh: the config writer. It refuses a lander config without its required paths, writes every key the
# consumers read (vitestCacheDir, shard hosts, rerun keys), and writes a queue config whose host order is the failover
# order — including a host whose dirs live elsewhere (nothing derives from a home directory).
set -u
S=$(cd "$(dirname "$0")/.." && pwd)/setup-lander.sh
T=$(mktemp -d); export T; trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { if eval "$2"; then echo "ok   $1"; pass=$((pass+1)); else echo "FAIL $1"; fail=$((fail+1)); fi; }
! bash "$S" --config "$T/l.conf" --clone "$T/c" >/dev/null 2>&1
ok "a lander config without its required paths is refused" '[ $? = 0 ]'
bash "$S" --config "$T/lander.conf" --clone "$T/elsewhere/clone" --wt "$T/elsewhere/wt/_lander" --main-wt "$T/elsewhere/wt/_lander-main" \
  --gates "$T/elsewhere/gates" --gate-logs "$T/elsewhere/gate-logs" --test-map "$T/elsewhere/test-map" \
  --known-reds "$T/elsewhere/known-reds.txt" --flakes "$T/elsewhere/flakes.txt" --gates-file "$T/elsewhere/gates.jsonl" \
  --shard-hosts "$T/elsewhere/shard-hosts.tsv" --vitest-cache "$T/elsewhere/vitest-cache" \
  --shard-remote-path '$HOME/.nix-profile/bin:/opt/my dir/bin' --path "$T/elsewhere/bin" >/dev/null
got() { ( . "$T/lander.conf"; eval "printf %s \"\$$1\"" ); }
ok "the lander config carries the dirs-elsewhere layout" '[ "$(got LANDER_CLONE)" = "$T/elsewhere/clone" ] && [ "$(got LANDER_WT)" = "$T/elsewhere/wt/_lander" ]'
ok "vitestCacheDir is written and exported by name" '[ "$(got LANDER_VITEST_CACHE_DIR)" = "$T/elsewhere/vitest-cache" ]'
ok "the shard hosts list is a config key" '[ "$(got LANDER_SHARD_HOSTS)" = "$T/elsewhere/shard-hosts.tsv" ]'
ok "a remote PATH keeps its \$HOME literal and its spaces (it expands on the shard host)" '[ "$(got LANDER_SHARD_REMOTE_PATH)" = "\$HOME/.nix-profile/bin:/opt/my dir/bin" ] && [ "$(got LANDER_PATH)" = "$T/elsewhere/bin" ]'
ok "an optional key left out is not written" '! grep -q LANDER_CACHE_ENV "$T/lander.conf"'
bash "$S" --queue --config "$T/landq.conf" --fleet "$T/fleet" --state "$T/state" --repo "$T/repo" --checkout "$T/checkout" \
  --main-check "$T/fleet/main-check.sh" --never "wsl-box wsl-box" \
  --host "elsewhere,ssh=elsewhere,config=/srv/lander.conf,cmd=bash /srv/run-land-git.sh" --host "local,config=$T/lander.conf" >/dev/null
ok "the queue config keeps the host order (failover order)" '[ "$(grep "^host " "$T/landq.conf" | awk "{print \$2}" | cut -d, -f1 | tr "\n" " ")" = "elsewhere local " ]'
ok "a host names its own lander config and command" 'grep -q "^host elsewhere,ssh=elsewhere,config=/srv/lander.conf,cmd=bash /srv/run-land-git.sh" "$T/landq.conf"'
ok "the queue paths are explicit keys" '( eval "$(grep -v "^host " "$T/landq.conf")"; [ "$fleet|$state|$repo|$checkout|$never" = "$T/fleet|$T/state|$T/repo|$T/checkout|wsl-box wsl-box" ] )'
echo "pass=$pass fail=$fail"; [ $fail = 0 ]
