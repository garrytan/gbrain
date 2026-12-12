#!/bin/bash
# revert-red: in wt-rr (at the fix head), put back the 83b5cbb9da version of the fixed file(s) for each test,
# run that test with pt.sh (DATABASE_URL arm + Rust arm), then restore the fix-head version.
# usage: revred2.sh <list-file>
cd /var/tmp/p8/wt-rr
A=/var/tmp/p8/addons/p8-83b5.node
O=/var/tmp/p8/logs/revred2; mkdir -p "$O"
BASE=83b5cbb9da
while read -r t; do
  [ -z "$t" ] && continue
  case "$t" in
    test/coordinated-write-census.test.ts) rev=docs/architecture/coordinated-writes.tsv ;;
    test/guest-derived-registry.test.ts) rev=src/core/guests/derived.ts ;;
    test/rust-owner-ipc-remote-mark-tools.test.ts) rev=src/core/ops/search.ts ;;
    *) rev=$t ;;
  esac
  n=$(basename "$t" .ts)
  git show "$BASE:$rev" > "$rev"
  PGURL=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_pin_1 bash /var/tmp/p8/scripts/pt.sh "$A" "$O/$n.log" "$t" > /dev/null 2>&1
  git checkout -q HEAD -- "$rev"
  echo "$t (reverted $rev): $(grep '=== TOTAL' "$O/$n.log")"
done < "$1"
git status --porcelain
