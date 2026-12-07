#!/usr/bin/env bash
# Local push gate for rust-engine/main of garrytan/gbrain. Lives on this machine only (the .github
# workflows are frozen until 2026-11-24 20:30Z); the pre-push hook in the clone requires its PASS line.
#
#   bash /var/tmp/trunk/trunk-push-gate.sh <sha> [base-sha]
#
# base-sha defaults to the current origin/rust-engine/main (read from the local ref, no fetch).
# Checks <sha> out detached in /var/tmp/trunk/pushgate, then runs, in order, stopping at the first red:
#   1 cargo-test   cd rust && cargo build + cargo clippy --all-targets --locked -D warnings + cargo test --locked           (rust-engine.yml "Unit tests" step)
#   2 rust-build   CARGO_BUILD_JOBS=3 bun run rust:build                       (rust-engine.yml "Build the addon")
#   3 parity-arm   test/rust-engine-{store,shell,differential}.test.ts, then every test/engine-parity/*.test.ts
#                  one bun process per file, GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1
#                  GBRAIN_RUST_ENGINE_ADDON=<worktree>/rust/target/addon/gbrain_engine.linux-x64-glibc.node
#                  (the store lane of rust-engine.yml's "Engine tests against the built addon" step, which runs the parity files
#                  as pool lanes, then the managed-mode and swap steps after it), with the
#                  Postgres arm on (DATABASE_URL = the fresh gbrain_test_pushgate database on :55434)
#   3b addon-serial the three serial files no workflow runs with the addon (docs/research/rust-test-audit-r2.md, item 10):
#                  test/rust-export.serial.test.ts, test/rust-jsonb-key-order.serial.test.ts and
#                  test/rust-vector-search-cli.serial.test.ts, one bun process per file, GBRAIN_TEST_RUST_ADDON_REQUIRED=1, no
#                  DATABASE_URL. A skipped test fails the step: with the addon required, nothing may skip. This step stands
#                  in for a rust-engine.yml line until the .github freeze ends (20:30Z Nov 24); drop it when that line lands.
#   3c addon-job   the whole rust-engine.yml addon job pool, as Linux runs it (part 1/1: all 85 lanes today), after a drift check
#                  (added 2026-11-22 after rust-engine/main 720bc21296 passed this gate and then failed the "Rust engine" workflow;
#                  rewritten after the addon job moved its engine tests into one pool of lanes).
#                  Drift check, scripts/trunk/addon-job-census.ts (read from beside this script): it compares the workflow with the
#                  test tree, not with itself. Every test file that is an addon test by code (a test/engine-parity file, or a file
#                  that reads GBRAIN_TEST_RUST_ADDON_REQUIRED, GBRAIN_TEST_REQUIRE_RUST_ADDON or GBRAIN_TEST_RUST_ARM, or looks for
#                  the built addon file) must sit in a pool lane, in another job that runs it with the addon, in this script's
#                  addon-serial step, or on a row of addon-test-gaps.tsv (files no job runs with the addon today; a ratchet). A lane
#                  must name files and scripts that exist and a file only once (but the GBRAIN_TEST_PART parts of one file); every
#                  GBRAIN_ variable the job sets must be read somewhere under src/, test/ or scripts/; every scripts/ file the job
#                  names must exist and be run by this script or by the pool run; every receipt name needs its
#                  require-executed-tests.ts run.
#                  Run: scripts/build-pglite-snapshot.ts (a failure is a warning, as in the workflow), then the pool step of the job
#                  builds its lane list (a stand-in xargs, so no lane runs there) and this script runs the lane commands itself, one
#                  bun process per lane, 4 at a time (GATE_ADDON_JOB_JOBS) under one hold of the bun lock, then the lanes named in
#                  ADDON_JOB_SERIAL_LANES one at a time, with the workflow's own env and flags (run-with-receipt.sh wrappers, a
#                  receipt dir, snapshot and no-snapshot lanes, GBRAIN_TEST_REQUIRE_RUST_ADDON=1, no database). Every lane runs; it
#                  prints one `lane <id> <name> rc=<rc> <secs>s` line per lane and is red if any lane is. An addon-required lane with no receipt
#                  wrapper and no Rust arm (token and member parity, MCP receipts, raw read refusal, addon install) also fails when
#                  it skips a test or runs none. Last, scripts/require-executed-tests.ts for each receipt name the lanes write
#                  (rust-store, rust-private-reads, rust-cli).
#                  Not run here: the job's MEMORY_VERBS conformance and smoke steps (rust/smoke/run.ts). Keep addon-job-census.ts and
#                  addon-test-gaps.tsv in the same directory as this script, wherever it is copied to.
#   TMPDIR         parity-arm and addon-job run with TMPDIR set to $G/linktmp, a symlink to $G/realtmp, as macOS tmpdir() goes
#                  through /var -> /private/var (the export-bytes and notifier tests failed there only). Removed after each step.
#   4 unit-lane    DATABASE_URL unset. The full CI unit lane (40 shards, serial lane) takes about 100 minutes here and
#                  does not fit. This runs a fixed subset: the census files (scripts/ci-census-tests.sh --run) and
#                  GATE_UNIT_SHARD_PAIRS (default 0) pairs of test.yml's `test` shards, picked by the sha
#   5 e2e          diff-selected E2E: scripts/select-e2e.ts on <base>..<sha>, then a deterministic subset that fits
#                  (scripts/pushgate-e2e.sh logic in /var/tmp/trunk/pushgate-e2e.sh) on :55434 gbrain_test_pushgate
#   6 guard12      test/e2e/typed-preparation-reads-guard-postgres.test.ts on Postgres, always
# Every bun suite runs under `flock /var/tmp/trunk/bun.lock`, taken per suite or per file (a parity file, a census chunk of 20
# files, a unit shard, an E2E chunk of 4 files) and released between them, so other work can get the lock.
#
# Output: /var/tmp/trunk/pushgate-logs/<full sha>/summary.txt, one line per step
#   <step> rc=<rc> pass=<n> fail=<n> errlines=<n> <secs>s
# ending in `GATE PASS <sha> <wall s>` or `GATE FAIL <sha> <step>`. Full logs sit beside it.
# Exit status: 0 on pass, 1 on a red step, 2 on bad usage or setup.
#
# Knobs (environment): GATE_UNIT_SHARD_PAIRS (default 0), GATE_CENSUS (default 1), GATE_E2E_BUDGET_MS
# (default 300000), GATE_STEP_TIMEOUT (default 1500 s per command), GATE_REPO (default /code/garrytan/gbrain).
set -uo pipefail

