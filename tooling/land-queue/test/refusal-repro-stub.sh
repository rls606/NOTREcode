#!/usr/bin/env bash
# refusal-repro-stub.sh: every refusal carries a runnable repro and the failing log's tail (2026-12-08,
# tooling/land-queue/README.md — land's `repro: <commit> <command>` plus its 8 KB kept output). A refused
# line must print `repro=<sha> <command>` (the exact red step, runnable in a checkout of that sha) and leave the last 40
# lines of its log in the gate record and in `landq.sh status --json`, so a helper fixes it without an ssh roundtrip.
# Runs the real `land()` refusal path against a fake checkout and the real gates-main recorder.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
WS=$(cd "$(dirname "$LG")/../.." && pwd)
GM=$WS/tooling/land-queue/gates-main.ts
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$T/origin.git"
git init -q -b main "$T/work" && cd "$T/work" || exit 1
mkdir -p apps/web/test && echo base >apps/web/test/a.test.ts && git add -A && git commit -qm base \
  && git remote add origin "$T/origin.git" && git push -q origin main
base=$(git rev-parse HEAD)
bash "$(dirname "$LG")/setup-lander.sh" --config "$T/conf/lander.conf" --clone "$T/work" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$T/gates" "$T/x" "$T/logs" && : >"$T/gates/tests.failing" && : >"$T/gates/system.failing" && : >"$T/gates/reds.main"
# A failing log shaped like vitest's: 100 numbered lines, then the FAIL line the verdict names.
{
  for i in $(seq 1 100); do echo "log line $i"; done
  echo " FAIL  apps/web/test/a.test.ts > the picker > draws one header 12ms"
  echo "      AssertionError: expected 2 to be 1"
  echo " Test Files  1 failed | 3 passed (4)"
} >"$T/gates/tests.log"
echo 1 >"$T/gates/tests.rc"; echo 130 >"$T/gates/tests.secs"; : >"$T/gates/select.note"
# A refusal: the real land() path, with the real gates-main recorder but a stub stage()/gates() so no checkout is gated.
refuse() { # refuse <gate> [<failing test>] → one refusal, everything the lander printed
  STUB_GATE=$1 STUB_LINE=${2:-} LAND_SOURCE_ONLY=1 LAND_W=$T/work LAND_G=$T/gates LANDQ_TOKEN=tok bash -c '
    . "$1"
    stage() { MEMBERS=(one); TESTS=""; }
    gates() { GATETIME="gate 1m10s (install 1 typecheck 2 lint 1 fmt 1 regen 1 map 1 features 1 tests 60 system 1 s; cache hits 0; unit selected 1 (record))"; TESTNOTE=""; FAILGATE=$STUB_GATE; FAILLINE=$STUB_LINE; return 1; }
    gate_record() { local line=$1; shift; ( cd "'"$WS"'" && node tooling/land-queue/gates-main.ts record --file "'"$T"'/gates.jsonl" --gates-dir "'"$T"'/gates" --members one --line "$line" ${@+"$@"} ); }
    land one' _ "$LG" 2>&1
}
out=$(refuse tests "apps/web/test/a.test.ts > the picker > draws one header")
sha=$(git -C "$T/work" rev-parse HEAD)
check "a refused line names its gate and failing test" 'echo "$out" | grep -q "gate=tests first=apps/web/test/a.test.ts"'
check "a refusal carries repro=<sha> <command> with that sha" 'echo "$out" | grep -Eq "^VERDICT agent-imp-one NOT_PUSHED .* repro=$sha "'
check "the repro command is the exact red step for that test file" 'echo "$out" | grep -q "repro=$sha pnpm install --frozen-lockfile && pnpm exec vitest run --project unit --maxWorkers="'
check "the repro names the failing test file, not the whole suite" 'echo "$out" | grep -q "repro=.* --maxWorkers=[0-9]* apps/web/test/a.test.ts$"'
check "the last 40 lines of the failing log are kept beside the gate logs" '[ -s "$T/logs"/*/tail-40.log ] || ls "$T/logs"/*/tail-40.log >/dev/null 2>&1'
check "the kept tail is exactly the last 40 lines, never the head" 'f=$(ls "$T/logs"/*/tail-40.log 2>/dev/null | head -1); [ -n "$f" ] && [ "$(wc -l <"$f" | tr -d " ")" = 40 ] && grep -qx "log line 100" "$f" && ! grep -q "log line 60" "$f"'
check "the kept tail carries the assertion" 'grep -q "AssertionError: expected 2 to be 1" "$T/logs"/*/tail-40.log 2>/dev/null'
check "the gate record carries repro{sha,run}" 'grep -q "\"repro\":{\"sha\":\"$sha\",\"run\":\"pnpm install --frozen-lockfile && pnpm exec vitest run --project unit" "$T/gates.jsonl"'
check "the gate record carries the kept tail, last line first" 'grep -q "\"tail\":\"log line 64" "$T/gates.jsonl" && grep -q "Test Files  1 failed" "$T/gates.jsonl"'
# `landq.sh status --json` carries the same two fields: it mirrors gates.jsonl and splices the record it finds there.
mkdir -p "$T/fleet/landq" "$T/fleet/state"
cp "$T/gates.jsonl" "$T/fleet/landq/gates.jsonl"
printf '%s\t%s\t%s\t%s\t%s\n' 250 "2026-12-08 16:30:52" one refused "agent-imp-one gate=tests first=apps/web/test/a.test.ts" >"$T/fleet/landq/ledger.tsv"
printf 'fleet=%s\nstate=%s\nrepo=%s\ncheckout=%s\n' "$T/fleet" "$T/fleet/state" "$T/fleet/git" "$WS" >"$T/q.conf"
json=$(LANDQ_CONFIG=$T/q.conf LANDQ_LANDERS=fake bash "$(dirname "$LG")/landq.sh" status --json)
check "landq.sh status --json is one JSON object" 'echo "$json" | node -e "let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>JSON.parse(s))"'
check "landq.sh status --json carries the refusal's repro" 'echo "$json" | grep -q "\"repro\":{\"sha\":\"$sha\",\"run\":\"pnpm install --frozen-lockfile && pnpm exec vitest run --project unit"'
check "landq.sh status --json carries the refusal's kept tail" 'echo "$json" | grep -q "\"tail\":\"log line 64" && echo "$json" | grep -q "Test Files  1 failed"'
check "an entry with no gate record stays as it was, without the fields" '! echo "$json" | grep -q "\"repro\":null"'
# A static red reproduces with the project's own command, not a vitest call.
out=$(refuse lint)
check "a static red's repro is that step's command" 'echo "$out" | grep -q "repro=$sha pnpm install --frozen-lockfile && node --run lint$"'
check "a gate with no log keeps no tail" '[ ! -s "$T/gates/refusal.tail" ]'
echo "--- $pass ok, $fail failed"
[ "$fail" = 0 ]
