#!/usr/bin/env bash
# usage: arms.sh <tag> <test-file> [arms...]   arms: sql embedded served config
cd /var/tmp/wt-mu16
tag=$1; file=$2; shift 2
arms=${*:-sql embedded served config}
DB='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
ADDON=${ADDON:-/var/tmp/wt-mu16/rust/target/addon/gbrain_engine.linux-x64-glibc.node}
for a in $arms; do
  log=/var/tmp/mu16/$tag-$a.log
  case $a in
    sql) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test ./$file >$log 2>&1;;
    embedded) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON bun test ./$file >$log 2>&1;;
    served) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_SERVED=1 bun test ./$file >$log 2>&1;;
    config) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=config bun test ./$file >$log 2>&1;;
  esac
  rc=$?
  echo "$tag $a rc=$rc $(grep -E '^ *[0-9]+ (pass|fail)' $log | tr -s ' \n' ' ')"
done
