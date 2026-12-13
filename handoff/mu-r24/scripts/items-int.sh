#!/usr/bin/env bash
# items at the integrated head, all arms, integrated addon
cd /code/garrytan/gbrain
export WT=/code/garrytan/gbrain DBN=gbrain_test_main LOGDIR=/var/tmp/r24/logs/int ADDON=/var/tmp/r24/addon-int/gbrain_engine.linux-x64-glibc.node
for n in list-pages-time-bound nested-opening-members owner-holder-aliases profile-metric-space-rules revision-source-hint-callers shared-skills-owner-only-flag statement-errors-abort-transaction timeline-int4-ids timeline-number-kind-text transaction-failed-release-continuation transaction-sibling-continuation served-as-preview-deleted-guest-marks; do
  bash /var/tmp/r24/bin/arms.sh $n test/engine-parity/$n.test.ts
done
for f in test/as-preview-revision-source-hint.test.ts test/pg-boolean-input.test.ts test/rust-engine-doomed-run-rerun.serial.test.ts test/rust-failed-statement-class.test.ts test/rust-served-delta-session-trust-floor.test.ts test/rust-served-txn-retry.test.ts test/rust-nested-callback.test.ts test/calibration-owner-holder.test.ts test/rust-transaction-rollback-failure.test.ts; do
  bash /var/tmp/r24/bin/arms.sh $(basename $f .test.ts) $f pglite embedded
done
