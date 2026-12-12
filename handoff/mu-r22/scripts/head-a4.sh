#!/usr/bin/env bash
# Rerun the A/M items' files and the tally files at the integrated head with the head addon.
cd /code/garrytan/gbrain
export ADDON=/var/tmp/r22/addon-head2/gbrain_engine.linux-x64-glibc.node
S=/var/tmp/r22/scripts/arms.sh
for f in test/engine-parity/transaction-settings-order.test.ts test/engine-parity/transaction-failed-setting.test.ts test/rust-transaction-rollback-failure.test.ts test/rust-arm-harness.test.ts test/engine-parity/timeline.test.ts test/engine-parity/pages.test.ts test/engine-parity/calibration-profiles.test.ts; do
  bash $S hd-$(basename $f .test.ts) $f
done
bash $S hd-as-preview-helper-clusters test/as-preview-helper-clusters.test.ts pglite pg
bash $S hd-check-remote-flag-reads test/check-remote-flag-reads.test.ts pglite
bash $S hd-coverage test/engine-parity/coverage.test.ts pglite
DB=postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test
for f in transaction-settings-order transaction-failed-setting timeline pages calibration-profiles; do
  log=/var/tmp/r22/logs/s/hd-managed-$f.log
  env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_MANAGED=1 bun test ./test/engine-parity/$f.test.ts >$log 2>&1
  echo "hd-managed $f rc=$? $(grep -aE '^ *[0-9]+ (pass|fail)' $log | tr -s ' \n' ' ')"
done