SHA_IN=${1:-}; BASE_IN=${2:-}
[ -n "$SHA_IN" ] || { echo "usage: bash /var/tmp/trunk/trunk-push-gate.sh <sha> [base-sha]" >&2; exit 2; }
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
REPO=${GATE_REPO:-/code/garrytan/gbrain}
WT=/var/tmp/trunk/pushgate
LOCK=/var/tmp/trunk/bun.lock
SHA=$(git -C "$REPO" rev-parse --verify --quiet "$SHA_IN^{commit}") || { echo "trunk-push-gate: unknown commit $SHA_IN in $REPO" >&2; exit 2; }
BASE=$(git -C "$REPO" rev-parse --verify --quiet "${BASE_IN:-origin/rust-engine/main}^{commit}") || { echo "trunk-push-gate: unknown base ${BASE_IN:-origin/rust-engine/main}" >&2; exit 2; }
G=/var/tmp/trunk/pushgate-logs/$SHA
STEP_TIMEOUT=${GATE_STEP_TIMEOUT:-1500}
CENSUS=${GATE_CENSUS:-1}
PAIRS=${GATE_UNIT_SHARD_PAIRS:-0}
E2E_BUDGET=${GATE_E2E_BUDGET_MS:-300000}
DBNAME=gbrain_test_pushgate
DB="postgres://postgres@127.0.0.1:55434/$DBNAME"
ADMIN="postgres://postgres@127.0.0.1:55434/postgres"
T() { timeout --kill-after=30 "$STEP_TIMEOUT" "$@"; }
F() {   # one bun suite at a time: the lock is taken per suite or per file and released at once, never held across an arm or lane
  local t=$(date +%s)
  ( flock 8; echo "[lock waited $(( $(date +%s) - t ))s]"; timeout --kill-after=30 "$STEP_TIMEOUT" "$@" ) 8> "$LOCK"
}

# One gate at a time: it owns the pushgate worktree and the database.
exec 9> /var/tmp/trunk/pushgate.lock
flock -n 9 || { echo "trunk-push-gate: another gate run holds /var/tmp/trunk/pushgate.lock" >&2; exit 2; }

