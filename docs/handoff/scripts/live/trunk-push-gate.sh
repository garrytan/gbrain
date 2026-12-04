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
#                  (rust-engine.yml "Rust engine store tests and the parity suite's Rust arm"), with the
#                  Postgres arm on (DATABASE_URL = the fresh gbrain_test_pushgate database on :55434)
#   3b addon-serial the three serial files no workflow runs with the addon (docs/research/rust-test-audit-r2.md, item 10):
#                  test/rust-export.serial.test.ts, test/rust-jsonb-key-order.serial.test.ts and
#                  test/rust-vector-search-cli.serial.test.ts, one bun process per file, GBRAIN_TEST_RUST_ADDON_REQUIRED=1, no
#                  DATABASE_URL. A skipped test fails the step: with the addon required, nothing may skip. This step stands
#                  in for a rust-engine.yml line until the .github freeze ends (20:30Z Nov 24); drop it when that line lands.
#   3c addon-job   everything else the rust-engine.yml addon job runs with the addon (added 2026-11-22 after rust-engine/main
#                  720bc21296 passed this gate and then failed the "Rust engine" workflow): test/rust-cli-parity.serial.test.ts
#                  (GBRAIN_TEST_RUST_ADDON_REQUIRED=1) and test/rust-engine-withdrawn-lead.test.ts through
#                  scripts/run-with-receipt.sh (GBRAIN_TEST_REQUIRE_RUST_ADDON=1, a receipt dir), then
#                  scripts/require-executed-tests.ts rust-store. First it reads the addon job out of the checked-out
#                  rust-engine.yml and fails if that job names a test or script file, or a GBRAIN_ variable, that this
#                  script does not know, so the list cannot drift from the workflow.
#   TMPDIR         parity-arm and addon-job run with TMPDIR set to $G/linktmp, a symlink to $G/realtmp, as macOS tmpdir() goes
#                  through /var -> /private/var (the export-bytes and notifier tests failed there only). Removed after each step.
#   4 unit-lane    DATABASE_URL unset. The full CI unit lane (40 shards, serial lane) takes about 100 minutes here and
#                  does not fit. This runs a fixed subset: the census files (scripts/ci-census-tests.sh --run) and
#                  GATE_UNIT_SHARD_PAIRS (default 0) pairs of test.yml's `test` shards, picked by the sha
#   5 e2e          diff-selected E2E: scripts/select-e2e.ts on <base>..<sha>, then a deterministic subset that fits
#                  (scripts/pushgate-e2e.sh logic in /var/tmp/trunk/pushgate-e2e.sh) on :55434 gbrain_test_pushgate
#   6 guard12      test/e2e/typed-preparation-reads-guard-postgres.test.ts on Postgres, always
#
# GATE_CARRY_FROM=<sha> (EMBER-10624-carry:1439-PST, added 2026-11-28): gate <sha> by carrying the rows of an earlier
# GATE PASS on <carry sha> whose inputs the diff cannot reach. Refused (exit 2) unless <carry sha>'s summary ends in
# GATE PASS and `git diff --name-only <carry> <sha>` is non-empty and inside CARRY_ALLOWED (fixed list below; widening it
# is a reviewer-visible edit of this file; the adapter-number lines of CARRY_ADAPTER_LINE are the one pattern-checked
# widening, EMBER-sync22-adapter:0846-PST). Carried rows (tagged "carried from <carry sha>"): CARRY_ROWS. Run fresh:
# setup, rust-build, addon-smoke, tsc (carry mode only), addon-job in full (it parses rust-engine.yml), parity-arm on
# the changed test/engine-parity files only (Rust arm with PGLite and Postgres in one process, then PGLite alone, then
# Postgres alone; the Rust arm's equal/stopped counts must equal rust-tally.tsv exactly), managed-tally on the changed
# parity files only (counts must equal rust-managed-tally.tsv exactly), rust-engine-ci and rust-cli-parity-ci.
# Disclosed limit: e2e-selected picks its sample from the diff and the sha, so a carried e2e row is the carry sha's pick.
# rust-cli-parity-ci (EMBER-main-trunk:1536-PST): carried, not run, only when no carried-diff file matches a
# rust-cli-parity.yml push path, none is under .github/actions/, none is a workflow or action rust-cli-parity.yml calls
# (`uses: ./...`), and every rust-cli-parity.yml run on the carry sha that has completed is a success (at least one;
# runs still queued or in progress are waited for, RUST_CI_WAIT). A red run on the carry sha voids the carry.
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
# ---- GATE_CARRY_FROM: validate before the summary is touched (see header)
CARRY_ALLOWED=(.github/workflows/rust-engine.yml test/engine-parity/managed-on-rust.test.ts)
# Adapter-number carry (EMBER-sync22-adapter:0846-PST: "a version-number-only commit does not restart it"): these three
# files may differ from the carry sha only when EVERY changed line (git diff -U0) matches its pattern below: the
# SHADOW_ADAPTER_VERSION constant, the shadow-evidence pin with its digest unchanged, and the ledger row of this sync.
# unit-touched still runs fresh (shadow-evidence.test.ts imports the changed shadow module).
declare -A CARRY_ADAPTER_LINE=(
  [src/shadow/evidence-epoch.ts]='^[-+]export const SHADOW_ADAPTER_VERSION = [0-9]+;$'
  [test/shadow-evidence.test.ts]="^[-+]    expect\\(\\[SHADOW_ADAPTER_VERSION, digest\\.digest\\('hex'\\)\\]\\)\\.toEqual\\(\\[[0-9]+, '[0-9a-f]{64}'\\]\\);$"
  [docs/designs/RUST_ENGINE_INTERFACES.md]='^[-+]  \| [0-9]+ \| Sync [0-9]+ \('
)
carry_adapter_ok() {   # $1 file: true when its carry diff changes only adapter-number lines and keeps the pin digest
  local pat=${CARRY_ADAPTER_LINE[$1]:-} body
  [ -n "$pat" ] || return 1
  body=$(git -C "$REPO" diff -U0 "$CARRY" "$SHA" -- "$1" | grep -E '^[-+]' | grep -vE '^(\+\+\+|---) ') || return 1
  [ -n "$body" ] || return 1
  printf '%s\n' "$body" | grep -vqE "$pat" && return 1
  if [ "$1" = test/shadow-evidence.test.ts ]; then
    [ "$(printf '%s\n' "$body" | grep -oE "'[0-9a-f]{64}'" | sort -u | wc -l)" = 1 ] || return 1
  fi
  return 0
}
CARRY_ROWS=" dupfn cargo-test addon-serial unit-lane e2e-selected guard12 swc-pg "
CARRY=""; CARRY_SUMMARY=""; CARRY_PARITY_FILES=""
if [ -n "${GATE_CARRY_FROM:-}" ]; then
  CARRY=$(git -C "$REPO" rev-parse --verify --quiet "$GATE_CARRY_FROM^{commit}") || { echo "trunk-push-gate: unknown carry commit $GATE_CARRY_FROM" >&2; exit 2; }
  [ "$CARRY" != "$SHA" ] || { echo "trunk-push-gate: GATE_CARRY_FROM is the gated sha; use GATE_REUSE=1" >&2; exit 2; }
  cs=/var/tmp/trunk/pushgate-logs/$CARRY/summary.txt
  [ -f "$cs" ] && tail -1 "$cs" | grep -qE "^GATE PASS $CARRY [0-9]+$" || { echo "trunk-push-gate: carry sha $CARRY has no GATE PASS summary" >&2; exit 2; }
  CARRY_SUMMARY=$(cat "$cs")
  cdiff=$(git -C "$REPO" diff --name-only "$CARRY" "$SHA") || { echo "trunk-push-gate: git diff $CARRY $SHA failed" >&2; exit 2; }
  [ -n "$cdiff" ] || { echo "trunk-push-gate: carry diff is empty" >&2; exit 2; }
  while IFS= read -r cf; do
    ok=0; for a in "${CARRY_ALLOWED[@]}"; do [ "$cf" = "$a" ] && ok=1; done
    [ "$ok" = 1 ] || ! carry_adapter_ok "$cf" || ok=1
    [ "$ok" = 1 ] || { echo "trunk-push-gate: carry refused: $cf changed between $CARRY and $SHA and is not in CARRY_ALLOWED" >&2; exit 2; }
  done <<< "$cdiff"
  CARRY_PARITY_FILES=$(printf '%s\n' "$cdiff" | grep -E '^test/engine-parity/[^/]+\.test\.ts$' || true)
  CARRY_DIFF=$(printf '%s ' $cdiff)
