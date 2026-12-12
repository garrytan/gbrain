#!/usr/bin/env bash
# usage: arms.sh <tag> <test-file> [arms...]   arms: pglite pg embedded served config  (default: all 5)
# pglite = PGLite alone (no DATABASE_URL); pg = Postgres 17 alone (GBRAIN_TEST_BACKEND=postgres);
# embedded / served (served env) / config (served config) = Rust arms.
cd ${WT:-/code/garrytan/gbrain}
tag=$1; file=$2; shift 2
arms=${*:-pglite pg embedded served config}
DB=${DB:-postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test}
ADDON=${ADDON:-/var/tmp/r22/addon-base/gbrain_engine.linux-x64-glibc.node}
R="GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON"
for a in $arms; do
  log=${LOGDIR:-/var/tmp/r22/logs/s}/$tag-$a.log
  case $a in
    pglite) env -u DATABASE_URL -u GBRAIN_TEST_BACKEND bun test ./$file >$log 2>&1;;
    pg) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres bun test ./$file >$log 2>&1;;
    embedded) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 $R bun test ./$file >$log 2>&1;;
    served) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 $R GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=env bun test ./$file >$log 2>&1;;
    config) env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 $R GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=config bun test ./$file >$log 2>&1;;
  esac
  rc=$?
  echo "$tag $a rc=$rc $(grep -aE '^ *[0-9]+ (pass|fail)' $log | tr -s ' \n' ' ')"
done
