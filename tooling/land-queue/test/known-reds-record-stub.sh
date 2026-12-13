#!/usr/bin/env bash
# known-reds-record-stub.sh [<land-git.sh>]: triage answers "is this test red on main?" from main-check's recorded full
# run (2026-12-08, tooling/land-queue/README.md), not by reinstalling and rerunning every failing file in
# a worktree at origin/main (4 min in one gate). `record_answer` reads `<test map>/sha` and the `failed` flag in
# `<test map>/results.json`; a file recorded green cannot be red on main, one recorded red is, and only a file no record
# saw, or one a landing touched since that sha, still runs in the worktree. Runs the real `known_reds` against a fake
# checkout and a fake pnpm. Pass a path to check an older lander: against the pre-record script the first cases fail.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$SETUPDIR/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
printf 'base\n' >f-green.test.ts && printf 'base\n' >f-red.test.ts && printf 'base\n' >f-touched.test.ts && printf 'base\n' >f-guard.test.ts && printf 'base\n' >README
# record_answer runs plugins/integration-queue's base-reds from the staged tree: link the real plugin (its node_modules).
mkdir -p plugins && ln -s "$REPO/plugins/integration-queue" plugins/integration-queue
git add -A && git commit -qm 'recorded run' && git remote add origin "$T/origin.git" && git push -q origin main
RECORD=$(git rev-parse HEAD)
# A later main: a landing touched f-touched.test.ts, so the recorded answer for that one file is stale, and a direct push
# added a file the tree guard f-guard.test.ts reads without its own source moving (2026-12-13: core-commands.test.ts).
printf 'landed\n' >>f-touched.test.ts && printf 'new\n' >command.ts && git add -A && git commit -qm 'a landing touched one test' && git push -q origin main
MAIN=$(git rev-parse HEAD); git update-ref refs/remotes/origin/main "$MAIN"
bash "$SETUPDIR/setup-lander.sh" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin"
# main-check's record of the whole unit project at RECORD: one file passed, one failed, the third did not exist yet.
printf '%s\n' "$RECORD" >"$T/x/map/sha"
cat >"$T/x/map/results.json" <<'EOF'
{"projects":{"unit":{"files":{"f-green.test.ts":{"failed":false,"duration":1000},"f-red.test.ts":{"failed":true,"duration":2000},"f-guard.test.ts":{"failed":false,"duration":1000}}}}}
EOF
# What each file loaded and read on that run (dependencies.json, traced reads.json), and the tree guards.
cat >"$T/x/map/dependencies.json" <<'EOF'
{"projects":{"unit":{"modules":["f-green.test.ts","f-red.test.ts","f-touched.test.ts","f-guard.test.ts"],"files":{"f-green.test.ts":{"deps":[0]},"f-red.test.ts":{"deps":[1]},"f-touched.test.ts":{"deps":[2]},"f-guard.test.ts":{"deps":[3]}}}}}
EOF
cat >"$T/x/map/reads.json" <<'EOF'
{"version":1,"files":{"f-green.test.ts":{"read":[],"listed":[],"probed":[]},"f-red.test.ts":{"read":[],"listed":[],"probed":[]},"f-touched.test.ts":{"read":[],"listed":[],"probed":[]},"f-guard.test.ts":{"read":[],"listed":[],"probed":[]}}}
EOF
printf 'f-guard.test.ts\n' >"$T/x/map/tree-guards.txt"
# The carried list: rows from an older main, one per file, so a green file's row has to go and a red file's has to stay.
known_reds_file() { printf 'main %s 2026-12-08 10:00:00\nchecked *\nred f-green.test.ts > old green test\nred f-red.test.ts > red test\n' "$RECORD" >"$T/x/known-reds.txt"; }
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
# The worktree rerun: write down what it was handed (and claim a finished vitest summary, so the checked lines are written).
printf '%s\n' "\$*" >>"$T/pnpm-args"
printf ' Test Files  1 passed (1)\n'
exit 0
EOF
chmod +x "$T/bin/pnpm"
run_triage() { # run_triage → RERUNARGS, KR, REDS
  rm -rf "$G"/* "$T/pnpm-args"
  printf 'f-green.test.ts > a new test\nf-red.test.ts > red test\nf-touched.test.ts > t\nf-guard.test.ts > g\n' >"$T/ids.failing"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    known_reds "$2"
    cp "$KR" "'"$T"'/known-reds.out"; cp "$G/reds.main" "'"$T"'/reds.main"; cp "$G/main-record.txt" "'"$T"'/record.out"' _ "$LG" "$T/ids.failing" >"$T/out" 2>&1
  RERUNARGS=$(grep -h 'exec vitest' "$T/pnpm-args" 2>/dev/null | tail -1); KR=$(cat "$T/known-reds.out" 2>/dev/null); REDS=$(cat "$T/reds.main" 2>/dev/null); RECORDED=$(cat "$T/record.out" 2>/dev/null)
}
known_reds_file
run_triage
check "a file the record ran green is answered, not rerun" 'grep -qxF "green f-green.test.ts" "$T/record.out" && grep -qxF "checked f-green.test.ts" <<<"$KR" && ! grep -q f-green <<<"$RERUNARGS"'
check "a file the record ran red is answered, not rerun" 'grep -qxF "red f-red.test.ts" "$T/record.out" && grep -qxF "checked f-red.test.ts" <<<"$KR" && ! grep -q f-red <<<"$RERUNARGS"'
check "only the file a landing touched and the tree guard rerun" '[ "$(grep -o "[^ ]*\.test\.ts" <<<"$RERUNARGS" | sort | tr "\n" " ")" = "f-guard.test.ts f-touched.test.ts " ]'
check "a tree guard recorded green on an older main is asked again, not answered" 'grep -qxF "unknown f-guard.test.ts" "$T/record.out"'
check "a carried row whose file the record ran green is dropped from reds.main" '! grep -qxF "f-green.test.ts > old green test" <<<"$REDS"'
check "a carried row whose file the record ran red stays main's" 'grep -qxF "f-red.test.ts > red test" <<<"$REDS"'
check "the record answers one line per file" '[ "$(wc -l <"$T/record.out" | tr -d " ")" = 4 ]'
printf 'info: record\n%s\n' "$RECORDED"
# A tip main-check has not recorded yet: no sha, so every file is a question again (today's path, unchanged).
rm -f "$T/x/map/sha"
known_reds_file
run_triage
check "without a record every failing file reruns on main" '[ "$(grep -o "[^ ]*\.test\.ts" <<<"$RERUNARGS" | sort -u | tr "\n" " ")" = "f-green.test.ts f-guard.test.ts f-red.test.ts f-touched.test.ts " ]'
check "without a record a finished rerun checks its files" 'grep -qxF "checked f-touched.test.ts" <<<"$KR"'
# A corrupt record answers nothing rather than guessing.
printf 'not json\n' >"$T/x/map/results.json"; printf '%s\n' "$RECORD" >"$T/x/map/sha"
known_reds_file
run_triage
check "a record that does not decode reruns instead of guessing" '[ "$(grep -o "[^ ]*\.test\.ts" <<<"$RERUNARGS" | sort -u | tr "\n" " ")" = "f-green.test.ts f-guard.test.ts f-red.test.ts f-touched.test.ts " ]'
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- record"; cat "$T/record.out" 2>/dev/null; echo "--- reds"; cat "$T/reds.main" 2>/dev/null; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