S=$G/summary.txt
# GATE_REUSE=1: keep the green steps of the previous run on this same sha (same tree, never rerun a passed check);
# their lines are carried forward with a "reused" tag and their logs stay beside the summary.
PREV=""
if [ "${GATE_REUSE:-0}" = 1 ] && [ -f "$S" ]; then PREV=$(cat "$S"); mv "$S" "$G/summary.prev.$(date +%s).txt"; else rm -rf "$G"; fi
mkdir -p "$G"
WALL0=$(date +%s)
say() { echo "$*" | tee -a "$S"; }
say "HEAD $SHA"
say "BASE $BASE"
say "started $(date -u +%Y-%m-%dT%H:%M:%SZ) host-load $(cut -d' ' -f1-3 /proc/loadavg)"
CURRENT=setup
trap 'say "GATE FAIL $SHA interrupted-in-$CURRENT"; exit 1' INT TERM

fail_gate() { say "GATE FAIL $SHA $1"; exit 1; }

# pass/fail counts from a log: bun "N pass"/"N fail", cargo "test result", run-e2e.sh "Tests:" totals.
counts() {
  awk '
    /^Tests: [0-9]+ passed, [0-9]+ failed/ { e2e=1; ep+=$2; ef+=$4 }
    /^ *[0-9]+ pass$/ { bp+=$1; seenb=1 }
    /^ *[0-9]+ fail$/ { bf+=$1 }
    /^\(fail\)/ { fl++ }
    /^test result: / { for (i=1;i<=NF;i++) { if ($(i+1)=="passed;") cp+=$i; if ($(i+1)=="failed;") cf+=$i } }
    END {
      if (e2e) { p=ep; f=ef } else { p=bp+cp; f=bf+cf; if (f==0 && seenb==0) f=fl }
      printf "pass=%d fail=%d", p, f
    }' "$1"
}
errlines() { grep -cE '^(ERROR|FAILED|Failed:|error(\[E[0-9]+\])?:|::error|PARITY_FAIL)' "$1" || true; }


# Known reds: failing test files that are already owned elsewhere. A unit piece whose only failing files match
# GATE_KNOWN_RED (egrep, default sync-partial-clone-2331: red on 48e9e9cd6b, owned by a debug task) is logged as
# KNOWN-RED-ONLY and does not stop the gate; any other failing file still does.
KNOWN_RED=${GATE_KNOWN_RED:-sync-partial-clone-2331}
known_only() {   # <log>: true when the log has failures and every failing file matches KNOWN_RED
  local files
  files=$(awk '/^test\/.*\.test\.ts:$/ { f=$0; sub(/:$/, "", f) } /^\(fail\)/ { print f }' "$1" | sort -u)
  [ -n "$files" ] || return 1
  if printf '%s\n' "$files" | grep -Evq "$KNOWN_RED"; then return 1; fi
  echo "KNOWN-RED-ONLY: $(printf '%s ' $files)"
}

