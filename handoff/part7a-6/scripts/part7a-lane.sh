#!/usr/bin/env bash
export CARGO_PROFILE_DEV_DEBUG=line-tables-only
# Targeted lane for PR 11384 (part 7a): every test file the PR adds or changes (the diff from
# the merge base with origin/master), each in its own
# bun process (as CI does for engine-parity files), on PGLite + Postgres (DATABASE_URL) + the Rust addon.
# Prints the summed bun totals last so gstack-evidence reads the real aggregate count.
set -u
cd /code/garrytan/gbrain
export GBRAIN_TEST_RUST_ARM=1
export DATABASE_URL=postgresql://postgres:postgres@localhost:5434/gbrain_test
export GBRAIN_TEST_ALLOW_DATABASE_URL=1
files=$(git diff --name-only "$(git merge-base origin/master HEAD)"..HEAD -- 'test/**' | grep -E '\.test\.ts$' | sort)
pass=0; fail=0; skip=0; nfiles=0; rc=0
for f in $files; do
  nfiles=$((nfiles+1))
  out=$(bun test --timeout 120000 "$f" 2>&1); frc=$?
  printf '%s\n' "$out" | grep -E '^\(fail\)|^ *[0-9]+ (pass|fail|skip)$' | sed "s|^|[$f] |"
  p=$(printf '%s\n' "$out" | grep -E '^ *[0-9]+ pass$' | tail -1 | tr -dc 0-9); p=${p:-0}
  x=$(printf '%s\n' "$out" | grep -E '^ *[0-9]+ fail$' | tail -1 | tr -dc 0-9); x=${x:-0}
  s=$(printf '%s\n' "$out" | grep -E '^ *[0-9]+ skip$' | tail -1 | tr -dc 0-9); s=${s:-0}
  pass=$((pass+p)); fail=$((fail+x)); skip=$((skip+s))
  if [ "$frc" -ne 0 ]; then rc=1; echo "FILE_FAILED $f rc=$frc"; printf '%s\n' "$out" | tail -60; fi
done
echo
echo " $pass pass"
echo " $skip skip"
echo " $fail fail"
echo "Ran $((pass+fail+skip)) tests across $nfiles files."
exit $rc
