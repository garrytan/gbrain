#!/bin/bash
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
cd /code/garrytan/gbrain
A=/var/tmp/c1/addon-v1b.node
OUT=/var/tmp/c1/d/mutants.log
echo "HEAD $(git rev-parse HEAD) tree $(git rev-parse HEAD^{tree})" > $OUT
for m in D1-spent-no-fromExact D2-reserved-no-fromExact D3-infinity-as-nan D4-other-page D5-back-to-held; do
  python3 /var/tmp/c1/d/mutants.py $m >> $OUT || { echo "$m: APPLY FAILED" >> $OUT; continue; }
  L=/var/tmp/c1/d/mut-$m.log
  timeout 600 env -u DATABASE_URL -u GBRAIN_DATABASE_URL GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 \
    GBRAIN_TEST_RUST_ENGINE_ADDON=$A bun test --timeout=120000 test/engine-parity/c1-carry-embedding-budget.test.ts > $L 2>&1
  fails=$(grep -E '^\(fail\)' $L | sed 's/ \[[0-9.]*ms\]$//' | cut -c1-160 | sed 's/^/    /')
  if [ -n "$fails" ]; then echo "$m: KILLED" >> $OUT; echo "$fails" >> $OUT; else echo "$m: SURVIVED" >> $OUT; fi
  git checkout -q -- src/core/rust-engine/
done
git status --short src/core/rust-engine/ >> $OUT
echo done >> $OUT