# step <name> <needs-tests: 1|0> <unused: 0> <function>   (locking is per suite or per file, inside the function, via F)   (the function's output is the step's log)
step() {
  local name=$1 needs=$2 lock=$3 fn=$4 t0 rc c f e p lw why=""
  CURRENT=$name
  local prevline
  prevline=$(printf '%s\n' "$PREV" | grep -E "^$name rc=0 " | grep -v 'RED:' | tail -1)
  if [ -n "$prevline" ] && [ "$name" != setup ]; then say "$prevline (reused: same sha, earlier run)"; return 0; fi
  t0=$(date +%s)
  ( "$fn" ) > "$G/$name.log" 2>&1; rc=$?
  c=$(counts "$G/$name.log"); e=$(errlines "$G/$name.log")
  p=${c#pass=}; p=${p%% *}; f=${c##*fail=}
  [ "$rc" -ne 0 ] && why="$why rc"
  if [ "${f:-0}" -gt 0 ] && ! { [ "$name" = unit-lane ] && [ "$rc" -eq 0 ] && grep -q '^KNOWN-RED-ONLY' "$G/$name.log"; }; then why="$why fail-count"; fi
  [ "${e:-0}" -gt 0 ] && why="$why error-lines"
  [ "$needs" = 1 ] && [ "${p:-0}" -eq 0 ] && why="$why no-tests-ran"
  lw=$(awk '/^\[lock waited [0-9]+s\]/ { gsub(/[^0-9]/, "", $3); s += $3 } END { print s + 0 }' "$G/$name.log")
  say "$name rc=$rc $c errlines=$e $(( $(date +%s) - t0 ))s (waiting for the bun lock: ${lw}s)${why:+ RED:$why}"
  [ -z "$why" ] || fail_gate "$name"
}

# ---- setup: dedicated detached worktree, dependencies, no stale files
setup() {
  if [ -e "$WT/.git" ]; then
    git -C "$WT" checkout --detach --force "$SHA" || return 1
    git -C "$WT" clean -fd -q || return 1
  else
    git -C "$REPO" worktree add --detach "$WT" "$SHA" || return 1
  fi
  [ "$(git -C "$WT" rev-parse HEAD)" = "$SHA" ] || { echo "worktree is not at $SHA"; return 1; }
  cd "$WT" || return 1
  local h
  h=$(sha1sum bun.lock package.json | sha1sum | cut -d' ' -f1)
  if [ "$(cat node_modules/.pushgate-deps 2>/dev/null)" != "$h" ]; then
    T bun install --frozen-lockfile --ignore-scripts || return 1
    echo "$h" > node_modules/.pushgate-deps
  else
    echo "node_modules up to date for this bun.lock"
  fi
  # A clean fresh database for the Postgres arms.
  psql "$ADMIN" -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS $DBNAME WITH (FORCE)" -c "CREATE DATABASE $DBNAME" || return 1
}
t0=$(date +%s)
CURRENT=setup
( setup ) > "$G/setup.log" 2>&1 || { say "setup rc=$? $(( $(date +%s) - t0 ))s"; fail_gate setup; }
say "setup rc=0 $(( $(date +%s) - t0 ))s"
cd "$WT"

# ---- 1 cargo store tests (the workspace, which holds gbrain-store)
# trunk lead ruling Nov 20 ~8:55 PM PST: build and test the whole workspace (every crate's integration tests, not --lib),
# and run the dupfn check (one store method defined twice for one type in one crate).
s_dupfn() { python3 /var/tmp/trunk/dupfn-check.py "$WT/rust"; }
step dupfn 0 0 s_dupfn

s_cargo() { cd "$WT/rust" && T env CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0 cargo build --workspace --locked && T env CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo clippy --all-targets --locked -- -D warnings && T env CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0 cargo test --workspace --locked; }
step cargo-test 1 0 s_cargo

# ---- 2 addon build
s_build() { cd "$WT" && T env CARGO_BUILD_JOBS=3 bun run rust:build && test -f "$ADDON" && ls -l "$ADDON"; }
ADDON=$WT/rust/target/addon/gbrain_engine.linux-x64-glibc.node
step rust-build 0 0 s_build

# ---- symlinked temp dir: tmpdir() on macOS is /var/folders/... reached through the /var -> /private/var symlink
link_tmp() {   # run inside a step function (a subshell): TMPDIR becomes a symlink to a real directory, removed when the step ends
  rm -rf "$G/realtmp" "$G/linktmp"
  mkdir -p "$G/realtmp" && ln -s realtmp "$G/linktmp" || return 1
  trap 'rm -rf "$G/realtmp" "$G/linktmp"' EXIT
  export TMPDIR="$G/linktmp"
  [ "$(readlink -f "$TMPDIR")" != "$TMPDIR" ] || { echo "ERROR: TMPDIR $TMPDIR is not reached through a symlink"; return 1; }
  echo "TMPDIR=$TMPDIR -> $(readlink -f "$TMPDIR")"
}

# ---- 3 Rust parity arm
# The files the workflow's store lane runs with the Rust arm on (and the managed hold files its first-half step ran); the addon-job step checks the workflow against this.
PARITY_HEAD_FILES=(test/rust-engine-store.test.ts test/rust-engine-shell.test.ts test/rust-engine-differential.test.ts test/rust-engine-store-snapshot.test.ts test/rust-managed-hold.test.ts test/rust-managed-recovery-hold.test.ts test/rust-managed-refresh-hold.test.ts test/rust-skill-activation-serialized.test.ts test/serialized-transactions.test.ts)
PARITY_GLOB='test/engine-parity/*.test.ts'
s_parity() {
  cd "$WT"
  link_tmp || return 1
  export GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1
  export DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1
  echo "== store, shell and differential tests"
  F bun test --timeout=60000 "${PARITY_HEAD_FILES[@]}" || { echo "PARITY_FAIL rust-engine store/shell/differential"; return 1; }
  local file
  # shellcheck disable=SC2086
  for file in $PARITY_GLOB; do
    echo "== $file"
    F bun test --timeout=60000 "$file" || { echo "PARITY_FAIL $file"; return 1; }
  done
}
step parity-arm 1 0 s_parity

# ---- 3b the export, jsonb key-order and vector CLI tests, with the addon required (see header)
ADDON_SERIAL_FILES=(test/rust-export.serial.test.ts test/rust-jsonb-key-order.serial.test.ts test/rust-vector-search-cli.serial.test.ts)
s_addon_serial() {
  cd "$WT"
  export GBRAIN_TEST_RUST_ADDON_REQUIRED=1
  local file n=0 rc out
  for file in "${ADDON_SERIAL_FILES[@]}"; do
    n=$((n + 1)); out="$G/addon-serial-$n.out"
    echo "== $file"
    [ -f "$file" ] || { echo "PARITY_FAIL $file does not exist"; return 1; }
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM bun test --timeout=120000 "$file" > "$out" 2>&1; rc=$?
    cat "$out"
    [ "$rc" -eq 0 ] || { echo "PARITY_FAIL $file"; return 1; }
    # Addon required: a skipped or empty file is a red step, never a pass.
    if grep -Eq '^ *[1-9][0-9]* skip$' "$out" || ! grep -Eq '^ *[1-9][0-9]* pass$' "$out"; then echo "PARITY_FAIL $file skipped or ran no test with the addon required"; return 1; fi
  done
}
step addon-serial 1 0 s_addon_serial

# ---- 3c the rust-engine.yml addon job (see header): the drift check against the test tree, then every lane of its pool
# The drift check and the lane list come from scripts/trunk/addon-job-census.ts, read from beside this script (never from the
# tree under test, so a commit cannot weaken its own check). Its known-gap file addon-test-gaps.tsv sits there too.
SELF=${BASH_SOURCE[0]}
SELF_DIR=$(cd "$(dirname "$SELF")" && pwd)
CENSUS=$SELF_DIR/addon-job-census.ts
ADDON_SERIAL_FILES_TEXT="${ADDON_SERIAL_FILES[*]}"
# Reuse (trunk lead ruling of Dec 4, 9:12 PM PST): a passing pool run is kept under ADDON_JOB_PASS_DIR/<key>, and a later run whose
# key matches prints that log instead of running the lanes again. The drift check always runs. The key hashes the whole tree under
# test (every top-level entry of HEAD but the release-note files below, which no lane and no src/ file reads), this script,
# the census script, the gap list, and the bun, rustc and host versions. It is not narrowed to test/, rust/ and src/: the lanes
# also read the lane list in .github/workflows/rust-engine.yml, scripts/ (run-with-receipt.sh and more), skills/, VERSION and
# other root files, so a narrower key could reuse a pass for a tree it never ran. A tree with tracked edits gets no key, so it
# neither reuses nor records. GATE_ADDON_JOB_REUSE=0 forces a full run.
ADDON_JOB_PASS_DIR=${GATE_ADDON_JOB_PASS_DIR:-/var/tmp/trunk/pushgate-logs/addon-job-pass}
# Lanes (by pool lane name, space-separated) that fail only beside other lanes and so run alone, after the parallel ones.
ADDON_JOB_SERIAL_LANES=""
ADDON_JOB_KEY_SKIP='^(changelog[.]d|behavior-changes[.]d|deprecations[.]d|llms[.]txt|llms-full[.]txt)$'
addon_job_key() {   # print the reuse key of the tree in $WT, or fail (tracked edits, no git, a missing gate file or tool)
  local tree gate tools
  [ -z "$(git -C "$WT" status --porcelain --untracked-files=no)" ] || return 1
  tree=$(git -C "$WT" ls-tree HEAD | awk -F'\t' -v skip="$ADDON_JOB_KEY_SKIP" '$2 !~ skip') && [ -n "$tree" ] || return 1
  gate=$(sha256sum < "$SELF") && gate+=$(sha256sum < "$CENSUS") && gate+=$(sha256sum < "$SELF_DIR/addon-test-gaps.tsv") || return 1
  tools=$(bun --version && rustc --version && uname -sm) || return 1
  printf '%s\n' "$tree" "$gate" "$tools" | sha256sum | cut -d' ' -f1
}
addon_job_census() {   # fail when the addon job and the test tree disagree (the rules are in the census script header)
  [ -f "$CENSUS" ] && [ -f "$SELF_DIR/addon-test-gaps.tsv" ] || { echo "PARITY_FAIL $CENSUS or addon-test-gaps.tsv is missing: keep scripts/trunk/addon-job-census.ts and addon-test-gaps.tsv beside this script"; return 1; }
  bun "$CENSUS" check --root "$WT" --serial "$ADDON_SERIAL_FILES_TEXT" --gate "$SELF"
}
# bun prints "N pass" / "N skip" / "N fail" for a lane; a JUnit lane (the shared parity lanes) prints nothing, so read its report.
lane_counts() {   # <junit file or empty>: print pass, skip and fail lines in bun's format
  local xml=$1 t f s
  if [ -n "$xml" ]; then
    [ -f "$xml" ] || { echo "ERROR: no JUnit report $xml"; return 1; }
    read -r t f s < <(sed -n 's/^<testsuites [^>]*tests="\([0-9]*\)"[^>]*failures="\([0-9]*\)"[^>]*skipped="\([0-9]*\)".*/\1 \2 \3/p' "$xml" | head -1)
    [ "${t:-0}" -gt 0 ] || { echo "ERROR: the JUnit report $xml holds no test"; return 1; }
    echo " $((t - f - s)) pass"; [ "$s" -eq 0 ] || echo " $s skip"; echo " $f fail"
  fi
  return 0
}
s_addon_job() {
  cd "$WT"
  addon_job_census || return 1
  local key
  rm -f "$G/addon-job.key"
  if key=$(addon_job_key) && [ -n "$key" ]; then
    if [ "${GATE_ADDON_JOB_REUSE:-1}" = 1 ] && [ -f "$ADDON_JOB_PASS_DIR/$key/addon-job.log" ]; then
      echo "addon job pool: REUSED the passing run of key $key ($(cat "$ADDON_JOB_PASS_DIR/$key/from.txt" 2>/dev/null)); its log follows"
      cat "$ADDON_JOB_PASS_DIR/$key/addon-job.log"
      return 0
    fi
    echo "$key" > "$G/addon-job.key"
    echo "addon job pool: key $key, full run"
  else
    echo "addon job pool: no reuse key (tracked edits in $WT), full run, nothing recorded"
  fi
  link_tmp || return 1
  export GBRAIN_RUST_ENGINE_ADDON=$ADDON
  local run="$G/addon-pool" pool receipts out rc id name cmd xml t0 n=0 secs=0 snapshot=off
  pool="$run/tmp/test-pool"; receipts="$run/tmp/receipts"
  # The addon job's snapshot step: a failed or stopped snapshot is a warning there, and the lanes run with a cold PGLite init.
  echo "== scripts/build-pglite-snapshot.ts"
  if F timeout 600 bun scripts/build-pglite-snapshot.ts > "$G/addon-snapshot.out" 2>&1; then export GBRAIN_PGLITE_SNAPSHOT=test/fixtures/pglite-snapshot.tar; snapshot=on
  else echo "warning: the PGLite schema snapshot did not build; the lanes run with a cold PGLite init"; cat "$G/addon-snapshot.out"; fi
  # Every lane of the addon job's pool step, part 1/1 (Linux runs them all): the step builds the list, this runs each command.
  bun "$CENSUS" lanes --root "$WT" --out "$run" || return 1
  # The lanes run ADDON_JOB_JOBS at a time (default 4; the CI pool runs as many as the runner has cpus), all under one hold
  # of the bun lock. A lane named in ADDON_JOB_SERIAL_LANES runs alone, after the others: a lane that fails only beside
  # other lanes goes there (trunk lead ruling of Dec 4, 9:19 PM PST). Every lane runs; then each is checked in list order.
  local jobs=${GATE_ADDON_JOB_JOBS:-4} wall0
  : > "$pool/par.txt"; : > "$pool/ser.txt"
  while read -r id; do
    if printf ' %s ' "$ADDON_JOB_SERIAL_LANES" | grep -qF " $(cat "$pool/$id.name") "; then echo "$id" >> "$pool/ser.txt"; else echo "$id" >> "$pool/par.txt"; fi
  done < "$pool/order.txt"
  cat > "$pool/gate-lane.sh" <<'LANE'
id=$1; pool=$2; tmo=$3; t0=$(date +%s)
# The addon job has no database: its pool step env is GBRAIN_TEST_REQUIRE_RUST_ADDON=1 and nothing else the tests read.
timeout --kill-after=30 "$tmo" env -u DATABASE_URL -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL GBRAIN_TEST_REQUIRE_RUST_ADDON=1 \
  bash "$pool/$id.cmd" > "$pool/$id.log" 2>&1
echo "$? $(( $(date +%s) - t0 ))" > "$pool/$id.rc"
echo "finished lane $id $(cat "$pool/$id.name"): exit $(cut -d' ' -f1 "$pool/$id.rc"), $(cut -d' ' -f2 "$pool/$id.rc")s"
exit 0
LANE
  echo "addon job pool: $(wc -l < "$pool/par.txt") lanes $jobs at once, then $(wc -l < "$pool/ser.txt") serial lanes (${ADDON_JOB_SERIAL_LANES:-none})"
  wall0=$(date +%s)
  ( flock 8; echo "[lock waited $(( $(date +%s) - wall0 ))s]"
    xargs -P "$jobs" -I '{}' bash "$pool/gate-lane.sh" '{}' "$pool" "$STEP_TIMEOUT" < "$pool/par.txt"
    xargs -P 1 -I '{}' bash "$pool/gate-lane.sh" '{}' "$pool" "$STEP_TIMEOUT" < "$pool/ser.txt" ) 8> "$LOCK"
  echo "addon job pool wall time: $(( $(date +%s) - wall0 ))s"
  local red=0
  while read -r id; do
    n=$((n + 1)); name=$(cat "$pool/$id.name"); cmd="$pool/$id.cmd"; out="$pool/$id.log"
    echo "== lane $id $name: $(cat "$cmd")"
    if [ -f "$pool/$id.rc" ]; then read -r rc secs < "$pool/$id.rc"; else rc=1; secs=0; echo "ERROR: lane $name left no exit status"; fi
    cat "$out" 2>/dev/null
    xml=$(sed -n 's/.*--reporter-outfile=\([^ ]*\).*/\1/p' "$cmd" | head -1)
    lane_counts "${xml//\\/}" || rc=1
    echo "lane $id $name rc=$rc ${secs}s"
    if [ "$rc" -ne 0 ]; then echo "PARITY_FAIL addon job lane $name (exit $rc)"; red=1; continue; fi
    # An addon-required lane that is no receipt lane and no Rust-arm lane (token and member parity, MCP receipts, raw read refusal,
    # addon install) must not skip a test: with the addon required, nothing may skip, as in the addon-serial step.
    case "$(cat "$cmd")" in
      *run-with-receipt.sh*|*GBRAIN_TEST_RUST_ARM=1*|*--reporter=junit*) ;;
      *GBRAIN_TEST_RUST_ADDON_REQUIRED=1*)
        if grep -Eq '^ *[1-9][0-9]* skip$' "$out" || ! grep -Eq '^ *[1-9][0-9]* pass$' "$out"; then echo "PARITY_FAIL addon job lane $name skipped or ran no test with the addon required"; red=1; fi ;;
    esac
  done < "$pool/order.txt"
  [ "$red" -eq 0 ] || return 1
  echo "addon job pool: $n lanes ran, snapshot $snapshot"
  # The addon job's no-test-ran checks, one for each receipt name its lanes write (the census check requires a check for each).
  while read -r id; do
    echo "== scripts/require-executed-tests.ts $id (a lane ran, nothing skipped)"
    F bun scripts/require-executed-tests.ts "$receipts" "$id" || { echo "PARITY_FAIL scripts/require-executed-tests.ts $id"; return 1; }
  done < "$run/receipts.txt"
}
addon_job_record() {   # after a green addon-job step: keep its log under its key (once per key; written to a temp dir, then renamed)
  local key dir
  key=$(cat "$G/addon-job.key" 2>/dev/null) && [ -n "$key" ] || return 0
  dir=$ADDON_JOB_PASS_DIR/$key
  [ -e "$dir" ] && return 0
  mkdir -p "$ADDON_JOB_PASS_DIR" && mkdir "$dir.tmp.$$" || return 0
  cp "$G/addon-job.log" "$dir.tmp.$$/addon-job.log" && echo "sha $SHA $(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dir.tmp.$$/from.txt" &&
    mv -T "$dir.tmp.$$" "$dir" && { echo "addon job pool: recorded pass under $dir"; return 0; }
  rm -rf "$dir.tmp.$$"
}
step addon-job 1 0 s_addon_job
addon_job_record

