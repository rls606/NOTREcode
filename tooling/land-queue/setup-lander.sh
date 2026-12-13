#!/usr/bin/env bash
# setup-lander.sh — writes the two config files nothing else guesses paths from. Run it on the host that will be a
# lander (or over ssh) for its `lander.conf`, and once on the queue host for its `landq.conf`. Every path is an explicit
# flag: no home, fleet folder or clone is assumed, and a file written once is what land-git, shard-unit, rerun-alone and
# landq read. Optional keys left unset mean "feature off" (e.g. no vitestCacheDir = no persistent cache).
#
#   setup-lander.sh --config <path> --clone <dir> --wt <dir> --main-wt <dir> --gates <dir> --gate-logs <dir> \
#     --test-map <dir> --known-reds <file> --flakes <file> --gates-file <file> --shard-hosts <file> \
#     [--vitest-cache <dir>] [--cache-env <file>] [--path <dirs prepended to PATH>] [--shard-remote-root <dir>] \
#     [--shard-remote-path <PATH on the shard hosts>] [--shard-remote-tmp <dir>] [--local-tmp <dir>] [--no-shard 1]
#     [--max-workers <n>] [--max-workers-under-load <n> [--load-limit <load1, default 16>]]
#
#   setup-lander.sh --queue --config <path> --fleet <dir> --state <dir> --repo <dir> --checkout <main checkout> \
#     [--delete-landed <file>] [--main-check <file> --main-check-wt <dir> --main-check-out <dir> [--main-check-reserve <regex>]
#     [--main-check-leads "<session> ..."] [--main-check-notify <file>]] [--main-system-workers <test-workers.json>] [--retake-main <command>] [--stats-cmd <command>] [--never "<host> ..."] [--origin <url>] \
#     --host <name>[,ssh=<alias>][,config=<lander.conf>][,when=unreachable][,cmd=<command>] ...   (one per candidate, in order)
set -uo pipefail
mode=lander
out=""; declare -A v=(); hosts=()
# kv <KEY> <flag>: one shell-quoted line, only when the flag was given; a `$` in a value stays literal (a remote PATH such
# as '$HOME/.nix-profile/bin' expands on the host that runs it, never on the one that reads the file).
kv() { [ -n "${v[$2]:-}" ] && printf '%s=%q\n' "$1" "${v[$2]}"; return 0; }
while [ $# -gt 0 ]; do
  case $1 in
    --queue) mode=queue; shift ;;
    --config) out=${2:?}; shift 2 ;;
    --host) hosts+=("${2:?}"); shift 2 ;;
    --*) key=${1#--}; v[$key]=${2:?}; shift 2 ;;
    *) echo "setup-lander: unknown argument $1" >&2; exit 64 ;;
  esac
done
[ -n "$out" ] || { echo "setup-lander: --config <path> is required" >&2; exit 64; }
if [ "$mode" = lander ]; then
  need="clone wt main-wt gates gate-logs test-map known-reds flakes gates-file shard-hosts"
  for k in $need; do [ -n "${v[$k]:-}" ] || { echo "setup-lander: --$k is required on a lander (run this on the host it describes)" >&2; exit 64; }; done
  mkdir -p "$(dirname "$out")"
  {
    echo "# lander.conf — written by setup-lander.sh $(date '+%F %T'); read by land-git.sh, shard-unit.sh, rerun-alone.sh."
    kv LANDER_CLONE clone; kv LANDER_WT wt; kv LANDER_MAIN_WT main-wt; kv LANDER_GATES gates; kv LANDER_GATE_LOGS gate-logs
    kv LANDER_TEST_MAP test-map; kv LANDER_KNOWN_REDS known-reds; kv LANDER_FLAKES flakes; kv LANDER_GATES_FILE gates-file
    kv LANDER_SHARD_HOSTS shard-hosts; kv LANDER_VITEST_CACHE_DIR vitest-cache; kv LANDER_CACHE_ENV cache-env; kv LANDER_PATH path
    kv LANDER_NO_SHARD no-shard; kv LANDER_MAX_WORKERS max-workers
    kv LANDER_MAX_WORKERS_UNDER_LOAD max-workers-under-load; kv LANDER_LOAD_LIMIT load-limit
    kv LANDER_SHARD_REMOTE_ROOT shard-remote-root; kv LANDER_SHARD_REMOTE_PATH shard-remote-path; kv LANDER_SHARD_REMOTE_TMP shard-remote-tmp
    kv LANDER_LOCAL_TMP local-tmp
  } >"$out"
  mkdir -p "$(dirname "${v[gates]}")" 2>/dev/null || true
  echo "setup-lander: wrote $out"
  exit 0
fi
need="fleet state repo checkout"; for k in $need; do [ -n "${v[$k]:-}" ] || { echo "setup-lander --queue: --$k is required" >&2; exit 64; }; done
[ ${#hosts[@]} -gt 0 ] || { echo "setup-lander --queue: at least one --host is required" >&2; exit 64; }
mkdir -p "$(dirname "$out")"
{
  echo "# landq.conf — written by setup-lander.sh $(date '+%F %T'); read by landq.sh. Hosts are candidates in order."
  kv fleet fleet; kv state state; kv repo repo; kv checkout checkout; kv delete_landed delete-landed; kv main_check main-check
  kv main_check_wt main-check-wt; kv main_check_out main-check-out; kv main_check_reserve main-check-reserve
  kv main_check_leads main-check-leads; kv main_check_notify main-check-notify; kv main_system_workers main-system-workers
  kv retake_main retake-main; kv stats_cmd stats-cmd; kv never never; kv origin origin
  for h in "${hosts[@]}"; do echo "host $h"; done
} >"$out"
echo "setup-lander: wrote $out ($(printf '%s\n' "${hosts[@]}" | wc -l | tr -d ' ') candidate(s))"