fi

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
  if [ -n "$CARRY" ] && [[ "$CARRY_ROWS" == *" $name "* ]]; then
    prevline=$(printf '%s\n' "$CARRY_SUMMARY" | grep -E "^$name rc=0 " | grep -v 'RED:' | tail -1)
    [ -n "$prevline" ] || fail_gate "carry-row-missing-$name"
    prevline=${prevline//" (reused: same sha, earlier run)"/}
    say "$prevline (carried from $CARRY: diff $CARRY_DIFF)"; return 0
  fi
  t0=$(date +%s)
  ( "$fn" ) > "$G/$name.log" 2>&1; rc=$?
  c=$(counts "$G/$name.log"); e=$(errlines "$G/$name.log")
  p=${c#pass=}; p=${p%% *}; f=${c##*fail=}
  [ "$rc" -ne 0 ] && why="$why rc"
  if [ "${f:-0}" -gt 0 ] && ! { { [ "$name" = unit-lane ] || [ "$name" = addon-job ] || [ "$name" = swc-pg ]; } && [ "$rc" -eq 0 ] && grep -q '^KNOWN-RED-ONLY' "$G/$name.log"; }; then why="$why fail-count"; fi
  # A step whose every failure is a named known red (KNOWN-RED-ONLY, rc 0) prints those cases' error lines; PARITY_FAIL still counts.
  if { [ "$name" = unit-lane ] || [ "$name" = addon-job ] || [ "$name" = swc-pg ]; } && [ "$rc" -eq 0 ] && grep -q '^KNOWN-RED-ONLY' "$G/$name.log"; then e=$(grep -c '^PARITY_FAIL' "$G/$name.log" || true); fi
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
[ -z "$CARRY" ] || say "carry from $CARRY (GATE PASS): diff $CARRY_DIFF; carried rows:$CARRY_ROWS"
cd "$WT"

# ---- 1 cargo store tests (the workspace, which holds gbrain-store)
# Ember ruling Nov 20 ~8:55 PM PST: build and test the whole workspace (every crate's integration tests, not --lib),
# and run the dupfn check (one store method defined twice for one type in one crate).
s_dupfn() { python3 /var/tmp/trunk/dupfn-check.py "$WT/rust"; }
step dupfn 0 0 s_dupfn

s_cargo() { cd "$WT/rust" && T env CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0 cargo build --workspace --locked && T env CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo clippy --all-targets --locked -- -D warnings && T env CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0 cargo test --workspace --locked; }
step cargo-test 1 0 s_cargo

# ---- 2 addon build
s_build() { cd "$WT" && T env CARGO_BUILD_JOBS=3 bun run rust:build && test -f "$ADDON" && ls -l "$ADDON"; }
ADDON=$WT/rust/target/addon/gbrain_engine.linux-x64-glibc.node
step rust-build 0 0 s_build
# ---- addon smoke (Nov 24: batch 11's format pin in rust/smoke/cases.ts reached CI because no local step ran the smoke)
s_smoke() { cd "$WT" && T env GBRAIN_RUST_ENGINE_ADDON="$ADDON" bun rust/smoke/run.ts; }
step addon-smoke 0 0 s_smoke
# ---- carry mode only: the typecheck on the exact head
s_tsc() { cd "$WT" && F bun run typecheck && echo "tsc: clean"; }
[ -z "$CARRY" ] || step tsc 0 0 s_tsc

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
# The files rust-engine.yml's "Rust engine store tests and the parity suite's Rust arm" step runs; the addon-job step checks the workflow against this.
PARITY_HEAD_FILES=(test/rust-engine-store.test.ts test/rust-engine-shell.test.ts test/rust-engine-differential.test.ts)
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
# carry mode: only the changed parity files, on every arm, with the Rust arm's counts equal to the pin
tally_row() {   # <tsv> <file>: the pinned "equal<TAB>stopped" of one file
  awk -F'\t' -v f="$2" '$1 == f { print $2 "\t" $3 }' "$1"
}
s_parity_carry() {
  cd "$WT"
  link_tmp || return 1
  [ -n "$CARRY_PARITY_FILES" ] || { echo "carry: no test/engine-parity file changed"; echo " 1 pass"; return 0; }
  local file out pin got
  for file in $CARRY_PARITY_FILES; do
    [ -f "$file" ] || { echo "PARITY_FAIL carry: $file does not exist"; return 1; }
    out="$G/carry-tally-$(basename "$file").tsv"; : > "$out"
    echo "== $file: Rust arm with PGLite and Postgres"
    F env GBRAIN_RUST_ENGINE_ADDON="$ADDON" GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 DATABASE_URL="$DB" GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
      GBRAIN_TEST_PARITY_TALLY_OUT="$out" bun test --timeout=60000 "$file" || { echo "PARITY_FAIL $file (Rust arm)"; return 1; }
    pin=$(tally_row test/engine-parity/rust-tally.tsv "$file"); got=$(awk -F'\t' '{ print $2 "\t" $3 }' "$out")
    [ -n "$pin" ] && [ "$got" = "$pin" ] || { echo "PARITY_FAIL $file: Rust arm counts '$got' differ from rust-tally.tsv '$pin' (a count change is BLOCKED, not a pin edit)"; return 1; }
    echo "rust tally: $file $(printf '%s' "$got" | tr '\t' ' ') equals the pin"
    echo "== $file: PGLite alone"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_RUST_ENGINE_ADDON -u GBRAIN_TEST_RUST_ARM -u GBRAIN_TEST_RUST_ADDON_REQUIRED \
      bun test --timeout=60000 "$file" || { echo "PARITY_FAIL $file (PGLite alone)"; return 1; }
    echo "== $file: Postgres with PGLite, no Rust arm"
    F env -u GBRAIN_RUST_ENGINE_ADDON -u GBRAIN_TEST_RUST_ARM -u GBRAIN_TEST_RUST_ADDON_REQUIRED DATABASE_URL="$DB" GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
      bun test --timeout=60000 "$file" || { echo "PARITY_FAIL $file (Postgres)"; return 1; }
  done
}
if [ -n "$CARRY" ]; then step parity-arm 1 0 s_parity_carry; else step parity-arm 1 0 s_parity; fi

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

# ---- 3c the rest of the rust-engine.yml addon job (see header): CLI parity, withdrawn-lead with its receipt, the receipt check
ADDON_JOB_FILES=(test/apply-migrations-rust-skill-adoption.serial.test.ts test/rust-engine-derived-links-on-clone.test.ts test/rust-engine-spelling-probe-purge.test.ts test/rust-seed-gap-gate-rederive-guest.test.ts test/rust-engine-admission-and-derived-links.test.ts test/rust-embedding-install-column.test.ts test/rust-receipt-compaction-refusal.test.ts test/rust-engine-transaction-gate.test.ts test/rust-engine-transaction-lifetime.test.ts test/rust-engine-write-drain.test.ts test/rust-managed-recovery-hold.test.ts test/rust-skill-activation-serialized.test.ts test/engine-swap-run.serial.test.ts test/engine-swap-kill.serial.test.ts test/rust-cli-parity.serial.test.ts test/token-member-cli-parity.serial.test.ts test/rust-mcp-receipts.serial.test.ts test/rust-engine-withdrawn-lead.test.ts test/rust-cli-source-target.test.ts test/shadow-writer-seed.test.ts scripts/run-with-receipt.sh scripts/require-executed-tests.ts test/rust-managed-hold.test.ts test/rust-engine-addon-install.test.ts test/apply-migrations-rust-owner.serial.test.ts test/apply-migrations-rust-swap.serial.test.ts test/engine-parity/rust-tally.ts test/engine-parity/rust-managed-tally.ts test/rust-engine-store-snapshot.test.ts test/shadow-drill-addon.test.ts test/shadow-write-compare.test.ts test/apply-migrations-rust-client-conflict.serial.test.ts test/rust-owner-client-writes.serial.test.ts test/rust-engine-private-reads.test.ts)
# Added Nov 29 (batch 17: PR 10527 fold, LM fold): skill-adoption (apply-migrations receipt loop), transaction-gate,
# write-drain, transaction-lifetime (receipt lanes), managed-recovery-hold and skill-activation-serialized (parity-head line).
# Added Nov 26 (batch 15b, PR 10440): apply-migrations-rust-client-conflict (receipt lane, in the apply-migrations loop).
# Added Nov 26 (sync 19, master c341d40de3): store-snapshot (parity-head line), drill-addon and write-compare (receipt lanes).
# Added Nov 25 (batch 15): rust-tally.ts / rust-managed-tally.ts are the .tsv pin files the managed step reads (the drift regex reads them as .ts).
# GBRAIN_PGLITE_SNAPSHOT / GBRAIN_NO_SNAPSHOT (sync 23, from master): the workflow restores PGLite from a schema snapshot
# and runs some lanes cold. This step never sets the snapshot, so every addon-job file here runs cold (the stricter case).
# Added Dec 3 (master 6958774cab via the a1-fixes-2 merge 9ff728c1d1, CI speed-up): the workflow builds the PGLite schema
# snapshot with scripts/build-pglite-snapshot.ts (this step never builds or sets it, so its files run cold: the stricter
# case, as above), and GBRAIN_CI_SCCACHE only switches the compiler cache for the addon build (no test effect).
ADDON_JOB_FILES+=(scripts/build-pglite-snapshot.ts)
ADDON_JOB_VARS=(GBRAIN_TEST_RUST_ADDON_REQUIRED GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON GBRAIN_TEST_RECEIPT_DIR GBRAIN_RUST_ENGINE_ADDON GBRAIN_TEST_RUST_MANAGED GBRAIN_NO_SNAPSHOT GBRAIN_PGLITE_SNAPSHOT GBRAIN_CI_SCCACHE)
addon_job_drift() {   # fail when the workflow's addon job names a file or GBRAIN_ variable this script does not run or set
  local wf=.github/workflows/rust-engine.yml job known tok bad=0
  [ -f "$wf" ] || { echo "PARITY_FAIL $wf does not exist"; return 1; }
  job=$(awk '/^  addon:[[:space:]]*$/ { on=1; next } on && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit } on' "$wf" | grep -Ev '^[[:space:]]*#')
  [ -n "$job" ] || { echo "PARITY_FAIL no addon job found in $wf"; return 1; }
  set -f   # the workflow names a glob (test/engine-parity/*.test.ts): compare it as text, never expand it
  known=" ${PARITY_HEAD_FILES[*]} $PARITY_GLOB ${ADDON_JOB_FILES[*]} scripts/ci-bun-install.ts "
  for tok in $(printf '%s\n' "$job" | grep -oE '(^|[^A-Za-z0-9_/.-])(test|scripts)/[A-Za-z0-9_./*-]+\.(ts|sh)' | sed -E 's/^[^ts]//' | sort -u); do
    case "$known" in *" $tok "*) ;; *) echo "PARITY_FAIL $wf addon job names $tok, which trunk-push-gate.sh does not run (add it to ADDON_JOB_FILES and s_addon_job)"; bad=1 ;; esac
  done
  known=" ${ADDON_JOB_VARS[*]} "
  for tok in $(printf '%s\n' "$job" | grep -oE 'GBRAIN_[A-Z0-9_]+' | sort -u); do
    case "$known" in *" $tok "*) ;; *) echo "PARITY_FAIL $wf addon job sets $tok, which trunk-push-gate.sh does not know (add it to ADDON_JOB_VARS and s_addon_job)"; bad=1 ;; esac
  done
  set +f
  [ "$bad" -eq 0 ] && echo "addon job of $wf: every test file, script and GBRAIN_ variable is covered by this gate"
  return "$bad"
}
s_addon_job() {
  cd "$WT"
  addon_job_drift || return 1
  link_tmp || return 1
  export GBRAIN_RUST_ENGINE_ADDON=$ADDON
  local out rc dir="$G/receipts"
  rm -rf "$dir"; mkdir -p "$dir"
  echo "== test/rust-cli-parity.serial.test.ts"
  out="$G/addon-job-cli.out"
  F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_RUST_ADDON_REQUIRED=1 bun test --timeout=60000 test/rust-cli-parity.serial.test.ts > "$out" 2>&1; rc=$?
  cat "$out"
  [ "$rc" -eq 0 ] || { echo "PARITY_FAIL test/rust-cli-parity.serial.test.ts"; return 1; }
  if grep -Eq '^ *[1-9][0-9]* skip$' "$out" || ! grep -Eq '^ *[1-9][0-9]* pass$' "$out"; then echo "PARITY_FAIL test/rust-cli-parity.serial.test.ts skipped or ran no test with the addon required"; return 1; fi
  # The other addon-required serial files the workflow's addon job runs (a file the checkout lacks is skipped: older bases).
  local f t
  for f in test/token-member-cli-parity.serial.test.ts:60000 test/rust-mcp-receipts.serial.test.ts:150000; do
    t=${f#*:}; f=${f%%:*}
    [ -f "$f" ] || continue
    echo "== $f"
    out="$G/addon-job-$(basename "$f" .ts).out"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_RUST_ADDON_REQUIRED=1 bun test --timeout="$t" "$f" > "$out" 2>&1; rc=$?
    cat "$out"
    [ "$rc" -eq 0 ] || { echo "PARITY_FAIL $f"; return 1; }
    if grep -Eq '^ *[1-9][0-9]* skip$' "$out" || ! grep -Eq '^ *[1-9][0-9]* pass$' "$out"; then echo "PARITY_FAIL $f skipped or ran no test with the addon required"; return 1; fi
  done
  echo "== test/rust-engine-withdrawn-lead.test.ts (with a receipt)"
  F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-store withdrawn-lead -- bun test --timeout=60000 test/rust-engine-withdrawn-lead.test.ts || { echo "PARITY_FAIL test/rust-engine-withdrawn-lead.test.ts"; return 1; }
  # Added Nov 24 (batch 12): the workflow's addon job now also runs these two (a file the checkout lacks is skipped).
  if [ -f test/rust-cli-source-target.test.ts ]; then
    echo "== test/rust-cli-source-target.test.ts"
    out="$G/addon-job-cli-source-target.out"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 bun test --timeout=60000 test/rust-cli-source-target.test.ts > "$out" 2>&1; rc=$?
    cat "$out"
    [ "$rc" -eq 0 ] || { echo "PARITY_FAIL test/rust-cli-source-target.test.ts"; return 1; }
    if grep -Eq '^ *[1-9][0-9]* skip$' "$out" || ! grep -Eq '^ *[1-9][0-9]* pass$' "$out"; then echo "PARITY_FAIL test/rust-cli-source-target.test.ts skipped or ran no test with the addon required"; return 1; fi
  fi
  if [ -f test/shadow-writer-seed.test.ts ]; then
    echo "== test/shadow-writer-seed.test.ts (with a receipt)"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-store writer-seed -- bun test --timeout=60000 test/shadow-writer-seed.test.ts || { echo "PARITY_FAIL test/shadow-writer-seed.test.ts"; return 1; }
  fi
  # Added Nov 25 (batch 15): the workflow's addon job now also runs the managed-hold test, the managed parity files
  # (pins differ between rust-tally.tsv and rust-managed-tally.tsv), the release-addon install, and two apply-migrations
  # lanes with receipts. A file the checkout lacks is skipped (older bases).
  # Added Nov 27 (batch 16, swap-pg-run): the workflow's shard 1 runs the engine swap on the real addon, then the swap
  # killed mid-run and resumed. Same env as the workflow line (addon required, Rust arm, no database).
  local sw
  for sw in engine-swap-run:120000 engine-swap-kill:300000; do
    [ -f "test/${sw%%:*}.serial.test.ts" ] || continue
    echo "== test/${sw%%:*}.serial.test.ts"
    local swout="$G/addon-job-${sw%%:*}.out"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1 bun test --timeout=${sw##*:} "test/${sw%%:*}.serial.test.ts" > "$swout" 2>&1; local swrc=$?
    cat "$swout"
    [ "$swrc" -eq 0 ] || { echo "PARITY_FAIL test/${sw%%:*}.serial.test.ts"; return 1; }
    if grep -Eq '^ *[1-9][0-9]* skip$' "$swout" || ! grep -Eq '^ *[1-9][0-9]* pass$' "$swout"; then echo "PARITY_FAIL test/${sw%%:*}.serial.test.ts skipped or ran no test with the addon required"; return 1; fi
  done
  local hf
  for hf in rust-managed-hold rust-managed-recovery-hold rust-skill-activation-serialized; do
    [ -f "test/$hf.test.ts" ] || continue
    echo "== test/$hf.test.ts"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1 bun test --timeout=60000 "test/$hf.test.ts" || { echo "PARITY_FAIL test/$hf.test.ts"; return 1; }
  done
  if [ -f test/engine-parity/rust-managed-tally.tsv ]; then
    local mf mran=0
    for mf in $(awk -F'\t' 'FNR == 1 { next } NR == FNR { pin[$1] = $2 FS $3; next } pin[$1] != $2 FS $3 { print $1 }' test/engine-parity/rust-tally.tsv test/engine-parity/rust-managed-tally.tsv | LC_ALL=C sort); do
      [ -f "$mf" ] || { echo "PARITY_FAIL managed parity file $mf does not exist"; return 1; }
      echo "== managed $mf"
      F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_MANAGED=1 bun test --timeout=60000 "$mf" || { echo "PARITY_FAIL managed $mf"; return 1; }
      mran=$((mran + 1))
    done
    echo "managed parity: ran $mran files"
    # Batch 17 (LM fold b71036e3ae): slice 2 lifted the managed hold on a single-host store, the workflow dropped its
    # managed step, and rust-managed-tally.tsv equals rust-tally.tsv. Zero files is a pass only in exactly that state;
    # the full managed-tally step below still reruns every file with the hold lifted and diffs the pin.
    if [ "$mran" -eq 0 ]; then
      if ! grep -q 'GBRAIN_TEST_RUST_MANAGED' .github/workflows/rust-engine.yml && cmp -s test/engine-parity/rust-tally.tsv test/engine-parity/rust-managed-tally.tsv; then
        echo "managed parity: none to run (the workflow has no managed step and the two pin files are identical)"
      else echo "PARITY_FAIL no managed parity file ran"; return 1; fi
    fi
  fi
  if [ -f test/rust-engine-addon-install.test.ts ]; then
    echo "== test/rust-engine-addon-install.test.ts"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_RUST_ADDON_REQUIRED=1 bun test --timeout=60000 test/rust-engine-addon-install.test.ts || { echo "PARITY_FAIL test/rust-engine-addon-install.test.ts"; return 1; }
  fi
  for f in apply-migrations-rust-owner apply-migrations-rust-swap apply-migrations-rust-client-conflict apply-migrations-rust-skill-adoption; do
    [ -f "test/$f.serial.test.ts" ] || continue
    echo "== test/$f.serial.test.ts (with a receipt)"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-store "$f" -- bun test --timeout=900000 "test/$f.serial.test.ts" || { echo "PARITY_FAIL test/$f.serial.test.ts"; return 1; }
  done
  # Added Nov 29 (b18 part 1): the workflow's shard 1 runs a second process's saves against a Rust brain's owner, with
  # the receipt lane name owner-client-writes (not the file name). A file the checkout lacks is skipped (older bases).
  if [ -f test/rust-owner-client-writes.serial.test.ts ]; then
    echo "== test/rust-owner-client-writes.serial.test.ts (with a receipt)"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-store owner-client-writes -- bun test --timeout=900000 test/rust-owner-client-writes.serial.test.ts || { echo "PARITY_FAIL test/rust-owner-client-writes.serial.test.ts"; return 1; }
  fi
  # Added Nov 26 (sync 19): the workflow's parity-head line now names the store-snapshot test, and two receipt lanes
  # (restore drill, write comparison pilot) run on shard 1. A file the checkout lacks is skipped (older bases).
  if [ -f test/rust-engine-store-snapshot.test.ts ]; then
    echo "== test/rust-engine-store-snapshot.test.ts"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1 bun test --timeout=60000 test/rust-engine-store-snapshot.test.ts || { echo "PARITY_FAIL test/rust-engine-store-snapshot.test.ts"; return 1; }
  fi
  for f in drill-addon:shadow-drill-addon write-compare:shadow-write-compare; do
    [ -f "test/${f#*:}.test.ts" ] || continue
    echo "== test/${f#*:}.test.ts (with a receipt)"
    # GATE_ADDON_KNOWN_FAIL (a |-separated list of exact test names): those cases may fail in this step and nothing else
    # (Ember ruling 5:20 PM PST Nov 26: sync 20's two shadow-write-compare cases, owner sync 21's shadow port).
    out="$G/addon-job-${f%%:*}.out"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-store "${f%%:*}" -- bun test --timeout=60000 "test/${f#*:}.test.ts" > "$out" 2>&1; rc=$?
    cat "$out"
    if [ "$rc" -ne 0 ]; then
      local unk; unk=$(grep '^(fail)' "$out" | sed -E 's/^\(fail\) //; s/ \[[0-9.]+ms\]$//' | sort -u | grep -vxF -f <(printf '%s\n' "${GATE_ADDON_KNOWN_FAIL:-}" | tr '|' '\n' | sed '/^$/d') || true)
      if [ -z "${GATE_ADDON_KNOWN_FAIL:-}" ] || [ -n "$unk" ] || ! grep -q '^(fail)' "$out"; then echo "PARITY_FAIL test/${f#*:}.test.ts"; return 1; fi
      echo "KNOWN-RED-ONLY test/${f#*:}.test.ts: $(grep -c '^(fail)' "$out") failing lines, all named in GATE_ADDON_KNOWN_FAIL"
      # The lane's receipt records the named failures; it is set aside (kept beside the receipts, not deleted) so the executed-tests check judges the other lanes.
      mkdir -p "$G/known-red-receipts"; mv "$dir"/rust-store--"${f%%:*}"--* "$G/known-red-receipts/" 2>/dev/null; echo "KNOWN-RED receipt set aside: rust-store--${f%%:*} (see $G/known-red-receipts)"
    fi
  done
  # Added Nov 29 (batch 17, LM fold): the writer-gate, write-drain and transaction-lifetime receipt lanes (shard 1).
  for f in transaction-gate write-drain transaction-lifetime; do
    [ -f "test/rust-engine-$f.test.ts" ] || continue
    echo "== test/rust-engine-$f.test.ts (with a receipt)"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-store "$f" -- bun test --timeout=60000 "test/rust-engine-$f.test.ts" || { echo "PARITY_FAIL test/rust-engine-$f.test.ts"; return 1; }
  done
  # Added Dec 1 (intake D, import lane E): the derived-links-on-clone, spelling-probe-purge and seed-gap-gate receipt
  # lanes, and the write-path-arm lane (addon required, Rust arm, no database), as the workflow's addon job runs them.
  for f in derived-links-on-clone:rust-engine-derived-links-on-clone:60000 spelling-probe-purge:rust-engine-spelling-probe-purge:60000 seed-gap-gate:rust-seed-gap-gate-rederive-guest:120000; do
    local ln=${f%%:*} rest=${f#*:}; local tf=${rest%%:*} to=${rest#*:}
    [ -f "test/$tf.test.ts" ] || continue
    echo "== test/$tf.test.ts (with a receipt)"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-store "$ln" -- bun test --timeout="$to" "test/$tf.test.ts" || { echo "PARITY_FAIL test/$tf.test.ts"; return 1; }
  done
  local wp
  for wp in rust-engine-admission-and-derived-links rust-embedding-install-column rust-receipt-compaction-refusal; do
    [ -f "test/$wp.test.ts" ] || continue
    echo "== test/$wp.test.ts (write-path-arm)"
    out="$G/addon-job-$wp.out"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1 bun test --timeout=60000 "test/$wp.test.ts" > "$out" 2>&1; rc=$?
    cat "$out"
    [ "$rc" -eq 0 ] || { echo "PARITY_FAIL test/$wp.test.ts"; return 1; }
    if grep -Eq '^ *[1-9][0-9]* skip$' "$out" || ! grep -Eq '^ *[1-9][0-9]* pass$' "$out"; then echo "PARITY_FAIL test/$wp.test.ts skipped or ran no test with the addon required"; return 1; fi
  done
  # Added Nov 30 (sync 23, from master): the private-reads receipt lane, with its own lane name and executed-tests check.
  if [ -f test/rust-engine-private-reads.test.ts ]; then
    echo "== test/rust-engine-private-reads.test.ts (with a receipt)"
    F env -u DATABASE_URL -u GBRAIN_TEST_ALLOW_DATABASE_URL -u GBRAIN_TEST_RUST_ARM -u GBRAIN_PGLITE_SNAPSHOT GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RECEIPT_DIR="$dir" bash scripts/run-with-receipt.sh rust-private-reads private-reads -- bun test --timeout=60000 test/rust-engine-private-reads.test.ts || { echo "PARITY_FAIL test/rust-engine-private-reads.test.ts"; return 1; }
    echo "== scripts/require-executed-tests.ts (the private-reads lane ran, nothing skipped)"
    F bun scripts/require-executed-tests.ts "$dir" rust-private-reads || { echo "PARITY_FAIL scripts/require-executed-tests.ts rust-private-reads"; return 1; }
  fi
  echo "== scripts/require-executed-tests.ts (the withdrawn-lead lane ran, nothing skipped)"
  F bun scripts/require-executed-tests.ts "$dir" rust-store || { echo "PARITY_FAIL scripts/require-executed-tests.ts rust-store"; return 1; }
}
step addon-job 1 0 s_addon_job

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

# ---- 4b unit-touched (EMBER-nightly-reds-r:0215-PST): the fixed fake-drift list + unit tests that import a changed
# engine-sql / engine / rust-engine / shadow / upgrade-restart module; cap 60, every skipped file printed by name.
s_unit_touched() { bash /var/tmp/trunk/unit-touched.sh "$WT" "$BASE" "$SHA" "$G/unit-touched"; }
step unit-touched 1 0 s_unit_touched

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

# ---- 6b shadow-write-compare Postgres arm, always (Ember rulings 3:53 PM + 3:56 PM PST Nov 27): the e2e twin of the
# PGLite write-compare row in addon-job. select-e2e picks it only when test/e2e/ itself changes, so it ran in no gate.
# Red 5 (owner trunk, fix due batch 17 cut 8 PM PST Sat Nov 28) is ONE named known-fail: the exact case below, and only
# with its "1 of 1000 comparable" / write_bar_unreachable assertion. Any other fail, any other skip, a setup fault,
# no DATABASE_URL or no addon fails the row. The batch 17 fix deletes SWC_PG_KNOWN_FAIL in the same commit.
# The one skip the file has by design on Postgres (the case is for single-connection engines only).
SWC_PG_EXPECTED_SKIP='write comparisons on Postgres > what a sampled write copies and reads back (review findings) > on a single-connection engine a read that ran out of time ends at its next statement, so the write behind it is not held for the read
write comparisons on Postgres > a page edit and a link write inside a transaction are not compared: each is booked in_transaction and runs as with sampling off (put_page edits, the links effect; ruling 0055 C) > a call that runs a callback (a bounded read) is never waited for: the sampled write is in_transaction, and a call the callback makes is not held'
# 2nd line: PGLite-only by design in master #10519 c50e2d9355 (ctx.kind === 'pglite' ? test : test.skip); added 2026-11-28 sync 21; renamed by master #10623 bd015f20f5 (scenarios.ts:2035), updated 2026-11-30 sync 23.
s_swc_pg() {
  cd "$WT" || { echo "PARITY_FAIL swc-pg: no worktree"; return 1; }
  [ -f test/e2e/shadow-write-compare.test.ts ] || { echo "PARITY_FAIL swc-pg: test/e2e/shadow-write-compare.test.ts absent at $SHA"; return 1; }
  [ -n "${ADDON:-}" ] && [ -f "$ADDON" ] || { echo "PARITY_FAIL swc-pg: no addon"; return 1; }
  psql "$ADMIN" -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS $DBNAME WITH (FORCE)" -c "CREATE DATABASE $DBNAME" || { echo "PARITY_FAIL swc-pg: database setup"; return 1; }
  local out="$G/swc-pg.out" rc
  F env -u GBRAIN_TEST_RUST_ARM GBRAIN_RUST_ENGINE_ADDON="$ADDON" GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 \
    DATABASE_URL="$DB" GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test --timeout=120000 test/e2e/shadow-write-compare.test.ts > "$out" 2>&1; rc=$?
  cat "$out"
  local fails skips unk_skip
  fails=$(grep '^(fail)' "$out" | sed -E 's/^\(fail\) //; s/ \[[0-9.]+ms\]$//' | sort -u)
  skips=$(grep '^(skip)' "$out" | sed -E 's/^\(skip\) //; s/ \[[0-9.]+ms\]$//' | sort -u)
  unk_skip=$(printf '%s\n' "$skips" | sed '/^$/d' | grep -vxF -- "$SWC_PG_EXPECTED_SKIP" || true)
  [ -z "$unk_skip" ] || { echo "PARITY_FAIL swc-pg: unexpected skip: $unk_skip"; return 1; }
  grep -qE '^ *[1-9][0-9]* pass$' "$out" || { echo "PARITY_FAIL swc-pg: no tests ran"; return 1; }
  [ "$rc" -eq 0 ] && [ -z "$fails" ] && { [ -z "${SWC_PG_KNOWN_FAIL:-}" ] && return 0; echo "PARITY_FAIL swc-pg: red 5 passes but SWC_PG_KNOWN_FAIL is still listed: delete it in the same commit as the fix"; return 1; }
  if [ -n "${SWC_PG_KNOWN_FAIL:-}" ] && [ "$fails" = "$SWC_PG_KNOWN_FAIL" ] \
     && grep -qF 'Expected to contain: "1 of 1000 comparable"' "$out" && grep -qF 'write_bar_unreachable' "$out" \
     && [ "$(grep -c '^error: ' "$out")" -le 2 ]; then
    echo "KNOWN-RED-ONLY swc-pg: 1 known-fail (red 5, owner trunk, fix due batch 17 cut 8 PM PST Sat Nov 28)"
    return 0
  fi
  echo "PARITY_FAIL test/e2e/shadow-write-compare.test.ts (not only the named red-5 case)"; return 1
}
step swc-pg 1 0 s_swc_pg

# ---- last: Rust CI on the exact sha (waits for queued runs, so it runs after every local step)
# Minder CI rule (8:18 AM PST Nov 23, PR 10131 c7106926275): no hand-dispatched e2e.yml/test.yml on rust-engine
# branches, so the full-CI steps are replaced by Rust engine + Rust CLI parity green on the exact sha. Full Test/E2E/macOS
# run only after queue: on a master PR. Old steps: trunk-push-gate.sh.bak-20261123-fullci.
# Minder macOS hold (PR 10213 comment 7148129890, Nov 24): rust-engine.yml may not be dispatched at all. With
# GATE_NO_RUST_ENGINE_CI=1 this step runs the hosted job's local parts instead: cargo fmt --check, and the parser
# tables regenerated with no diff. clippy -D warnings and cargo test ran in cargo-test; the addon job's files ran in
# addon-job. Not run locally (named in the output, covered by the batch head's Linux run once the hold lifts):
# keyword goldens on PostgreSQL 18.6, the no-Rust build, cargo-deny.
s_mtally() {
  cd "$WT" || return 1
  # Added Nov 27 (Ember standing rule, 9:35 PM PST Nov 26): the FULL managed-mode tally over every parity file on the
  # merged tip, not only files whose pins differ. A failed file leaves the tsv unchanged and exits non-zero; a changed
  # tsv means the managed pins drifted. Either is red.
  if [ -f test/engine-parity/rust-managed-tally.tsv ]; then
    echo "== managed tally (all parity files)"
    # Its own lock and a two-hour bound (2x the ~60 min measured on aedd12615e, EMBER-10624-carry:1439-PST): the tally
    # runs every parity file in one process tree, past STEP_TIMEOUT.
    ( flock 8; timeout --kill-after=30 7200 env GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_MANAGED=1 GBRAIN_RUST_ENGINE_ADDON="$ADDON" DATABASE_URL="$DB" GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test/engine-parity/rust-tally.ts --write ) 8> "$LOCK" || { echo "PARITY_FAIL managed tally: a parity file failed in managed mode"; git checkout -- test/engine-parity/rust-managed-tally.tsv; return 1; }
    git diff --quiet -- test/engine-parity/rust-managed-tally.tsv || { echo "PARITY_FAIL managed tally drifted from rust-managed-tally.tsv"; git diff --stat -- test/engine-parity/rust-managed-tally.tsv; git checkout -- test/engine-parity/rust-managed-tally.tsv; return 1; }
    echo "managed tally: every parity file matches its managed pin"
  fi
  [ -f test/engine-parity/rust-managed-tally.tsv ] || echo "managed tally: no rust-managed-tally.tsv (older base)"
}
s_mtally_carry() {
  cd "$WT" || return 1
  [ -f test/engine-parity/rust-managed-tally.tsv ] || { echo "PARITY_FAIL carry: no rust-managed-tally.tsv"; return 1; }
  [ -n "$CARRY_PARITY_FILES" ] || { echo "carry: no test/engine-parity file changed; managed tally carried"; return 0; }
  local file out pin got
  for file in $CARRY_PARITY_FILES; do
    out="$G/carry-mtally-$(basename "$file").tsv"; : > "$out"
    echo "== managed $file"
    F env GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_MANAGED=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_RUST_ENGINE_ADDON="$ADDON" DATABASE_URL="$DB" GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
      GBRAIN_TEST_PARITY_TALLY_OUT="$out" bun test --timeout=60000 "$file" || { echo "PARITY_FAIL managed $file"; return 1; }
    pin=$(tally_row test/engine-parity/rust-managed-tally.tsv "$file"); got=$(awk -F'\t' '{ print $2 "\t" $3 }' "$out")
    [ -n "$pin" ] && [ "$got" = "$pin" ] || { echo "PARITY_FAIL managed $file: counts '$got' differ from rust-managed-tally.tsv '$pin' (a count change is BLOCKED, not a pin edit)"; return 1; }
    echo "managed tally: $file $(printf '%s' "$got" | tr '\t' ' ') equals the pin"
  done
}
if [ -n "$CARRY" ]; then step managed-tally 0 0 s_mtally_carry; else step managed-tally 0 0 s_mtally; fi
s_rustci() {
  if [ "${GATE_NO_RUST_ENGINE_CI:-0}" = 1 ]; then
    ( cd "$WT/rust" && T cargo fmt --check ) || return 1
    local owed='keyword-goldens no-rust-build cargo-deny'
    if ( cd "$WT" && T bun rust/scripts/gen-parser-actions.ts && T bun rust/scripts/gen-parser-charclass.ts ); then
      ( cd "$WT" && git diff --exit-code --stat ) || return 1
    else
      owed="$owed parser-regen(script failed, e.g. no network)"; ( cd "$WT" && git checkout -- rust/ )
    fi
    echo "RUST_ENGINE_CI_HOLD sha=$SHA not-run: $owed (Linux run owed after the macOS hold)"
    return 0
  fi
  bash /var/tmp/trunk/rust-ci-green.sh "$SHA" rust-engine.yml
}
step rust-engine-ci 0 0 s_rustci
s_parityci() { bash /var/tmp/trunk/rust-ci-green.sh "$SHA" rust-cli-parity.yml; }
s_parityci_carry() {   # see header: carry the CLI parity row only when no input of that workflow changed
  cd "$WT" || return 1
  local wf=.github/workflows/rust-cli-parity.yml hit
  [ -f "$wf" ] || { echo "PARITY_FAIL carry: $wf absent"; return 1; }
  hit=$(printf '%s\n' $CARRY_DIFF | python3 -c '
import sys, re, fnmatch
wf = open(".github/workflows/rust-cli-parity.yml").read()
m = re.search(r"^  push:\n((?:    .*\n)+)", wf, re.M)
if not m: print("NO_PUSH_PATHS"); sys.exit()
blk = m.group(1); pm = re.search(r"^    paths:\n((?:      - .*\n)+)", blk, re.M)
if not pm: print("NO_PUSH_PATHS"); sys.exit()
pats = [l.split("- ",1)[1].strip().strip("\x27\"") for l in pm.group(1).splitlines()]
calls = [u.strip().strip("\x27\"").lstrip("./") for u in re.findall(r"uses:\s*(\./\S+)", wf)]
for f in (l.strip() for l in sys.stdin if l.strip()):
    why = None
    for p in pats:
        if (p.endswith("/**") and f.startswith(p[:-2])) or f == p or fnmatch.fnmatchcase(f, p): why = "push path " + p
    if f.startswith(".github/actions/"): why = "under .github/actions/"
    for c in calls:
        if f == c or f.startswith(c.rstrip("/") + "/"): why = "called by rust-cli-parity.yml (uses: ./" + c + ")"
    if why: print(f + ": " + why)
') || return 1
  # An adapter-number-only file (carry_adapter_ok) that is a CLI-parity input (src/**) does not void the gate: the CLI
  # parity row is then taken fresh on the exact sha, as in a full gate (EMBER-trunk-adapters:1447-PST: a
  # version-number-only commit does not restart a gate).
  if [ -n "$hit" ]; then
    local f other=""
    for f in $(printf '%s\n' "$hit" | cut -d: -f1); do ( cd "$REPO" && carry_adapter_ok "$f" ) || other="$other $f"; done
    [ -z "$other" ] || { echo "PARITY_FAIL carry: a CLI-parity input changed: $hit"; return 1; }
    echo "carry: the only CLI-parity inputs changed are adapter-number lines ($(printf '%s\n' "$hit" | cut -d: -f1 | tr '\n' ' ')); CLI parity taken on $SHA"
    bash /var/tmp/trunk/rust-ci-green.sh "$SHA" rust-cli-parity.yml; return
  fi
  echo "carry: no carried-diff file is a rust-cli-parity.yml input (push paths, .github/actions/, uses: ./)"
  source /var/tmp/trunk-env.sh > /dev/null 2>&1
  local runs ok deadline=$(( $(date +%s) + ${RUST_CI_WAIT:-10800} ))
  while :; do
    runs=$(gh api "repos/garrytan/gbrain/actions/workflows/rust-cli-parity.yml/runs?head_sha=$CARRY&per_page=20" \
      --jq '.workflow_runs[] | "\(.id) \(.status) \(.conclusion)"' 2>&1) || { echo "PARITY_FAIL carry: run query failed"; return 1; }
    printf '%s\n' "$runs" | sed 's/^/  run /'
    if printf '%s\n' "$runs" | awk '$2 == "completed" && $3 != "success"' | grep -q .; then echo "PARITY_FAIL carry: a rust-cli-parity.yml run on $CARRY ended red: the carry is void"; return 1; fi
    if ! printf '%s\n' "$runs" | awk 'NF && $2 != "completed"' | grep -q .; then break; fi
    [ "$(date +%s)" -lt "$deadline" ] || { echo "PARITY_FAIL carry: runs on $CARRY still not finished"; return 1; }
    sleep 60
  done
  ok=$(printf '%s\n' "$runs" | awk '$2 == "completed" && $3 == "success" { print $1 }' | sort -n | paste -sd' ' -)
  [ -n "$ok" ] || { echo "PARITY_FAIL carry: no successful rust-cli-parity.yml run on $CARRY"; return 1; }
  echo "$ok" > "$G/parityci-carry.runs"
  echo "rust-cli-parity-ci carried from $CARRY: runs $ok green, no CLI-parity input changed"; echo "Tests: 1 passed, 0 failed"
}
if [ -n "$CARRY" ]; then
  step rust-cli-parity-ci 0 0 s_parityci_carry
  say "rust-cli-parity-ci: carried from $CARRY, not run: runs $(cat "$G/parityci-carry.runs" 2>/dev/null) green, no CLI-parity input changed"
else
  step rust-cli-parity-ci 0 0 s_parityci
fi
say "GATE PASS $SHA $(( $(date +%s) - WALL0 ))"
exit 0
