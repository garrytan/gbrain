#!/bin/bash
cd ${WT:-/code/garrytan/gbrain}
export DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test_dev GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/addons/a1-rebuild.node GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/a1-rebuild.node TMPDIR=/var/tmp
for f in test/engine-parity/c1-effect-scans.test.ts test/effect-recoveries-gap.test.ts test/effect-order-model.test.ts test/pathological/lp-d-segmented-mirror-gate.test.ts test/engine-parity/c1-journal-effects.test.ts test/engine-parity/coverage.test.ts test/engine-surface-coverage.test.ts test/part5-rule409-reachable-guards.test.ts test/part5-rule409-surface-absence.test.ts test/persistence-effect-statements.test.ts test/pregate-allowlist-cache-keys.test.ts test/rust-engine-member-access.test.ts test/rust-engine-member-families-unique.test.ts test/rust-owner-ipc-confirming-reads.test.ts test/export-surface-golden.test.ts test/postgres-rls-scope-inventory.test.ts test/engine-sql-sql-text.test.ts test/engine-parity/c1-links-rearm.test.ts test/engine-parity/c1-link-effect-states.test.ts; do
  out=/var/tmp/c1/a1t-$(basename $f .test.ts).txt
  bun test --timeout=120000 $f > $out 2>&1; rc=$?
  echo "$f rc=$rc $(grep -E '^ [0-9]+ (pass|fail|skip)' $out | tr '\n' ' ')"
done
