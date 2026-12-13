#!/usr/bin/env bash
# usage: WT=<wt> lanes.sh  -> runs the G1 lanes as the rust-addon-required step does (env, junit, lane verdict)
cd ${WT:?}
export GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1
unset GBRAIN_TEST_RUST_ENGINE_ADDON GBRAIN_RUST_ENGINE_ADDON DATABASE_URL
out=/var/tmp/r24/lanes; mkdir -p $out
t='timeout 900 bun test --timeout=240000'
while read -r name proof file; do
  [ -z "$name" ] && continue
  $t --reporter=junit --reporter-outfile=$out/$name.xml $file > $out/$name.log 2>&1; rc=$?
  v=$(bun scripts/ci-rust-addon-lane-verdict.ts $file $rc $out/$name.xml $out/$name.log "$proof" 2>&1); vrc=$?
  echo "$name rc=$rc verdict_rc=$vrc $v | $(grep -aE '^ *[0-9]+ (pass|fail|skip)' $out/$name.log | tr -s ' \n' ' ')"
done <<'L'
rust-native-deadline-horizon all:1 test/rust-native-deadline-horizon.test.ts
rust-transaction-rollback-failure all:1 test/rust-transaction-rollback-failure.test.ts
rust-served-delta-session-claims all:1 test/rust-served-delta-session-claims.serial.test.ts
rust-timeline-native-args all:1 test/rust-timeline-native-args.test.ts
rust-engine-doomed-run-rerun all:1 test/rust-engine-doomed-run-rerun.serial.test.ts
L
