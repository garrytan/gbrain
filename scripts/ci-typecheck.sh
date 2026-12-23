#!/usr/bin/env bash
# The typecheck step of test.yml and macos-validation.yml: run the incremental
# tsc, and if it aborts, run it once more from cold.
#
# Usage: scripts/ci-typecheck.sh <command>...   (test.yml: bun run typecheck)
#
# The job restores node_modules/.cache/gbrain-typecheck.tsbuildinfo from this
# head's cache entry or, failing that, from the newest entry of any head with
# the same bun.lock and tsconfig.json. Seeded from a distant head, an
# incremental tsc holds the old and the new program at once and can run out of
# memory (TypeScript 5 died at its V8 heap cap, exit 134) while a cold run of
# the same tree fits. Rerunning the job restores the same stale
# file, so it fails the same way every time.
#
# So: an attempt that ends by abort or signal (exit status above 128, or 2 with
# a Go "panic:" or "fatal error:" line: TypeScript 7 is a Go program and exits
# 2 when it crashes, the same status as a type error), OR hits
# its time limit (exit 124) while a cached tsbuildinfo was present before the
# run (stale incremental state hanging tsc), deletes the buildinfo and runs
# once more, cold. A type error (tsc exits 1 or 2) or a cold timeout (exit 124
# with no cached tsbuildinfo) ends the step at once with no retry.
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

# An attempt with its output kept, so a crash of the Go compiler (exit 2) counts as an abort (134) and not as a type error.
run() {
  local status
  attempt "$@" > "$LOG" 2>&1
  status=$?
  cat "$LOG"
  [ "$status" -eq 2 ] && grep -Eq '^(panic|fatal error): ' "$LOG" && status=134
  return "$status"
}

LOG=$(mktemp "${TMPDIR:-/tmp}/gbrain-typecheck-output.XXXXXX") || exit 1
trap 'rm -f "$LOG"' EXIT
had_buildinfo=0
[ -f "$BUILDINFO" ] && had_buildinfo=1

run "$@"
status=$?
if [ "$status" -le 128 ] && { [ "$status" -ne 124 ] || [ "$had_buildinfo" -eq 0 ]; }; then
  record "$status"
  exit "$status"
fi

if [ "$status" -eq 124 ]; then
  echo "::warning title=typecheck timed out::tsc ran past ${SECONDS_PER_ATTEMPT}s with cached $BUILDINFO (exit 124); deleting $BUILDINFO and running it once more from cold"
else
  echo "::warning title=typecheck aborted::tsc ended by abort or signal (exit $status) without a type error; deleting $BUILDINFO and running it once more from cold"
fi
rm -f "$BUILDINFO"
run "$@"
status=$?
record "$status"
if [ "$status" -gt 128 ]; then
  echo "::error title=typecheck aborted twice::tsc ended by abort or signal (exit $status) on the cold run too; this is not a type error"
elif [ "$status" -eq 124 ]; then
  echo "::error title=typecheck timed out twice::tsc ran past ${SECONDS_PER_ATTEMPT}s on the cold run too (exit 124); this is not a type error"
fi
exit "$status"
