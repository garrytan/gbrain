#!/usr/bin/env bash
DB='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
ADDON=/code/garrytan/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node
R="GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON"
for f in test/engine-parity/collate-persistence-b.test.ts test/rust-arm-harness.test.ts; do
  for w in base:/var/tmp/wt-mu16 head:/code/garrytan/gbrain; do
    n=${w%%:*}; d=${w#*:}; log=/var/tmp/mu16/pin-$n-$(basename $f).log
    (cd $d && env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 $R timeout 900 bun test ./$f > $log 2>&1); echo "pin $n $f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $log | tr -s ' \n' ' ') | $(grep '^(fail)' $log | sed 's/ \[[0-9.]*ms\]//' | md5sum | cut -c1-8)"
  done
done
cd /code/garrytan/gbrain
for route in env config; do
  rm -rf /var/tmp/mu16/served-$route; mkdir -p /var/tmp/mu16/served-$route
  env GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ADDON_REQUIRED=1 RUST_SERVED_SET_LOG_DIR=/var/tmp/mu16/served-$route TMPDIR=/var/tmp scripts/run-rust-served-set.sh $route > /var/tmp/mu16/served-$route.out 2>&1
  echo "served $route rc=$? $(tail -1 /var/tmp/mu16/served-$route.out)"
done
echo AFTERDONE
