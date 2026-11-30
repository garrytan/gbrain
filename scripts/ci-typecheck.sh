#!/usr/bin/env bash
# The typecheck step of test.yml and macos-validation.yml: run the incremental
# tsc, and if it aborts, run it once more from cold.
#
# Usage: scripts/ci-typecheck.sh <command>...   (test.yml: bun run typecheck)
#
# The job restores node_modules/.cache/gbrain-typecheck.tsbuildinfo from this
# head's cache entry or, failing that, from the newest entry of any head with
# the same bun.lock and tsconfig.json. Seeded from a distant head, an
# incremental tsc holds the old and the new program at once and dies at the
# heap cap (V8 "Ineffective mark-compacts near heap limit", exit 134) while a
# cold run of the same tree fits. Rerunning the job restores the same stale
# file, so it fails the same way every time.
#
# So: an attempt that ends by abort or signal (exit status above 128) deletes
# the buildinfo and runs once more, cold. Any other status ends the step at
# once with that status, so a type error (tsc exits 1 or 2) is never retried,
# and neither is an attempt cut off by its own time limit (timeout exits 124),
# unless GBRAIN_TYPECHECK_COLD_AFTER_TIMEOUT below says so.
#
# Writes state_written=true|false to $GITHUB_OUTPUT: false when the last
# attempt aborted or hit its time limit, because tsc then wrote no state. The
# cache-save step saves only on true; saving the restored file under this
# head's key would make every rerun restore it again.
#
# GBRAIN_TYPECHECK_ATTEMPT_SECONDS bounds each attempt (default 360, the
# measured bound test.yml's step had before the retry), through timeout(1),
# gtimeout, or with neither (GitHub's macOS runners ship neither: a single
# attempt there ran 18 minutes past a 900 s bound, job 141897216077) a
# watchdog in this script that ends the attempt's process group the same way
# and exits 124. Before it ends an attempt it prints the memory, swap and load
# it saw, so a run cut off by swapping says so.
#
# GBRAIN_TYPECHECK_COLD_AFTER_TIMEOUT=1 (macos-validation.yml) also treats an
# attempt that started from a restored buildinfo and hit its limit like an
# abort: a seeded tsc that swaps runs far past a cold one (234 s cold on the
# Intel runner), so the buildinfo is deleted and the check runs once more,
# cold. A cold attempt that hits its limit is never retried.
set -uo pipefail

[ "$#" -gt 0 ] || { echo "usage: scripts/ci-typecheck.sh <command>..." >&2; exit 64; }
BUILDINFO=node_modules/.cache/gbrain-typecheck.tsbuildinfo
SECONDS_PER_ATTEMPT="${GBRAIN_TYPECHECK_ATTEMPT_SECONDS:-360}"

record() {
  local written=true
  { [ "$1" -gt 128 ] || [ "$1" -eq 124 ]; } && written=false
  [ -n "${GITHUB_OUTPUT:-}" ] && echo "state_written=$written" >> "$GITHUB_OUTPUT"
  return 0
}

LIMIT_BIN=""
if command -v timeout >/dev/null 2>&1; then LIMIT_BIN=timeout
elif command -v gtimeout >/dev/null 2>&1; then LIMIT_BIN=gtimeout
fi

pressure() {
  if [ "$(uname)" = Darwin ]; then
    echo "swap: $(sysctl -n vm.swapusage 2>/dev/null); load: $(sysctl -n vm.loadavg 2>/dev/null)"
    memory_pressure -Q 2>/dev/null | grep -i 'free percentage' || true
  else
    grep -E '^(MemAvailable|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null | tr -s ' ' | paste -sd ';' -
    echo "load: $(cat /proc/loadavg 2>/dev/null)"
  fi
  ps -A -o rss= -o comm= 2>/dev/null | sort -rn | head -3 | awk '{ printf "rss %d MB %s\n", $1 / 1024, $2 }'
}

# One attempt under its limit; exits 124 when the limit ended it, as timeout(1) does.
attempt() {
  if [ -n "$LIMIT_BIN" ]; then "$LIMIT_BIN" "$SECONDS_PER_ATTEMPT" "$@"; return; fi
  local fired pid dog status
  fired=$(mktemp "${TMPDIR:-/tmp}/gbrain-typecheck-limit.XXXXXX") && rm -f "$fired"
  # Job control gives the attempt and the watchdog process groups of their own, so either ends with its children.
  set -m
  "$@" &
  pid=$!
  (
    sleep "$SECONDS_PER_ATTEMPT"
    : > "$fired"
    echo "::error title=typecheck time limit::tsc ran past ${SECONDS_PER_ATTEMPT}s; what the runner looked like then:"
    pressure
    kill -TERM -- "-$pid" 2>/dev/null
    sleep 10
    kill -KILL -- "-$pid" 2>/dev/null
  ) &
  dog=$!
  set +m
  wait "$pid"
  status=$?
  # On a fired limit, a child that outlived its leader's SIGTERM is killed now, before any cold retry starts.
  [ -e "$fired" ] && kill -KILL -- "-$pid" 2>/dev/null
  kill -TERM -- "-$dog" 2>/dev/null
  wait "$dog" 2>/dev/null
  if [ -e "$fired" ]; then rm -f "$fired"; return 124; fi
  return "$status"
}

seeded=false
[ -f "$BUILDINFO" ] && seeded=true
attempt "$@"
status=$?
if [ "$status" -eq 124 ] && [ "$seeded" = true ] && [ "${GBRAIN_TYPECHECK_COLD_AFTER_TIMEOUT:-0}" = 1 ]; then
  echo "::warning title=typecheck time limit::tsc from the restored buildinfo ran past ${SECONDS_PER_ATTEMPT}s; deleting $BUILDINFO and running it once more from cold"
elif [ "$status" -le 128 ]; then
  record "$status"
  exit "$status"
else
  echo "::warning title=typecheck aborted::tsc ended by abort or signal (exit $status) without a type error; deleting $BUILDINFO and running it once more from cold"
fi

rm -f "$BUILDINFO"
attempt "$@"
status=$?
record "$status"
if [ "$status" -gt 128 ]; then
  echo "::error title=typecheck aborted twice::tsc ended by abort or signal (exit $status) on the cold run too; this is not a type error"
fi
exit "$status"
