#!/usr/bin/env bash
. /var/tmp/managed2/a2-final-env.sh
O=/var/tmp/managed2/a2-evidence/final/suites-local
unset DATABASE_URL GBRAIN_TEST_ALLOW_DATABASE_URL
cd /var/tmp/managed2/a2
files=$(ls test/engine-swap-*.test.ts test/engine-sql-managed-carry-tracking*.test.ts test/shadow-follow*.test.ts test/graduation-state.test.ts test/graduation-copy.test.ts test/graduation-digest.test.ts test/graduation-inventory.test.ts test/graduation-verify.test.ts test/engine-status.test.ts test/shadow-adapter-identity.test.ts test/backup-rust-*.test.ts test/rust-engine-store-snapshot.test.ts test/rust-engine-shell.test.ts test/engine-guard-wiring.test.ts test/persistence-mode-reader-guard.test.ts test/n3-sql-move-parity.test.ts test/engine-sql-sql-text.test.ts test/scripts/engine-sql-dynamic.test.ts test/scripts/engine-raw-sql-ratchet.test.ts 2>/dev/null)
for f in $files; do
  n=$(echo $f | tr '/' '_')
  timeout 1500 bun test --timeout 240000 $f > $O/$n.txt 2>&1 < /dev/null
  echo "$f rc=$?" >> $O/results.txt
done
echo done > $O/ALLDONE
