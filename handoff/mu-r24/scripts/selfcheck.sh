#!/usr/bin/env bash
# usage: WT=<tree> ADDON=<addon> selfcheck.sh <shard> <shards>  (the workflow env; no DATABASE_URL, as in CI)
cd ${WT:?set WT}
S=$1; N=$2; out=/var/tmp/r24/s; mkdir -p $out
export GBRAIN_TEST_KEEP_AMBIENT_ENV=1 GBRAIN_RUST_MULTIUSER=1 GBRAIN_RUST_ACCESS_SELF_CHECK=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1
export GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON
unset DATABASE_URL GBRAIN_TEST_BACKEND
env bun test --timeout=120000 test/rust-access-selfcheck-mode.serial.test.ts > $out/selfcheck-mode-$S.log 2>&1
echo "mode-proof rc=$? $(grep -aE '^ *[0-9]+ (pass|fail)' $out/selfcheck-mode-$S.log | tr -s ' \n' ' ')"
GBRAIN_TEST_RUST_ARM=1 SELFCHECK_LOG=$out/selfcheck-parity-$S.log scripts/ci-rust-multiuser-selfcheck.sh $S $N > $out/selfcheck-summary-$S.log 2>&1
echo "shard $S/$N rc=$?"; tail -15 $out/selfcheck-summary-$S.log