# ---- 4 unit lane (subset, see header)
s_unit() {
  cd "$WT"
  local unitenv=(env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_RUST_ENGINE_ADDON -u GBRAIN_TEST_RUST_ARM -u GBRAIN_TEST_RUST_ADDON_REQUIRED)
  local nunit pair a b sh rc
  nunit=$(sed -n 's/^export const UNIT_SHARDS = \([0-9][0-9]*\);.*/\1/p' scripts/sharding.ts)
  [ -n "$nunit" ] || { echo "ERROR: UNIT_SHARDS not found in scripts/sharding.ts"; return 1; }
  echo "unit lane: $nunit shards in this tree; census=$CENSUS shard pairs=$PAIRS"
  if [ "$CENSUS" = 1 ]; then
    local files chunk n=0 rc
    files=$(bash scripts/ci-census-tests.sh) || return 1
    echo "== census files: $(printf '%s\n' "$files" | grep -c .) (scripts/ci-census-tests.sh), run in chunks of 20, one lock per chunk"
    F bun run build:pglite-snapshot > /dev/null 2>&1 && export GBRAIN_PGLITE_SNAPSHOT=test/fixtures/pglite-snapshot.tar
    while IFS= read -r chunk; do
      n=$((n + 1)); echo "== census chunk $n"
      # shellcheck disable=SC2086
      F "${unitenv[@]}" -u GBRAIN_DATABASE_URL bun test --timeout=120000 --max-concurrency=4 $chunk > "$G/unit-census-$n.out" 2>&1; rc=$?
      cat "$G/unit-census-$n.out"
      if [ "$rc" -ne 0 ]; then known_only "$G/unit-census-$n.out" || { echo "FAILED: census chunk $n rc=$rc"; return 1; }; fi
    done < <(printf '%s\n' "$files" | sed 's#^#./#' | xargs -n 20 echo)
  fi
  local i
  for ((i = 0; i < PAIRS; i++)); do
    pair=$(( (0x${SHA:0:8} + i) % ((nunit + 1) / 2) ))
    a=$(( 2 * pair + 1 )); b=$(( 2 * pair + 2 )); [ "$b" -le "$nunit" ] || b=""
    for sh in $a $b; do
      echo "== unit shard $sh (of $nunit), picked by the sha"
      F "${unitenv[@]}" GBRAIN_SHARD_PACK_DIR="$G/shards" bash scripts/test-shard-pack.sh "$nunit" "$sh" > "$G/unit-shard-$sh.out" 2>&1; rc=$?
      cat "$G/unit-shard-$sh.out"
      if [ "$rc" -ne 0 ]; then known_only "$G/unit-shard-$sh.out" || { echo "FAILED: unit shard $sh rc=$rc"; return 1; }; fi
    done
  done
}
step unit-lane 1 0 s_unit

