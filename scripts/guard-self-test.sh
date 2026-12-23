#!/usr/bin/env bash
# W0 fix-wave (Tier-1 #11 / D5.14): guard self-test harness.
#
# The audit found scripts/check-no-double-retry.sh had been PERMANENTLY GREEN
# since it shipped: its regex could not match the canonical banned shape, and
# its multi-line fallback was gated on pcregrep, which is installed nowhere.
# A guard that cannot fail is worse than no guard — it reads as coverage.
#
# This harness makes that class structurally impossible for scanner guards:
# every guard marked `selftest yes` in scripts/guards-manifest.tsv is run
# against test/fixtures/guards/<guard>/bad and every bad-<variant> sibling
# (EACH must exit non-zero on its own) and .../good (MUST exit 0), via the
# GBRAIN_GUARD_ROOT override each guard
# honors. Adding a self-test to a `todo` scanner = flip the manifest flag +
# drop two fixture files.
#
# Also prints total harness wall-clock (guard-runtime budget line, D4.5):
# fails if the self-test pass exceeds the budget, so guard sprawl shows up
# here before it shows up as slow `bun run verify`.
#
# Usage: scripts/guard-self-test.sh
# Exit:  0 = every self-tested guard fails on bad + passes on good.

set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT"

MANIFEST="scripts/guards-manifest.tsv"
FIXTURES="test/fixtures/guards"
BUDGET_SECONDS=30
START=$(date +%s)
failures=0
tested=0

if [ ! -f "$MANIFEST" ]; then
  echo "ERROR: $MANIFEST missing — the guard registry is load-bearing."
  exit 1
fi

spawn_guard() {
  local guard="$1" fixture_root="$2"
  case "$guard" in
    *.mjs) GBRAIN_GUARD_ROOT="$fixture_root" node "scripts/$guard" "$fixture_root" </dev/null >/dev/null 2>&1 & ;;
    *.ts)  GBRAIN_GUARD_ROOT="$fixture_root" bun "scripts/$guard" </dev/null >/dev/null 2>&1 & ;;
    *)     GBRAIN_GUARD_ROOT="$fixture_root" bash "scripts/$guard" </dev/null >/dev/null 2>&1 & ;;
  esac
  cur_pid=$!
}

# Every (guard, fixture tree) pair is an independent job (each reads only its
# own fixture root). Distribute pairs round-robin across GUARD_SELF_TEST_JOBS
# persistent worker subshells so each multi-fixture guard spreads evenly across
# workers without spawning a fresh `bash -c` process per fixture case (eliminates
# ~250 fork+exec calls on macOS while keeping bash 3.2 portability). Each pair
# records its exit code; verdicts print in manifest order below.
JOBS="${GUARD_SELF_TEST_JOBS:-4}"
case "$JOBS" in ''|*[!0-9]*|0*) JOBS=4 ;; esac
OUT_DIR="$(mktemp -d)"
worker_pids=()
cleanup() {
  local sig="${1:-}"
  trap - EXIT INT TERM
  for pid in ${worker_pids[@]+"${worker_pids[@]}"}; do
    kill "$pid" 2>/dev/null || true
  done
  for pid in ${worker_pids[@]+"${worker_pids[@]}"}; do
    wait "$pid" 2>/dev/null || true
  done
  worker_pids=()
  rm -rf "$OUT_DIR"
  case "$sig" in
    INT)  exit 130 ;;
    TERM) exit 143 ;;
  esac
}
trap 'cleanup' EXIT
trap 'cleanup INT' INT
trap 'cleanup TERM' TERM
export OUT_DIR
guards=()
case_idx=0
while IFS=$'\t' read -r guard klass selftest _notes; do
  case "$guard" in ''|'#'*) continue ;; esac
  [ "$selftest" = "yes" ] || continue
  guards+=("$guard")
  for tree in "$FIXTURES/$guard"/bad "$FIXTURES/$guard"/bad-* "$FIXTURES/$guard"/good; do
    if [ -d "$tree" ]; then
      slot=$((case_idx % JOBS))
      printf '%s\0%s\0' "$guard" "$tree" >> "$OUT_DIR/q.$slot"
      case_idx=$((case_idx + 1))
    fi
  done
done < "$MANIFEST"
slot=0
while [ "$slot" -lt "$JOBS" ]; do
  qfile="$OUT_DIR/q.$slot"
  if [ -s "$qfile" ]; then
    (
      cur_pid=""
      trap '[ -n "$cur_pid" ] && kill "$cur_pid" 2>/dev/null || true; [ -n "$cur_pid" ] && wait "$cur_pid" 2>/dev/null || true; exit 143' INT TERM
      while IFS= read -r -d '' g && IFS= read -r -d '' t; do
        rc=0
        spawn_guard "$g" "$t"
        wait "$cur_pid" || rc=$?
        cur_pid=""
        echo "$rc" > "$OUT_DIR/$g.${t##*/}.rc"
      done < "$qfile"
    ) &
    worker_pids+=("$!")
  fi
  slot=$((slot + 1))
