#!/usr/bin/env bash
cd /code/garrytan/gbrain
DB='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
ADDON=/code/garrytan/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node
for f in $(cat /var/tmp/mu16/new-parity.txt); do
  for mode in plain managed; do
    M=""; [ $mode = managed ] && M="GBRAIN_TEST_RUST_MANAGED=1"
    env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON $M bun test ./$f > /var/tmp/mu16/tally-$mode.log 2>&1
    echo "$mode $(grep -h '^\[rust arm\] .*equal to PGLite' /var/tmp/mu16/tally-$mode.log | head -1) | $(grep -E '^ *[0-9]+ (pass|fail)' /var/tmp/mu16/tally-$mode.log | tr -s ' \n' ' ')"
  done
done
echo TALLYDONE