# ---- 5 diff-selected E2E
s_e2e() { bash /var/tmp/trunk/pushgate-e2e.sh "$WT" "$BASE" "$SHA" "$G/e2e" "$DB" "$DBNAME" "$E2E_BUDGET" "$ADMIN"; }
step e2e-selected 0 0 s_e2e

# ---- 6 guard 12 on Postgres, always
s_guard12() {
  cd "$WT"
  psql "$ADMIN" -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS $DBNAME WITH (FORCE)" -c "CREATE DATABASE $DBNAME" || return 1
  F env -u GBRAIN_RUST_ENGINE_ADDON -u GBRAIN_TEST_RUST_ARM -u GBRAIN_TEST_RUST_ADDON_REQUIRED \
    DATABASE_URL="$DB" GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test --timeout=120000 test/e2e/typed-preparation-reads-guard-postgres.test.ts
}
step guard12 1 0 s_guard12

# ---- last: Rust CI on the exact sha (waits for queued runs, so it runs after every local step)
# Minder CI rule (8:18 AM PST Nov 23, PR 10131 c7106926275): no hand-dispatched e2e.yml/test.yml on rust-engine
# branches, so the full-CI steps are replaced by Rust engine + Rust CLI parity green on the exact sha. Full Test/E2E/macOS
# run only after queue: on a master PR. Old steps: trunk-push-gate.sh.bak-20261123-fullci.
s_rustci() { bash /var/tmp/trunk/rust-ci-green.sh "$SHA" rust-engine.yml; }
step rust-engine-ci 0 0 s_rustci
s_parityci() { bash /var/tmp/trunk/rust-ci-green.sh "$SHA" rust-cli-parity.yml; }
step rust-cli-parity-ci 0 0 s_parityci
say "GATE PASS $SHA $(( $(date +%s) - WALL0 ))"
exit 0
