#!/bin/bash
# revert-red: in wt-rr (at stubfix head), put back each file's pre-fix version (d99c4150b9) one at a time, run it, restore.
cd /var/tmp/p8/wt-rr
A=/var/tmp/p8/addons/addon-72bca24b1c.node
for f in test/doctor-sync-freshness-working-tree.test.ts test/doctor-sync-policy.test.ts test/extract-rollup-schema-diagnostics.test.ts test/migration-host-work-owed.test.ts test/part7-exact21-caller-output-capture.test.ts test/pathological/d9-dream-summary-overwrite.test.ts test/setup-verify-hardening.test.ts; do
  n=$(basename $f .test.ts)
  git show d99c4150b9:$f > $f
  PGURL=postgresql://postgres:postgres@127.0.0.1:5442/gbrain_test_pin_1 bash /var/tmp/p8/scripts/pt.sh $A /var/tmp/p8/logs/stubfix/revred-$n.log $f >/dev/null 2>&1
  git checkout -q HEAD -- $f
  echo "$n: $(grep '=== TOTAL' /var/tmp/p8/logs/stubfix/revred-$n.log)"
done
git status --porcelain
