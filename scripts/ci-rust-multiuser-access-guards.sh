#!/usr/bin/env bash
# The access-guard lane of the multi-user trunk (.github/workflows/rust-multiuser-selfcheck.yml, job access-guards):
# runs every file of the committed list scripts/multiuser-access-guard-units.txt, one Bun process per file. These
# units pin who may read what on a multi-user Rust brain; before this lane they ran only in a local pre-push gate.
# Every file runs, whatever an earlier file did. The run is red when any file fails, when a listed file does not
# exist, or when the list names no file. The summary names each such file.
#
# Usage: scripts/ci-rust-multiuser-access-guards.sh
#   GUARD_LIST    the list file (default: scripts/multiuser-access-guard-units.txt); '#' lines and blank lines are skipped
#   GUARD_RUNNER  the command each file is passed to (default: bun test --timeout=120000)
#   GUARD_LOG     the combined log (default: $RUNNER_TEMP/access-guards.log or ./access-guards.log)
set -uo pipefail
list="${GUARD_LIST:-scripts/multiuser-access-guard-units.txt}"
RUNNER="${GUARD_RUNNER:-bun test --timeout=120000}"
log="${GUARD_LOG:-${RUNNER_TEMP:-.}/access-guards.log}"
if [ ! -f "$list" ]; then echo "::error::access-guard list $list does not exist"; exit 1; fi
one="$(mktemp)"
trap 'rm -f "$one"' EXIT
: > "$log"
listed=0
ran=0
failed=""
missing=""
while IFS= read -r file || [ -n "$file" ]; do
  case "$file" in ''|'#'*) continue ;; esac
  listed=$((listed + 1))
  if [ ! -f "$file" ]; then missing="$missing $file"; continue; fi
  # shellcheck disable=SC2086
  $RUNNER "$file" > "$one" 2>&1
  status=$?
  tee -a "$log" < "$one"
  ran=$((ran + 1))
  if [ "$status" -ne 0 ]; then failed="$failed $file"; fi
done < "$list"
echo "access-guard lane: ran $ran of $listed listed files"
red=0
if [ "$listed" -eq 0 ]; then echo "::error::the access-guard list $list names no file"; red=1; fi
for f in $missing; do echo "::error::access-guard file $f is listed in $list but does not exist"; red=1; done
for f in $failed; do echo "::error file=$f::access-guard file failed: $f"; red=1; done
echo "access-guard lane: failed=$(echo "$failed" | wc -w) missing=$(echo "$missing" | wc -w)"
exit "$red"
