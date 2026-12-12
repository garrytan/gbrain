#!/bin/bash
# D2-D4 green and revert-red at the current head (no DATABASE_URL; these are PGLite/static tests).
cd /var/tmp/p8/wt; L=/var/tmp/p8/logs/d-rr
t(){ env -u DATABASE_URL PART5_RULE409_REACHABLE_PRODUCT=1 bun test "$1" > "$L/$2.log" 2>&1; echo "$2 rc=$? $(grep -E '^\s*[0-9]+ (pass|fail)' $L/$2.log | tr -s ' \n' ' ') :: $(grep '(fail)' $L/$2.log | sort -u | tr '\n' '|' | cut -c1-600)"; }
for spec in "D2 80c31b7575 test/page-row-deleters-guard-6712.test.ts test/page-row-deleters-guard-6712.test.ts" "D3 583e3b8919 scripts/serial-files.tsv test/scripts/serial-files.test.ts" "D4 311f92eafc test/refresh-barrier-state-audit.test.ts test/refresh-barrier-state-audit.test.ts"; do
  set -- $spec; D=$1; C=$2; F=$3; T=$4
  t "$T" "$D-green"
  git show "$C~1:$F" > "$F"; git diff --stat "$F" | tail -1
  t "$T" "$D-revert-red"
  git checkout -q HEAD -- "$F"
done
git status --short
