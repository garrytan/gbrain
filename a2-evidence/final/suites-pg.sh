#!/usr/bin/env bash
. /var/tmp/managed2/a2-final-env.sh
O=/var/tmp/managed2/a2-evidence/final/suites-pg
export DATABASE_URL=postgresql://postgres:postgres@localhost:55432/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1
cd /var/tmp/managed2/a2
for f in test/engine-swap-managed-failback.test.ts test/engine-swap-managed-failback-copy.test.ts test/engine-swap-managed-failback-refusals.test.ts test/engine-swap-unmanaged-failback-bytes.test.ts test/engine-swap-failback.test.ts test/engine-swap-failback-cli.test.ts test/engine-swap-managed-failback-run.serial.test.ts test/engine-swap-run-postgres.serial.test.ts test/engine-swap-abort.serial.test.ts test/engine-swap-managed-carry.test.ts test/engine-swap-managed-carry-run.serial.test.ts test/engine-swap-pg-fence.test.ts test/engine-sql-managed-carry-tracking.test.ts test/engine-sql-managed-carry-tracking-identity.test.ts test/engine-sql-managed-carry-tracking-integrity.test.ts; do
  n=$(echo $f | tr '/' '_')
  timeout 1800 bun test --timeout 240000 $f > $O/$n.txt 2>&1 < /dev/null
  echo "$f rc=$?" >> $O/results.txt
done
echo done > $O/ALLDONE