done
for pid in ${worker_pids[@]+"${worker_pids[@]}"}; do
  if ! wait "$pid"; then
    echo "FAIL  guard self-test: worker could not run every fixture case"
    failures=$((failures + 1))
  fi
done
worker_pids=()

# One guard's verdict from its recorded exit codes; prints its result line and returns its failure count.
self_test_guard() {
  local guard="$1" bad good guard_ok=1 variants=0 failed=0 bad_tree rc
  bad="$FIXTURES/$guard/bad"
  good="$FIXTURES/$guard/good"
  if [ ! -d "$bad" ] || [ ! -d "$good" ]; then
    echo "FAIL  $guard: manifest says selftest=yes but fixtures missing under $FIXTURES/$guard/{bad,good}"
    return 1
  fi

  # bad/ plus any bad-<variant>/ trees (e.g. one per refactor-wave-1 module
  # dir): each must fail ON ITS OWN, proving the guard scans that location.
  for bad_tree in "$bad" "$FIXTURES/$guard"/bad-*; do
    [ -d "$bad_tree" ] || continue
    variants=$((variants + 1))
    rc="$(cat "$OUT_DIR/$guard.${bad_tree##*/}.rc" 2>/dev/null)"
    if [ -z "$rc" ]; then
      echo "FAIL  $guard: no exit code recorded for the known-bad fixture $(basename "$bad_tree")"
      failed=$((failed + 1))
      guard_ok=0
    elif [ "$rc" = "0" ]; then
      echo "FAIL  $guard: did NOT flag the known-bad fixture $(basename "$bad_tree") — the guard is a no-op there (the check-no-double-retry class)"
      failed=$((failed + 1))
      guard_ok=0
    elif [ "$rc" != "1" ]; then
      echo "FAIL  $guard: exited $rc on the known-bad fixture $(basename "$bad_tree") — a finding exits 1, so this run crashed or never started and proves nothing"
      failed=$((failed + 1))
      guard_ok=0
    fi
  done
  rc="$(cat "$OUT_DIR/$guard.good.rc" 2>/dev/null)"
  if [ -z "$rc" ]; then
    echo "FAIL  $guard: no exit code recorded for the known-good fixture"
    failed=$((failed + 1))
  elif [ "$rc" != "0" ]; then
    echo "FAIL  $guard: flagged the known-good fixture — false positive"
    failed=$((failed + 1))
  elif [ "$guard_ok" = "1" ]; then
    echo "ok    $guard (bad→fail x$variants, good→pass)"
  fi
  return "$failed"
}

for guard in "${guards[@]}"; do
  tested=$((tested + 1))
  self_test_guard "$guard"
  failures=$((failures + $?))
done

# Manifest completeness: every scripts/check-* guard must have a manifest row
# (new guards can't silently skip classification).
for f in scripts/check-*.sh scripts/check-*.mjs scripts/check-*.ts; do
  base="$(basename "$f")"
  # The .ts companion of check-engine-dynamic-import is an implementation file.
  [ "$base" = "check-engine-dynamic-import.ts" ] && continue
  if ! grep -q "^${base}	" "$MANIFEST"; then
    echo "FAIL  $base: no row in $MANIFEST — classify it (scanner|buildfresh|repostate)"
    failures=$((failures + 1))
  fi
done

ELAPSED=$(( $(date +%s) - START ))
echo "guard self-test: $tested guard(s) self-tested, ${ELAPSED}s (budget ${BUDGET_SECONDS}s)"
if [ "$ELAPSED" -gt "$BUDGET_SECONDS" ]; then
  echo "FAIL  guard self-test exceeded the ${BUDGET_SECONDS}s runtime budget — trim fixtures or parallelize before adding more"
  # Slow is not blind: with every guard proven, verify shows this and goes on.
  if [ "$failures" -eq 0 ]; then
    echo "GBRAIN_CHECK_SHOWN: trim fixtures or raise GUARD_SELF_TEST_JOBS until bun run check:guard-self-test takes under ${BUDGET_SECONDS}s"
    exit 1
  fi
  failures=$((failures + 1))
fi

if [ "$failures" -gt 0 ]; then
  echo "ERROR: $failures guard self-test failure(s)."
  exit 1
fi
echo "OK: all self-tested guards catch their bad fixtures and pass their good ones"
