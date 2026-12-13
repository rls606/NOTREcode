#!/usr/bin/env bash
# landq.sh — the fleet's landing queue, a launcher for plugins/integration-queue/src/landing-ledger-main.ts.
#
#   landq.sh enqueue <branch>... [--by <who>]   queue lines (pushed fleet branches); prints `QUEUED <seq> <branch>`
#   landq.sh status [--json] [--all]            queued and running entries, the consumer, the lander it picked
#   landq.sh cancel <seq|branch>                cancel a queued entry (a running one finishes its gate)
#   landq.sh wait <seq> [--timeout <s>]         block until the entry is pushed, refused, cancelled or failed
#   landq.sh run                                the consumer: drain the queue through land-git.sh on the landers
#   landq.sh unlock                             remove a consumer lock whose owner is gone, unreachable or silent
#   landq.sh stats [args]                       gate times, through landq.conf's stats_cmd
#   landq.sh landers                            probe each candidate and print whether it can land, and why not
#   landq.sh system-run                         one system-test run on main, sharded (tooling/land-queue/main-system.sh)
#
# Everything the queue does lives in that TypeScript tool (the plugin README, "The landing queue CLI"); this file only
# finds it. LANDQ_CONFIG names landq.conf (default: beside this script, written by tooling/land-queue/setup-lander.sh
# --queue); its `checkout=` key, or LANDQ_CHECKOUT, is a main checkout with its dependencies installed. `run` execs node,
# so the consumer lock names node's pid.
set -uo pipefail
self=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")
CONF=${LANDQ_CONFIG:-$(dirname "$self")/landq.conf}
[ -f "$CONF" ] || { echo "landq: no $CONF: write it with tooling/land-queue/setup-lander.sh --queue --config $CONF --checkout <main checkout> …" >&2; exit 78; }
checkout=${LANDQ_CHECKOUT:-}
if [ -z "$checkout" ]; then
  line=$(grep -m1 '^checkout=' "$CONF") && eval "conf_$line" && checkout=${conf_checkout:-}
fi
main=${checkout:+$checkout/plugins/integration-queue/src/landing-ledger-main.ts}
[ -n "$main" ] && [ -f "$main" ] || {
  echo "landq: no main checkout (${checkout:-unset}): add one with tooling/land-queue/setup-lander.sh --queue --config $CONF --checkout <dir> … (or set LANDQ_CHECKOUT)" >&2
  exit 78
}
export LANDQ_CONFIG=$CONF LANDQ_LAUNCHER=$self
[ $# = 0 ] && set -- status
[ "${1:-}" = run ] && exec node "$main" --conf "$CONF" run --pid "$$"
[ "${1:-}" = system-run ] && { shift; exec bash "$checkout/tooling/land-queue/main-system.sh" "$@"; }
exec node "$main" --conf "$CONF" "$@"
