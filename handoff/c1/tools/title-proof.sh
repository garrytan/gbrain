#!/bin/bash
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
cd /var/tmp/c1/wt-trial
F="test/memory-sibling-facts.test.ts test/engine-parity/c1-carry-entity-card-rows.test.ts test/engine-parity/c1-carry-entity-card-reads.test.ts"
run() { tag=$1
 for arm in pglite pg17 pg16; do
  case $arm in
   pglite) c=(env -u DATABASE_URL -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_RUST_ARM);;
   pg17) c=(env -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_RUST_ARM DATABASE_URL=postgresql://postgres@localhost:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1);;
   pg16) c=(env -u GBRAIN_DATABASE_URL -u GBRAIN_TEST_RUST_ARM DATABASE_URL=postgresql://postgres@localhost:55433/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1);;
  esac
  for f in $F; do
   timeout 1200 "${c[@]}" bun test --timeout=120000 $f > /var/tmp/c1/r2e/title-$tag-$arm-$(basename $f .test.ts).log 2>&1
   echo "$tag $arm $(basename $f): $(grep -E '^ *[0-9]+ (pass|fail)' /var/tmp/c1/r2e/title-$tag-$arm-$(basename $f .test.ts).log | tr -s ' \n' ' ')"
  done
 done; }
git diff --stat | cat
run with
git diff > /var/tmp/c1/r2e/title.diff; git checkout -q -- src/core/verbs/entity-card.ts
run without
git status --short | head
